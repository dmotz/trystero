import assert from 'node:assert/strict'
import type {TestContext} from 'node:test'
import test from './test.ts'
import {
  createSignalHandler,
  prunePeerStates,
  resetOfferState
} from '../../packages/core/src/signal-handler.ts'
import type {
  BaseRoomConfig,
  OfferCheckoutFn,
  OfferRecord,
  PeerHandle,
  PeerHandlers,
  PeerState,
  Signal,
  SignalContext,
  StrategyOnMessage
} from '../../packages/core/src/internal-types.ts'
import initPeer from '../../packages/core/src/peer.ts'
import {createOfferManager} from '../../packages/core/src/offer-manager.ts'
import createStrategy from '../../packages/core/src/strategy.ts'
import {
  higherPeerId,
  lowerPeerId,
  MockRTCPeerConnection,
  testPeerId,
  wait,
  waitFor
} from './peer-harness.ts'

const selfId = 'K'.repeat(20)

type SentSignalMessage = {
  peerId: string
  offerId?: string
  offer?: string
  answer?: string
  candidate?: string
}

type FixtureContext = Omit<SignalContext, 'config' | 'initPeer'> & {
  config: BaseRoomConfig
  initPeer: (initiator?: boolean, config?: BaseRoomConfig) => PeerHandle
}

type MockFixturePeer = {
  isDead: boolean
  connection: Record<string, never>
  handlers: PeerHandlers
  setHandlers: (handlers: PeerHandlers) => void
  destroy: () => void
  signal: (signal: Signal) => Promise<void>
}

const settle = async () => {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve()
  }
}

const fixture = (
  t: TestContext,
  config: BaseRoomConfig = {appId: 'recovery-test'}
) => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const messages: SentSignalMessage[] = []
  let leaving = false
  const peer = (): PeerHandle =>
    ({
      isDead: false,
      connection: {},
      handlers: {},
      setHandlers(handlers: PeerHandlers) {
        Object.assign(this.handlers, handlers)
      },
      destroy() {
        this.isDead = true
      },
      async signal(signal: Signal) {
        if (signal.type === 'offer') {
          this.handlers.signal?.({type: 'answer', sdp: 'answer'})
          this.handlers.signal?.({type: 'candidate', sdp: 'candidate'})
        }
      }
    }) satisfies MockFixturePeer as unknown as PeerHandle
  const ctx: FixtureContext = {
    appId: 'recovery-test',
    getRoomId: () => 'room',
    config,
    peerStates: new Map(),
    getRootTopicPlaintext: () => 'root',
    rootTopicP: Promise.resolve('root'),
    selfTopicP: Promise.resolve('self'),
    toPlain: async signal => signal,
    toCipher: async signal => signal,
    isLeaving: () => leaving,
    onError: undefined,
    checkoutOffers: (async () => [
      {peer: peer(), offer: 'offer', offerId: 'fixture-offer'}
    ]) as OfferCheckoutFn,
    claimLeasedOffer: () => true,
    reclaimLeasedOffer() {},
    encryptOffer: async () => 'offer',
    initPeer: peer,
    connectPeer() {},
    disconnectPeer() {},
    announceIntervals: [],
    announceIntervalMs: 5333,
    getSelfIdNow: () => selfId,
    selfIdP: Promise.resolve(selfId)
  }
  const signalContext: SignalContext = {
    ...ctx,
    checkoutOffers: (...args) => ctx.checkoutOffers(...args),
    claimLeasedOffer: p => ctx.claimLeasedOffer(p),
    reclaimLeasedOffer: p => ctx.reclaimLeasedOffer(p),
    encryptOffer: (...args) => ctx.encryptOffer(...args),
    initPeer: (initiator, cfg) => ctx.initPeer(initiator, cfg)
  }
  const handler = createSignalHandler(signalContext)
  const receive = handler.handleMessage(0)
  const send = (_: string, message: string) =>
    messages.push(JSON.parse(message) as SentSignalMessage)
  return {
    ctx,
    signalContext,
    messages,
    leave: () => {
      leaving = true
    },
    receive: (payload: unknown) => receive('root', payload, send)
  }
}

