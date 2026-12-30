import assert from 'node:assert/strict'
import test from './test.ts'
import {
  createTopicStrategy,
  createUserIdentity,
  scale,
  type StrategyMessage,
  type TopicPublishContext,
  type TopicSubscriptionContext
} from '../../packages/core/src/index.ts'
import {encrypt, genKey} from '../../packages/core/src/crypto.ts'
import {buildSignalAad} from '../../packages/core/src/signal-handler.ts'
import {createMemoryRtcRealm} from './memory-rtc.ts'
import {
  encodeInternalAction,
  higherPeerId,
  lowerPeerId,
  MockPeer,
  testPeerId
} from './peer-harness.ts'

type SdpInit = {type: string; sdp?: string}

type TopicOnMessage = (
  topic: string,
  msg: StrategyMessage
) => void | Promise<void>

type CapturedSubscription = {
  topic: string
  onMessage: TopicOnMessage
  kind: TopicSubscriptionContext['kind']
}

type CapturedPublish = {
  topic: string
  msg: StrategyMessage
  kind: TopicPublishContext['kind']
}

class MockDataChannel {
  readyState = 'connecting'
  binaryType = 'arraybuffer'
  bufferedAmountLowThreshold = 0
  onmessage: ((event: {data: unknown}) => void) | null = null
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: ((event: unknown) => void) | null = null

  close() {
    this.readyState = 'closed'
    this.onclose?.()
  }

  send() {}
}

class MockRTCPeerConnection {
  iceGatheringState = 'complete'
  connectionState = 'new'
  iceConnectionState = 'new'
  signalingState = 'stable'
  localDescription: SdpInit | null = null
  remoteDescription: SdpInit | null = null
  onnegotiationneeded: (() => void) | null = null
  onconnectionstatechange: (() => void) | null = null
  ontrack: ((event: unknown) => void) | null = null
  ondatachannel: ((event: {channel: MockDataChannel}) => void) | null = null
  listeners: Record<string, Set<() => void>> = {}

  createDataChannel() {
    return new MockDataChannel()
  }

  addEventListener(event: string, fn: () => void) {
    ;(this.listeners[event] ??= new Set()).add(fn)
  }

  removeEventListener(event: string, fn: () => void) {
    this.listeners[event]?.delete(fn)
  }

  restartIce() {}

  async createOffer() {
    return {type: 'offer', sdp: `mock-offer-${Math.random()}`}
  }

  async setLocalDescription(description?: SdpInit) {
    if (description?.type === 'rollback') {
      this.signalingState = 'stable'
      return
    }

    const nextDescription = description ?? (await this.createOffer())
    this.localDescription = nextDescription
    this.signalingState =
      nextDescription.type === 'offer' ? 'have-local-offer' : 'stable'

    this.listeners['icegatheringstatechange']?.forEach(listener => listener())
  }

  async setRemoteDescription(description: SdpInit) {
    this.remoteDescription = description
    this.signalingState = 'stable'
  }

  close() {
    this.connectionState = 'closed'
    this.iceConnectionState = 'closed'
    this.onconnectionstatechange?.()
  }

  getSenders() {
    return []
  }

  addTrack() {
    return {}
  }

  removeTrack() {}
}

const wait = (ms: number) => new Promise(res => setTimeout(res, ms))

const waitFor = async (
  check: () => boolean,
  timeoutMs = 2_000
): Promise<void> => {
  const start = Date.now()

  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for condition')
    }

    await wait(10)
  }
}