void test('unanswered offers retry without discovery traffic and stop after two retries', async t => {
  const f = fixture(t)
  await f.receive({peerId: higherPeerId(selfId)})
  assert.equal(f.messages.filter(msg => msg.offer).length, 1)
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(4800)
    await settle()
  }
  const offers = f.messages.filter(msg => msg.offer)
  assert.equal(offers.length, 3)
  assert.equal(new Set(offers.map(msg => msg.offerId)).size, 1)
  t.mock.timers.tick(20000)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 3)
})

void test('offer retries stop after an answer or room leave', async t => {
  const f = fixture(t)
  const peerId = higherPeerId(selfId)
  await f.receive({peerId})
  await f.receive({peerId, offerId: f.messages[0]!.offerId, answer: 'answer'})
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(f.messages.length, 1)
  await f.receive({peerId: higherPeerId(peerId)})
  f.leave()
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(f.messages.length, 2)
})

const testTurn = [
  {urls: 'turn:relay.invalid', username: 'fixture', credential: 'fixture'}
]

const startTurnRetry = async (
  t: TestContext,
  f: ReturnType<typeof fixture>,
  peerId: string
) => {
  const start = f.messages.length
  await f.receive({peerId})
  const offer = f.messages.slice(start).find(message => message.offer)
  assert.ok(offer?.offerId)
  await f.receive({peerId, offerId: offer.offerId, answer: 'answer'})
  t.mock.timers.tick(7500)
  await settle()
}

void test('a TURN supplier that never settles releases the allocation and relay slot', async t => {
  let requests = 0
  const loadTurnServers = t.mock.fn(() => {
    requests++
    return requests === 1
      ? new Promise<typeof testTurn>(() => {})
      : Promise.reject(new Error('credential issuer unavailable'))
  })
  const f = fixture(t, {appId: 'recovery-test', loadTurnServers})
  const peerId = higherPeerId(selfId)

  await startTurnRetry(t, f, peerId)
  const first = f.ctx.peerStates.get(peerId)!
  assert.equal(first.outbound.phase, 'allocating')
  assert.equal(first.relaySlots[0]?.phase, 'reserved')

  t.mock.timers.tick(5000)
  await settle()
  assert.equal(first.outbound.phase, 'idle')
  assert.equal(first.relaySlots[0], undefined)

  await startTurnRetry(t, f, peerId)
  assert.equal(loadTurnServers.mock.callCount(), 2)
  assert.equal(f.ctx.peerStates.has(peerId), false)
})

void test('late TURN credentials cannot resume an expired offer or replace a new request', async t => {
  const resolveRequests: ((servers: typeof testTurn) => void)[] = []
  const loadTurnServers = t.mock.fn(
    () => new Promise<typeof testTurn>(resolve => resolveRequests.push(resolve))
  )
  const f = fixture(t, {appId: 'recovery-test', loadTurnServers})
  const init = t.mock.fn(f.ctx.initPeer)
  f.ctx.initPeer = init
  const firstPeerId = higherPeerId(selfId)
  const nextPeerId = higherPeerId(firstPeerId)

  await startTurnRetry(t, f, firstPeerId)
  t.mock.timers.tick(5000)
  await settle()
  await startTurnRetry(t, f, nextPeerId)
  assert.equal(loadTurnServers.mock.callCount(), 2)

  resolveRequests[0]!([{...testTurn[0]!, urls: 'turn:expired.invalid'}])
  await settle()
  assert.equal(init.mock.callCount(), 0)
  assert.equal(f.ctx.peerStates.get(nextPeerId)?.outbound.phase, 'allocating')

  resolveRequests[1]!(testTurn)
  await settle()
  assert.equal(init.mock.callCount(), 1)
  assert.equal(init.mock.calls[0]?.arguments[1]?.turnConfig, testTurn)
  assert.ok(
    f.messages.some(
      message =>
        message.peerId === selfId && message.offerId?.startsWith('turn!')
    )
  )
})

void test('a delayed TURN initiator creates a fresh offer after direct ICE times out', async t => {
  const loadTurnServers = t.mock.fn(async () => testTurn)
  const f = fixture(t, {appId: 'recovery-test', loadTurnServers})
  const peerId = higherPeerId(selfId)
  const originalInit = f.ctx.initPeer
  const init = t.mock.fn(originalInit)
  f.ctx.initPeer = init

  await f.receive({peerId})
  const initialOffer = f.messages.find(message => message.offer)
  assert.ok(initialOffer?.offerId)
  await f.receive({peerId, offerId: initialOffer.offerId, answer: 'answer'})
  assert.equal(loadTurnServers.mock.callCount(), 0)

  t.mock.timers.tick(7500)
  await settle()
  assert.equal(loadTurnServers.mock.callCount(), 1)
  assert.equal(init.mock.callCount(), 1)
  assert.deepEqual(init.mock.calls[0]?.arguments[1]?.turnConfig, testTurn)
  assert.equal(init.mock.calls[0]?.arguments[1]?.trickleIce, false)
  const retry = f.messages.find(
    message => message.offer && message.offerId !== initialOffer.offerId
  )
  assert.match(retry?.offerId ?? '', /^turn!/)
})

for (const provisioned of [
  {turnConfig: testTurn},
  {rtcConfig: {iceServers: testTurn}}
]) {
  void test(`a provisioned answerer retains ${Object.keys(provisioned)[0]} when receiving a TURN retry`, async t => {
    const loadTurnServers = t.mock.fn(async () => {
      throw new Error('preconfigured answerer must not call the supplier')
    })
    const config = {appId: 'recovery-test', ...provisioned, loadTurnServers}
    const f = fixture(t, config)
    const init = t.mock.fn(f.ctx.initPeer)
    f.ctx.initPeer = init
    const peerId = lowerPeerId(selfId)

    await f.receive({peerId, offer: 'offer', offerId: 'direct'})
    await settle()
    await f.receive({peerId, offer: 'offer', offerId: 'turn!retry'})
    await settle()

    assert.equal(loadTurnServers.mock.callCount(), 0)
    assert.equal(init.mock.callCount(), 2)
    assert.deepEqual(init.mock.calls[1]?.arguments[1], {
      ...config,
      trickleIce: false
    })
    assert.ok(
      f.messages.some(
        message => message.offerId === 'turn!retry' && message.answer
      )
    )
  })
}

void test('a pending outgoing offer is discarded after its state resets', async t => {
  const f = fixture(t)
  const peerId = higherPeerId(selfId)
  const outgoingPeer = f.ctx.initPeer()
  let resolveOffer: ((records: OfferRecord[]) => void) | undefined
  f.ctx.checkoutOffers = () => new Promise(resolve => (resolveOffer = resolve))

  const pendingAnnouncement = f.receive({peerId})
  await settle()
  resetOfferState(f.ctx.peerStates.get(peerId)!)
  resolveOffer!([
    {peer: outgoingPeer, offer: 'outgoing-offer', offerId: 'out-1'}
  ])
  await pendingAnnouncement

  assert.equal(outgoingPeer.isDead, true)
  assert.equal(f.ctx.peerStates.get(peerId)!.offerPeer, null)
})