void test(
  'Trystero: createTopicStrategy accepts a custom steady announce interval',
  {timeout: 5_000},
  async () => {
    let announceCount = 0
    const joinRoom = createTopicStrategy({
      steadyAnnounceIntervalMs: 100,
      init: () => ({}),
      subscribeTopic: () => () => {},
      publishTopic: (_relay, _topic, _msg, {kind}) => {
        if (kind === 'announce') {
          announceCount++
        }
      }
    })
    const room = joinRoom(
      {
        appId: `topic-custom-announce-interval-${Date.now()}`,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await waitFor(() => announceCount >= 3, 500)
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

for (const reannounce of [true, false]) {
  void test(
    `Trystero: quiet-room disconnect reannouncing is ${reannounce ? 'enabled by default' : 'disabled explicitly'}`,
    {timeout: 5_000},
    async () => {
      const subscriptions: CapturedSubscription[] = []
      let announceCount = 0
      const joinRoom = createTopicStrategy({
        ...(reannounce ? {} : {reannounceOnDisconnect: false}),
        init: () => ({}),
        subscribeTopic: (_relay, topic, onMessage, {kind}) => {
          subscriptions.push({topic, onMessage, kind})
          return () => {}
        },
        publishTopic: (_relay, _topic, _msg, {kind}) => {
          if (kind === 'announce') {
            announceCount++
            return {nextAnnounceMs: 60_000}
          }
          return undefined
        }
      })
      const appId = `topic-reannounce-on-disconnect-${Date.now()}`
      const room = joinRoom(
        {
          appId,
          rtcPolyfill:
            MockRTCPeerConnection as unknown as typeof RTCPeerConnection
        },
        'room'
      )

      try {
        await waitFor(
          () =>
            announceCount > 0 && subscriptions.some(sub => sub.kind === 'root')
        )

        const root = subscriptions.find(sub => sub.kind === 'root')!
        const peers = Array.from({length: 3}, () => new MockPeer())
        const roomKey = genKey('', appId, 'room')

        for (const [i, peer] of peers.entries()) {
          const remotePeerId = testPeerId(`remote-${i}`)
          const offerId = `offer-${i}`
          const answer = await encrypt(
            roomKey,
            'answer-sdp',
            buildSignalAad('answer', remotePeerId, offerId)
          )
          await root.onMessage(root.topic, {
            peerId: remotePeerId,
            offerId,
            answer,
            peer
          })
        }
        // No scheduled startup pulse falls in the following observation window.
        await wait(2400)

        const countBeforeDisconnect = announceCount
        peers.forEach(peer => peer.destroy())

        await wait(50)
        assert.equal(announceCount - countBeforeDisconnect, reannounce ? 1 : 0)
        await wait(850)
        assert.equal(announceCount - countBeforeDisconnect, reannounce ? 3 : 0)
      } finally {
        await room.leave().catch(() => {})
      }
    }
  )
}

void test(
  'Trystero: topic strategy uses the prompt first signaling retry',
  {timeout: 4000},
  async () => {
    let root: {topic: string; onMessage: TopicOnMessage} | undefined
    let offers = 0
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      subscribeTopic: (_relay, topic, onMessage, {kind}) => {
        if (kind === 'root') {
          root = {topic, onMessage}
        }
        return () => {}
      },
      publishTopic: (_relay, _topic, message, {kind}) => {
        if (
          kind === 'signal' &&
          typeof message === 'string' &&
          (JSON.parse(message) as {offer?: unknown}).offer
        ) {
          offers++
        }
      }
    })
    const room = joinRoom(
      {
        appId: `prompt-retry-${Date.now()}`,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )
    try {
      const {peerId: selfId} = await room.getSelf()
      await waitFor(() => root !== undefined)
      await root!.onMessage(root!.topic, {peerId: higherPeerId(selfId)})
      await waitFor(() => offers >= 1)
      await waitFor(() => offers === 2, 2500)
    } finally {
      await room.leave()
    }
  }
)

void test(
  'Trystero: createTopicStrategy subscribes passive rooms to self and root without announcing',
  {timeout: 10_000},
  async () => {
    const subscriptions: CapturedSubscription[] = []
    const published: CapturedPublish[] = []
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      subscribeTopic: (_relay, topic, onMessage, context) => {
        subscriptions.push({topic, onMessage, kind: context.kind})
        return () => {}
      },
      publishTopic: (_relay, topic, msg, context) => {
        published.push({topic, msg, kind: context.kind})
      }
    })
    const room = joinRoom(
      {
        appId: `topic-passive-${Date.now()}`,
        passive: true,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await waitFor(() => subscriptions.length === 2)
      assert.deepEqual(
        subscriptions.map(sub => sub.kind),
        ['self', 'root']
      )
      await wait(100)
      assert.equal(
        published.filter(msg => msg.kind === 'announce').length,
        0,
        'passive room should never publish root announcements'
      )

      const root = subscriptions.find(sub => sub.kind === 'root')!
      await root.onMessage(root.topic, {peerId: 'z'.repeat(20)})
      await waitFor(() => published.some(msg => msg.kind === 'signal'))
      assert.equal(
        published.filter(msg => msg.kind === 'announce').length,
        0,
        'passive room should respond via signal without starting root announcements'
      )
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'Trystero: createTopicStrategy subscribes self topic before root topic',
  {timeout: 10_000},
  async () => {
    const order: Array<TopicSubscriptionContext['kind']> = []
    let selfReady = false
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      subscribeTopic: (_relay, _topic, _onMessage, context) => {
        if (context.kind === 'self') {
          selfReady = true
        } else {
          assert.equal(
            selfReady,
            true,
            'root subscription should not start before self subscription'
          )
        }

        order.push(context.kind)
        return () => {}
      },
      publishTopic: () => {}
    })
    const room = joinRoom(
      {
        appId: `topic-active-order-${Date.now()}`,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await waitFor(() => order.length === 2)
      assert.deepEqual(order, ['self', 'root'])
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'Trystero: createTopicStrategy has self topic ready before first direct SDP',
  {timeout: 10_000},
  async () => {
    let resolveSelfSubscribe: (() => void) | undefined
    let selfHandler = null as TopicOnMessage | null
    let rootSubscribed = false
    let directSdpDropped = false
    const selfReady = new Promise<void>(res => {
      resolveSelfSubscribe = res
    })
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      subscribeTopic: async (_relay, _topic, onMessage, context) => {
        if (context.kind === 'self') {
          await selfReady
          selfHandler = onMessage
        } else {
          rootSubscribed = true
          directSdpDropped = !selfHandler

          if (selfHandler) {
            void selfHandler(context.selfTopic, {
              peerId: testPeerId('active-peer'),
              offer: 'ephemeral-offer'
            })
          }
        }

        return () => {}
      },
      publishTopic: () => {}
    })
    const room = joinRoom(
      {
        appId: `topic-active-direct-sdp-${Date.now()}`,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await wait(50)
      assert.equal(rootSubscribed, false)

      resolveSelfSubscribe!()
      await waitFor(() => rootSubscribed)

      assert.equal(
        directSdpDropped,
        false,
        'ephemeral direct SDP should have a self-topic listener before root discovery begins'
      )
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'Trystero: un-awaited room.leave() followed immediately by joinRoom creates a fresh active room',
  {timeout: 5_000},
  async () => {
    let activeSubscriptions = 0
    let announceCount = 0
    const joinRoom = createTopicStrategy({
      init: () => ({}),
      subscribeTopic: () => {
        activeSubscriptions++
        return () => {
          activeSubscriptions--
        }
      },
      publishTopic: (_relay, _topic, _msg, {kind}) => {
        if (kind === 'announce') {
          announceCount++
        }
      }
    })
    const config = {
      appId: `topic-sync-rejoin-${Date.now()}`,
      rtcPolyfill: MockRTCPeerConnection as unknown as typeof RTCPeerConnection
    }

    const firstRoom = joinRoom(config, 'room')
    await waitFor(() => activeSubscriptions === 2 && announceCount > 0)

    void firstRoom.leave()
    const secondRoom = joinRoom(config, 'room')

    try {
      assert.notEqual(secondRoom, firstRoom)
      const countAtRejoin = announceCount
      await waitFor(() => announceCount > countAtRejoin)
      assert.equal(activeSubscriptions, 2)
    } finally {
      await secondRoom.leave().catch(() => {})
    }

    assert.equal(activeSubscriptions, 0)
  }
)

void test(
  'Trystero: createTopicStrategy honors custom announceWarmupIntervalsMs without extra recovery pulse',
  {timeout: 5_000},
  async () => {
    let announceCount = 0
    const joinRoom = createTopicStrategy({
      announceWarmupIntervalsMs: [80],
      steadyAnnounceIntervalMs: 60_000,
      init: () => ({}),
      subscribeTopic: () => () => {},
      publishTopic: (_relay, _topic, _msg, {kind}) => {
        if (kind === 'announce') {
          announceCount++
        }
      }
    })
    const room = joinRoom(
      {
        appId: `topic-custom-warmup-${Date.now()}`,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await waitFor(() => announceCount === 1)
      await waitFor(() => announceCount === 2, 500)
      await wait(400)
      assert.equal(
        announceCount,
        2,
        'custom warmup should emit only initial announce plus configured retries'
      )
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'Trystero: graceful peer leave does not trigger a reannounce burst',
  {timeout: 5_000},
  async () => {
    let root: CapturedSubscription | undefined
    let announceCount = 0
    const joinRoom = createTopicStrategy({
      announceWarmupIntervalsMs: [60],
      init: () => ({}),
      subscribeTopic: (_relay, topic, onMessage, {kind}) => {
        if (kind === 'root') {
          root = {topic, onMessage, kind}
        }
        return () => {}
      },
      publishTopic: (_relay, _topic, _msg, {kind}) => {
        if (kind === 'announce') {
          announceCount++
        }
      }
    })
    const appId = `topic-graceful-leave-${Date.now()}`
    const room = joinRoom(
      {
        appId,
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      await waitFor(() => announceCount === 2 && root !== undefined)
      const peer = new MockPeer()
      const remotePeerId = testPeerId('graceful-remote')
      const offerId = 'offer-graceful'
      const answer = await encrypt(
        genKey('', appId, 'room'),
        'answer-sdp',
        buildSignalAad('answer', remotePeerId, offerId)
      )
      await root!.onMessage(root!.topic, {
        peerId: remotePeerId,
        offerId,
        answer,
        peer
      })
      await waitFor(() => Boolean(peer.handlers.data))

      const before = announceCount
      peer.handlers.data!(encodeInternalAction('leave'))
      await wait(200)
      assert.equal(
        announceCount,
        before,
        'graceful leave must not re-burst root announcements'
      )
    } finally {
      await room.leave().catch(() => {})
    }
  }
)

void test(
  'Trystero: graceful leave reannounces only when opening a maxUsers slot for a rejected waiter',
  {timeout: 10_000},
  async () => {
    const realm = createMemoryRtcRealm()
    const listeners = new Map<
      string,
      Set<{owner: string; fn: TopicOnMessage}>
    >()
    const announcesByOwner = new Map<string, number>()

    const makeJoin = (owner: string) =>
      createTopicStrategy({
        announceWarmupIntervalsMs: [50],
        steadyAnnounceIntervalMs: 60_000,
        init: () => ({}),
        subscribeTopic: (_relay, topic, onMessage) => {
          const entry = {owner, fn: onMessage}
          let set = listeners.get(topic)
          if (!set) {
            set = new Set()
            listeners.set(topic, set)
          }
          set.add(entry)
          return () => {
            set.delete(entry)
          }
        },
        publishTopic: (_relay, topic, msg, {kind}) => {
          if (kind === 'announce') {
            announcesByOwner.set(owner, (announcesByOwner.get(owner) ?? 0) + 1)
          }
          for (const sub of listeners.get(topic) ?? []) {
            // Suppress self-echo to mirror MQTT 5 No Local.
            if (sub.owner !== owner) {
              queueMicrotask(() => void sub.fn(topic, msg))
            }
          }
        }
      })

    const appId = `topic-maxusers-waiter-${Date.now()}`
    const [userA, userB, userC] = await Promise.all([
      createUserIdentity(),
      createUserIdentity(),
      createUserIdentity()
    ])
    const roomA = makeJoin('a')(
      {appId, identity: userA, maxUsers: 2, rtcPolyfill: realm.rtcPolyfill},
      'room'
    )
    const roomB1 = makeJoin('b1')(
      {appId, identity: userB, maxUsers: 2, rtcPolyfill: realm.rtcPolyfill},
      'room'
    )
    const roomB2 = makeJoin('b2')(
      {appId, identity: userB, maxUsers: 2, rtcPolyfill: realm.rtcPolyfill},
      'room'
    )
    let roomC: ReturnType<typeof roomA.leave> extends Promise<void>
      ? typeof roomA | undefined
      : never

    try {
      await waitFor(
        () =>
          Object.keys(roomA.getPeers()).length === 2 &&
          (announcesByOwner.get('a') ?? 0) === 2
      )

      const cErrors: string[] = []
      roomC = makeJoin('c')(
        {appId, identity: userC, maxUsers: 2, rtcPolyfill: realm.rtcPolyfill},
        'room'
      )
      roomC.onError(err => cErrors.push(err.code))
      await waitFor(() => cErrors.includes('room-full'))
      await wait(120)

      // Leaving one of userB's two tabs keeps userB in the room (no slot opened).
      const beforeB1Leave = announcesByOwner.get('a') ?? 0
      await roomB1.leave()
      await waitFor(() => Object.keys(roomA.getPeers()).length === 1)
      await wait(120)
      assert.equal(announcesByOwner.get('a'), beforeB1Leave)

      // Leaving userB's last tab opens a slot and wakes waiting userC.
      await roomB2.leave()
      await waitFor(() => (announcesByOwner.get('a') ?? 0) > beforeB1Leave)
      await waitFor(() => Boolean(roomA.getUsers()[userC.userId]))

      // Once the waiter was woken and no new waiter was rejected, userC leaving
      // gracefully does not trigger another reannounce burst.
      await wait(120)
      const beforeCLeave = announcesByOwner.get('a') ?? 0
      await roomC.leave()
      await waitFor(() => Object.keys(roomA.getPeers()).length === 0)
      await wait(120)
      assert.equal(announcesByOwner.get('a'), beforeCLeave)
    } finally {
      await Promise.all([
        roomA.leave().catch(() => {}),
        roomB1.leave().catch(() => {}),
        roomB2.leave().catch(() => {}),
        roomC?.leave().catch(() => {})
      ])
      realm.clear()
    }
  }
)

void test(
  'Trystero: createTopicStrategy registers signalPeer on subscribe for relays without self-echo',
  {timeout: 5_000},
  async () => {
    const relay0Subs = new Map<string, TopicOnMessage>()
    let relay1Ready = false
    const relay1Signals: string[] = []
    const joinRoom = createTopicStrategy<number>({
      announceWarmupIntervalsMs: [],
      init: () => [0, 1],
      subscribeTopic: (relayId, _topic, onMessage, {kind}) => {
        if (relayId === 0) {
          relay0Subs.set(kind, onMessage)
        } else if (kind === 'root') {
          relay1Ready = true
        }
        return () => {}
      },
      publishTopic: (relayId, _topic, msg, {kind}) => {
        if (relayId === 1 && kind === 'signal') {
          relay1Signals.push(
            typeof msg === 'string' ? msg : JSON.stringify(msg)
          )
        }
      }
    })
    const appId = `topic-eager-signal-peer-${Date.now()}`
    const room = joinRoom(
      {
        appId,
        use: [scale()],
        rtcPolyfill:
          MockRTCPeerConnection as unknown as typeof RTCPeerConnection
      },
      'room'
    )

    try {
      const {peerId: selfId} = await room.getSelf()
      await waitFor(() => relay0Subs.has('root') && relay1Ready)
      // Discover a lower-ID peer strictly on relay 0; relay 1 has never
      // received any message (including self-echo), yet scale()'s dialPeer
      // must still be able to signal on relay 1.
      const {hashTopic} = await import('../../packages/core/src/crypto.ts')
      const {libName, topicPath} =
        await import('../../packages/core/src/utils.ts')
      const rootTopic = await hashTopic(topicPath(libName, appId, 'room'))
      await relay0Subs.get('root')!(rootTopic, {peerId: lowerPeerId(selfId)})
      await waitFor(() => relay1Signals.length > 0)
      assert.ok(relay1Signals.length >= 1)
    } finally {
      await room.leave().catch(() => {})
    }
  }
)