void test('offer candidates gathered before signaling handlers attach are published after the offer', async t => {
  const f = fixture(t)
  const peerId = higherPeerId(selfId)
  let offerPeer: PeerHandle | undefined
  let releaseEncryption: ((value: string) => void) | undefined
  let offerReady: (() => void) | undefined
  const encryptedOffer = new Promise<string>(
    resolve => (releaseEncryption = resolve)
  )
  const preparedOffer = new Promise<void>(resolve => (offerReady = resolve))
  const emitCandidate = (port: number) =>
    offerPeer!.connection.onicecandidate!({
      candidate: {
        toJSON: () => ({
          candidate: `candidate:1 1 udp 1 127.0.0.1 ${port} typ host`,
          sdpMLineIndex: 0
        })
      }
    } as unknown as RTCPeerConnectionIceEvent)

  const manager = createOfferManager(() => {
    offerPeer = initPeer(true, {
      appId: 'recovery-test',
      rtcPolyfill: MockRTCPeerConnection as unknown as typeof RTCPeerConnection
    })
    emitCandidate(10001)
    return offerPeer
  })
  f.ctx.checkoutOffers = manager.checkout
  f.ctx.claimLeasedOffer = manager.claimLeased
  f.ctx.reclaimLeasedOffer = manager.reclaimLeased
  f.ctx.encryptOffer = async (peer: PeerHandle) => {
    const offer = await peer.getOffer()
    assert.equal(offer!.type, 'offer')
    offerReady!()
    return encryptedOffer
  }

  try {
    const announcement = f.receive({peerId})
    await preparedOffer
    emitCandidate(10002)
    assert.deepEqual(f.messages, [] as SentSignalMessage[])
    releaseEncryption!('encrypted-offer')
    await announcement
    await settle()
    emitCandidate(10003)
    await settle()

    const [offer, ...candidates] = f.messages
    assert.equal(offer!.offer, 'encrypted-offer')
    assert.deepEqual(
      candidates.map(
        message =>
          (JSON.parse(message.candidate!) as {candidate: string}).candidate
      ),
      [10001, 10002, 10003].map(
        port => `candidate:1 1 udp 1 127.0.0.1 ${port} typ host`
      )
    )
    assert.ok(candidates.every(message => message.offerId === offer!.offerId))
  } finally {
    f.leave()
    resetOfferState(f.ctx.peerStates.get(peerId)!)
    manager.destroy()
  }
})

void test('first topic retry is prompt but later retries retain their spacing', async t => {
  const f = fixture(t)
  await f.receive({peerId: higherPeerId(selfId)})
  t.mock.timers.tick(1999)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 1)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 2)
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 2)
  t.mock.timers.tick(2800)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 3)
})

void test('numeric relay pacing is not shortened by the prompt topic retry', async t => {
  const f = fixture(t)
  f.ctx.announceIntervals[0] = 10000
  await f.receive({peerId: higherPeerId(selfId)})
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 1)
  t.mock.timers.tick(7000)
  await settle()
  assert.equal(f.messages.filter(msg => msg.offer).length, 2)
})

void test('a pending retry prevents prunePeerStates from deleting the peer state until retries finish', async t => {
  const f = fixture(t)
  const peerId = higherPeerId(selfId)
  await f.receive({peerId})
  t.mock.timers.tick(4800)
  await settle()
  prunePeerStates(f.ctx.peerStates)
  assert.equal(f.ctx.peerStates.has(peerId), true)
  assert.equal(f.messages.filter(msg => msg.offer).length, 2)

  resetOfferState(f.ctx.peerStates.get(peerId)!)
  prunePeerStates(f.ctx.peerStates)
  assert.equal(f.ctx.peerStates.has(peerId), false)
})

void test('a matching repeated offer replays its answer and candidates, not a new peer', async t => {
  const f = fixture(t)
  const offer = {
    peerId: higherPeerId(selfId),
    offer: 'offer',
    offerId: 'exchange'
  }
  await f.receive(offer)
  await settle()
  const initial = [...f.messages]
  assert.equal(initial.filter(msg => msg.answer).length, 1)
  const answeringPeer = f.ctx.peerStates.get(offer.peerId)!.answeringPeer
  await f.receive(offer)
  assert.deepEqual(
    f.messages,
    initial,
    'rapid duplicates must not amplify traffic'
  )
  const relay1Messages: SentSignalMessage[] = []
  await createSignalHandler(f.signalContext).handleMessage(1)(
    'root',
    offer,
    (_, message) =>
      relay1Messages.push(JSON.parse(message) as SentSignalMessage)
  )
  assert.deepEqual(
    relay1Messages,
    initial,
    'distinct relays must immediately receive the replayed answer and candidates'
  )
  t.mock.timers.tick(5000)
  await f.receive({...offer, offerId: 'wrong-exchange'})
  assert.deepEqual(f.messages, initial)
  await f.receive({...offer, offer: 'different-sdp'})
  assert.deepEqual(f.messages, initial)
  await f.receive(offer)
  assert.deepEqual(f.messages, [...initial, ...initial])
  assert.equal(f.ctx.peerStates.get(offer.peerId)!.answeringPeer, answeringPeer)
})

void test('stray candidates do not retain peer states or offer IDs', async t => {
  const f = fixture(t)

  for (let i = 0; i < 50; i++) {
    await f.receive({
      peerId: testPeerId(`unknown-${i}`),
      offerId: `offer-${i}`,
      candidate: 'candidate'
    })
  }

  assert.equal(f.ctx.peerStates.size, 0)

  const peerId = higherPeerId(selfId)
  await f.receive({peerId})
  const state = f.ctx.peerStates.get(peerId)!

  for (let i = 0; i < 50; i++) {
    await f.receive({peerId, offerId: `wrong-${i}`, candidate: 'candidate'})
  }

  assert.equal(
    (state as PeerState & {pendingCandidates?: unknown}).pendingCandidates,
    undefined
  )

  const received: Signal[] = []
  state.offerPeer!.signal = (async (signal: Signal) =>
    received.push(signal)) as unknown as PeerHandle['signal']
  await f.receive({
    peerId,
    offerId: f.messages[0]!.offerId,
    candidate: 'candidate'
  })
  assert.deepEqual(received, [{type: 'candidate', sdp: 'candidate'}])

  const incomingId = testPeerId('incoming-peer')
  await f.receive({
    peerId: incomingId,
    offerId: 'incoming-offer',
    offer: 'offer'
  })
  const incoming: Signal[] = []
  f.ctx.peerStates.get(incomingId)!.answeringPeer!.signal = (async (
    signal: Signal
  ) => incoming.push(signal)) as unknown as PeerHandle['signal']

  await f.receive({
    peerId: incomingId,
    offerId: 'wrong-offer',
    candidate: 'candidate'
  })
  await f.receive({
    peerId: incomingId,
    offerId: 'incoming-offer',
    candidate: 'candidate'
  })
  assert.deepEqual(incoming, [{type: 'candidate', sdp: 'candidate'}])
})

void test('pre-allocated offer answers tie-break deterministically against active answering peers', async t => {
  const f = fixture(t)
  const higherId = higherPeerId(selfId)
  const lowerId = lowerPeerId(selfId)

  // When selfId < peerId (leader), receiving an answer for our pre-allocated
  // offer supersedes the in-flight answeringPeer.
  await f.receive({
    peerId: higherId,
    offerId: 'remote-offer-1',
    offer: 'offer'
  })
  const leaderAnsweringPeer = f.ctx.peerStates.get(higherId)!.answeringPeer
  assert.ok(leaderAnsweringPeer)
  assert.equal(leaderAnsweringPeer.isDead, false)

  const leaderOfferPeer = f.ctx.initPeer()
  await f.receive({
    peerId: higherId,
    offerId: 'local-offer-1',
    answer: 'answer',
    peer: leaderOfferPeer
  })
  assert.equal(leaderAnsweringPeer.isDead, true)
  assert.equal(leaderOfferPeer.isDead, false)
  assert.equal(f.ctx.peerStates.get(higherId)!.offerPeer, leaderOfferPeer)
  assert.equal(f.ctx.peerStates.get(higherId)!.answeringPeer, null)

  // When selfId > peerId (follower), the existing answeringPeer wins and the
  // redundant pre-allocated offer peer is destroyed.
  await f.receive({
    peerId: lowerId,
    offerId: 'remote-offer-2',
    offer: 'offer'
  })
  const followerAnsweringPeer = f.ctx.peerStates.get(lowerId)!.answeringPeer
  assert.ok(followerAnsweringPeer)
  assert.equal(followerAnsweringPeer.isDead, false)

  const followerOfferPeer = f.ctx.initPeer()
  await f.receive({
    peerId: lowerId,
    offerId: 'local-offer-2',
    answer: 'answer',
    peer: followerOfferPeer
  })
  assert.equal(followerAnsweringPeer.isDead, false)
  assert.equal(followerOfferPeer.isDead, true)
  assert.equal(
    f.ctx.peerStates.get(lowerId)!.answeringPeer,
    followerAnsweringPeer
  )
})

void test('untrusted serialized or non-handle peer fields and array payloads are ignored', async t => {
  const f = fixture(t)
  const peerId = higherPeerId(selfId)
  let claimed = 0
  f.ctx.claimLeasedOffer = () => {
    claimed++
    return true
  }

  await f.receive(
    JSON.stringify({
      peerId,
      offerId: 'spoofed-1',
      answer: 'answer',
      peer: {signal: 'not-a-function'}
    })
  )
  await f.receive({
    peerId,
    offerId: 'spoofed-2',
    answer: 'answer',
    peer: {isDead: false}
  })
  await f.receive([{peerId, answer: 'answer'}])

  assert.equal(claimed, 0)
  assert.equal(f.ctx.peerStates.size, 0)
})

void test('H4: malformed, non-object, primitive, array, and corrupt relay packets are safely ignored without breaking subsequent signaling', async t => {
  const f = fixture(t)
  const validOutPeerId = higherPeerId(selfId)
  const validInPeerId = lowerPeerId(selfId)

  const malformedPayloads: unknown[] = [
    null,
    undefined,
    0,
    42,
    NaN,
    true,
    false,
    '',
    'not-json-{{{',
    'null',
    '42',
    'true',
    '"just-a-string"',
    '[]',
    '[{"peerId":"abc"}]',
    [],
    [{peerId: validOutPeerId}],
    'x'.repeat(130 * 1024),
    {peerId: null},
    {peerId: 12345},
    {peerId: ''},
    {peerId: 'invalid whitespace id'},
    {peerId: validOutPeerId, offer: 'missing-offer-id'},
    {peerId: validOutPeerId, offerId: '', offer: 'empty-offer-id'},
    {peerId: validOutPeerId, offerId: 'bad id!', offer: 'bad-offer-id'},
    {peerId: validOutPeerId, offerId: 'oid-1', offer: ''},
    {peerId: validOutPeerId, offerId: 'oid-2', offer: 123},
    {peerId: validOutPeerId, offerId: 'oid-3', answer: {nested: true}},
    {
      peerId: validOutPeerId,
      offerId: 'oid-4',
      candidate: 'c'.repeat(5_000)
    }
  ]

  for (const packet of malformedPayloads) {
    await assert.doesNotReject(async () => {
      await f.receive(packet)
    })
  }

  assert.equal(
    f.ctx.peerStates.size,
    0,
    'malformed relay packets must not allocate peerStates'
  )
  assert.equal(
    f.messages.length,
    0,
    'malformed relay packets must not emit outbound signals'
  )

  // Verify subsequent outbound offer and inbound answer signaling still work normally
  await f.receive({peerId: validOutPeerId})
  assert.equal(f.messages.filter(m => m.offer).length, 1)

  await f.receive({
    peerId: validInPeerId,
    offerId: 'valid-in-1',
    offer: 'offer'
  })
  await settle()
  assert.equal(f.messages.filter(m => m.answer).length, 1)
})

type Subscriber = {
  rootTopic: string
  selfTopic: string
  onMessage: StrategyOnMessage
}

void test(
  'Trystero: isolates same roomId across appIds on one strategy instance',
  {timeout: 10_000},
  async () => {
    const subscribers: Subscriber[] = []
    let initCount = 0

    const joinRoom = createStrategy({
      init: () => {
        initCount += 1
        return {}
      },
      subscribe: async (_relay, rootTopic, selfTopic, onMessage) => {
        subscribers.push({rootTopic, selfTopic, onMessage})
        return () => {}
      },
      announce: () => {}
    })

    const roomId = 'shared-room'
    const appAConfig = {
      appId: `app-a-${Date.now()}`,
      rtcPolyfill: MockRTCPeerConnection as unknown as typeof RTCPeerConnection
    }
    const appBConfig = {
      appId: `app-b-${Date.now()}`,
      relayConfig: {urls: ['wss://ignored-for-second-app.example']},
      rtcPolyfill: MockRTCPeerConnection as unknown as typeof RTCPeerConnection
    }

    const appARoom = joinRoom(appAConfig, roomId)
    const appBRoom = joinRoom(appBConfig, roomId)

    try {
      await waitFor(() => subscribers.length >= 2)

      const appASub = subscribers[0]!
      const appBSub = subscribers[1]!

      assert.equal(
        initCount,
        2,
        'strategy init should run with each joinRoom config'
      )
      assert.notEqual(
        appARoom,
        appBRoom,
        'same roomId in different appIds should not reuse the same room instance'
      )
      assert.notEqual(
        appASub.rootTopic,
        appBSub.rootTopic,
        'root topics should be app-scoped for same roomId'
      )
      assert.notEqual(
        appASub.selfTopic,
        appBSub.selfTopic,
        'self topics should be app-scoped for same roomId'
      )

      let crossSignalCount = 0

      await appASub.onMessage(
        appBSub.rootTopic,
        {peerId: testPeerId('peer-from-app-b')},
        () => {
          crossSignalCount += 1
        }
      )
      await appBSub.onMessage(
        appASub.rootTopic,
        {peerId: testPeerId('peer-from-app-a')},
        () => {
          crossSignalCount += 1
        }
      )

      assert.equal(
        crossSignalCount,
        0,
        'cross-app announcements should be ignored when topics do not match the room app scope'
      )
    } finally {
      await appARoom.leave().catch(() => {})
      await appBRoom.leave().catch(() => {})
    }
  }
)

void test(
  'higher-ID peer replies with own announcement to lower-ID peer selfTopic',
  {timeout: 5_000},
  async () => {
    const subscribers: Subscriber[] = []
    const appId = `reply-announce-${Date.now()}`

    const joinRoom = createStrategy({
      init: () => ({}),
      subscribe: async (_relay, rootTopic, selfTopic, onMessage) => {
        subscribers.push({rootTopic, selfTopic, onMessage})
        return () => {}
      },
      announce: () => {}
    })

    const room = joinRoom(
      {
        appId,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'reply-room'
    )

    try {
      const {peerId: selfId} = await room.getSelf()
      const lowerId = lowerPeerId(selfId)
      await waitFor(() => subscribers.length >= 1)
      const sub = subscribers[0]!

      const signalCalls: {topic: string; signal: string}[] = []

      await sub.onMessage(sub.rootTopic, {peerId: lowerId}, (topic, signal) =>
        signalCalls.push({topic, signal})
      )

      await wait(50)

      assert.equal(signalCalls.length, 1, 'should reply to lower-ID peer')

      const payload = JSON.parse(signalCalls[0]!.signal) as SentSignalMessage
      assert.equal(payload.peerId, selfId, 'reply should contain our peerId')
      assert.ok(
        !payload.offer && !payload.answer && !payload.candidate,
        'reply should only contain peerId, not SDP fields.'
      )
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'lower-ID peer does not reply to announcement from higher-ID peer',
  {timeout: 5_000},
  async () => {
    const subscribers: Subscriber[] = []
    const appId = `no-reply-${Date.now()}`

    const joinRoom = createStrategy({
      init: () => ({}),
      subscribe: async (_relay, rootTopic, selfTopic, onMessage) => {
        subscribers.push({rootTopic, selfTopic, onMessage})
        return () => {}
      },
      announce: () => {}
    })

    const room = joinRoom(
      {
        appId,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'no-reply-room'
    )

    try {
      const {peerId: selfId} = await room.getSelf()
      const higherId = higherPeerId(selfId)
      await waitFor(() => subscribers.length >= 1)
      const sub = subscribers[0]!

      const replyCalls: string[] = []

      await sub.onMessage(
        sub.rootTopic,
        {peerId: higherId},
        (_topic, signal) => {
          const parsed = JSON.parse(signal) as SentSignalMessage

          if (!parsed.offer && !parsed.answer && !parsed.candidate) {
            replyCalls.push(signal)
          }
        }
      )

      await wait(50)

      assert.equal(replyCalls.length, 0, 'lower-ID peer should not reply.')
    } finally {
      await room.leave().catch(() => {})
    }
  }
)
