import assert from 'node:assert/strict'
import {signRoomAuth} from '../../packages/core/src/crypto.ts'
import {
  createUserIdentity,
  jwkToCompactPub
} from '../../packages/core/src/identity.ts'
import type {
  ConnectionDirection,
  OfferCheckoutFn,
  PeerHandle,
  PeerHandlers,
  Signal,
  SignalContext
} from '../../packages/core/src/internal-types.ts'
import {
  computeTargetNeighbors,
  createOverlayManager,
  hashRingKey,
  packGossipControlFrames,
  scale,
  signPeerDescriptor,
  type OverlayManager,
  type PeerDescriptor
} from '../../packages/core/src/scale/index.ts'
import {
  createSignalHandler,
  getState,
  markPeerConnected
} from '../../packages/core/src/signal-handler.ts'
import type {
  Room,
  RoomError,
  ScalePluginApi,
  UserIdentity
} from '../../packages/core/src/types.ts'
import {
  cmpStr,
  mkViolationErr,
  peerBannedErr,
  toJson
} from '../../packages/core/src/utils.ts'
import {createMemorySignalBus} from './memory-rtc.ts'
import {makeOverlayPipe} from './overlay-harness.ts'
import {
  allocTestPeerIds,
  createSortedJoinRooms,
  getTestEndpointByPeerId,
  LinkedPeer,
  wait,
  waitFor
} from './peer-harness.ts'
import test from './test.ts'

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

const signTestDescriptor = async (
  peerId: string,
  seq: number,
  neighbors: string[],
  appId: string,
  roomId: string,
  user: UserIdentity | null = null
): Promise<PeerDescriptor> => {
  const ep = getTestEndpointByPeerId(peerId)
  const signPubKey = jwkToCompactPub(ep.signPubJwk)
  const encPair = await crypto.subtle.generateKey(
    {name: 'ECDH', namedCurve: 'P-256'},
    true,
    ['deriveBits']
  )
  const encPubKey = jwkToCompactPub(
    await crypto.subtle.exportKey('jwk', encPair.publicKey)
  )
  return signPeerDescriptor(
    {
      peerId,
      seq,
      neighbors: [...neighbors].sort(),
      signPubKey,
      encPubKey
    },
    {
      peerId,
      signPrivateKey: ep.signPrivateKey,
      signPubKey,
      encPrivateKey: encPair.privateKey,
      encPubKey
    },
    appId,
    roomId,
    '',
    user
  )
}

const deliverDescriptors = (
  target: OverlayManager,
  fromPeerId: string,
  descriptors: PeerDescriptor[]
): void => {
  for (const frame of packGossipControlFrames(descriptors)) {
    target.handleOverlayFrame(fromPeerId, frame.slice().buffer)
  }
}

const isDesignatedBridgeFor = (
  selfId: string,
  peerId: string,
  roster: readonly string[],
  roomSalt: string
): boolean => {
  const wantLower = selfId < peerId
  const salt = toJson([roomSalt, wantLower ? 'bridge-lo' : 'bridge-hi', peerId])
  const selfKey = hashRingKey(salt, selfId)
  let better = 0
  for (const id of roster) {
    if (id === selfId || (wantLower ? !(id < peerId) : !(id > peerId))) {
      continue
    }
    if (cmpStr(hashRingKey(salt, id), selfKey) < 0) {
      better++
      if (better >= 2) {
        return false
      }
    }
  }
  return true
}

const makeManager = (
  selfId: string,
  appId: string,
  roomId: string,
  extra: Partial<Parameters<typeof createOverlayManager>[0]> = {}
): OverlayManager =>
  createOverlayManager({
    selfId,
    appId,
    roomId,
    config: {maxDirectPeers: 4},
    getLocalEndpointIdentity: () => getTestEndpointByPeerId(selfId),
    onVirtualPeerJoin: () => true,
    onVirtualPeerLeave: () => {},
    onDeliverData: () => {},
    ...extra
  })

void test('BootstrapState: newcomer holds ring dials until initial descriptors converge, while required peers dial immediately', async () => {
  const ids = allocTestPeerIds(9).sort()
  const newcomerId = ids[0]!
  const existingIds = ids.slice(1)
  const appId = 'bs-converge-app'
  const roomId = 'bs-converge-room'
  const roomSalt = toJson([appId, roomId])

  // Choose 2 bridges strictly outside newcomer's converged ring targets so
  // missing ring targets are guaranteed non-empty (no probabilistic flake).
  const convergedTargets = computeTargetNeighbors(newcomerId, ids, 4, roomSalt)
  const nonTargetBridges = existingIds
    .filter(id => !convergedTargets.has(id))
    .slice(0, 2)
  assert.equal(nonTargetBridges.length, 2)

  const existing = existingIds.map(id => makeManager(id, appId, roomId))
  const byId = new Map(existingIds.map((id, i) => [id, existing[i]!]))
  const newcomer = makeManager(newcomerId, appId, roomId, {
    // Large settle window guarantees convergence, not the fallback timer, wakes dialing.
    bootstrapSettleMs: 60_000
  })

  try {
    // Wire existingIds into a 4-regular circulant graph.
    for (let i = 0; i < existing.length; i++) {
      for (const offset of [1, 2]) {
        const j = (i + offset) % existing.length
        const a = existingIds[i]!
        const b = existingIds[j]!
        existing[i]!.addDirectPeer(b, makeOverlayPipe(a, existing[j]!))
        existing[j]!.addDirectPeer(a, makeOverlayPipe(b, existing[i]!))
      }
    }
    await waitFor(
      () => existing.every(m => m.getSnapshot().roomPeerIds.length === 7),
      3_000
    )

    const notified: Array<{rosterSize: number; targets: string[]}> = []
    newcomer.setOnTargetsChanged(targets => {
      notified.push({
        rosterSize: newcomer.getSnapshot().roomPeerIds.length + 1,
        targets: [...targets]
      })
    })

    for (const bridgeId of nonTargetBridges) {
      const bridge = byId.get(bridgeId)!
      newcomer.addDirectPeer(bridgeId, makeOverlayPipe(newcomerId, bridge))
      bridge.addDirectPeer(newcomerId, makeOverlayPipe(bridgeId, newcomer))
    }

    await waitFor(
      () =>
        newcomer.getSnapshot().roomPeerIds.length === existingIds.length &&
        notified.length > 0,
      3_000
    )
    await wait(30)

    for (const entry of notified) {
      assert.equal(
        entry.rosterSize,
        ids.length,
        'newcomer must not dial intermediate partial rosters before convergence'
      )
      assert.ok(
        entry.targets.length <= 2,
        `expected at most maxDirectPeers - directCount (2) dials, got ${entry.targets.length}`
      )
      for (const targetId of entry.targets) {
        assert.equal(
          convergedTargets.has(targetId),
          true,
          'every dialed peer must belong to the converged ring'
        )
      }
    }

    // Required peers bypass settling immediately even with a silent direct neighbor.
    const [reqSelf, reqSilent, reqTarget, reqOther] = allocTestPeerIds(4)
    const settlingMgr = makeManager(reqSelf!, 'bs-req-app', 'bs-req-room', {
      bootstrapSettleMs: 60_000
    })
    const settlingDials: string[][] = []
    try {
      settlingMgr.setOnTargetsChanged(ts => settlingDials.push([...ts]))
      settlingMgr.addDirectPeer(
        reqSilent!,
        new LinkedPeer() as unknown as PeerHandle
      )
      settlingMgr.notePeerDiscovered(reqOther!)
      settlingMgr.requireDirectPeer(reqTarget!, {dial: false})
      settlingMgr.syncTargets()
      await flushMicrotasks()
      assert.deepEqual(settlingDials, [[reqTarget!]])
    } finally {
      settlingMgr.destroy()
    }
  } finally {
    newcomer.destroy()
    existing.forEach(m => m.destroy())
  }
})

void test('BootstrapState: epoch-0 isolated-grace fallback, settled-partial fallback, re-isolation, and clean teardown', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  assert.equal(Date.now(), 0)

  const ids = allocTestPeerIds(9).sort()
  const selfId = ids[0]!
  const candidates = ids.slice(1)
  const appId = 'bs-timers-app'
  const roomId = 'bs-timers-room'

  const mgr = makeManager(selfId, appId, roomId, {
    bootstrapSettleMs: 500
  })
  const dials: string[][] = []
  mgr.setOnTargetsChanged(ts => dials.push([...ts]))

  try {
    for (const cid of candidates) {
      mgr.notePeerDiscovered(cid)
    }
    const initialTargets = mgr.getTargetNeighbors()
    const nonTarget = candidates.find(id => !initialTargets.has(id))!
    assert.ok(nonTarget)

    await flushMicrotasks()
    assert.equal(dials.length, 1)
    assert.deepEqual(new Set(dials[0]), initialTargets)

    // Still inside isolated-grace at 1,499ms (starting from Date.now() === 0).
    t.mock.timers.tick(1_499)
    await flushMicrotasks()
    assert.equal(mgr.shouldConnectPeer(nonTarget, 'outbound'), false)

    // Exact transition to isolated-open at 1,500ms (no epoch-0 double-wait).
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(mgr.shouldConnectPeer(nonTarget, 'outbound'), true)

    // Once initial ring dials stall at 2,000ms, fallback candidates are emitted automatically.
    t.mock.timers.tick(500)
    await flushMicrotasks()
    const allDialed = new Set(dials.flat())
    assert.ok(
      candidates.some(id => !initialTargets.has(id) && allDialed.has(id)),
      'isolated-open must emit non-target fallback candidates after initial targets stall'
    )

    // Advance well past all remaining fallback windows; scheduler goes completely silent.
    for (let i = 0; i < 6; i++) {
      t.mock.timers.tick(2_000)
      await flushMicrotasks()
    }
    const countAfterExhaustion = dials.length
    t.mock.timers.tick(120_000)
    await flushMicrotasks()
    assert.equal(dials.length, countAfterExhaustion)
  } finally {
    mgr.destroy()
  }

  // Separate manager starting at mocked epoch 0 for settling -> settled-partial and re-isolation.
  t.mock.timers.setTime(0)
  const [sSelf, sSilent1, sSilent2, sCand1, sCand2] = allocTestPeerIds(5)
  const sMgr = makeManager(sSelf!, 'bs-settle-app', 'bs-settle-room', {
    bootstrapSettleMs: 500
  })
  const sDials: string[][] = []
  sMgr.setOnTargetsChanged(ts => sDials.push([...ts]))

  try {
    const p1 = new LinkedPeer() as unknown as PeerHandle
    sMgr.addDirectPeer(sSilent1!, p1)
    sMgr.notePeerDiscovered(sCand1!)
    sMgr.notePeerDiscovered(sCand2!)
    await flushMicrotasks()
    assert.deepEqual(sDials, [])

    t.mock.timers.tick(499)
    await flushMicrotasks()
    assert.deepEqual(sDials, [])

    // Exact transition to settled-partial at 500ms (no epoch-0 double-wait).
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(sDials.length, 1)
    assert.deepEqual(new Set(sDials[0]), new Set([sCand1!, sCand2!]))

    // Let dials stall, drop last direct peer (re-isolation), then reconnect to a new silent peer:
    // must re-enter settling and hold ring dials for a fresh 500ms window.
    t.mock.timers.tick(2_000)
    await flushMicrotasks()
    sDials.length = 0
    sMgr.removeDirectPeer(sSilent1!, p1)
    const p2 = new LinkedPeer() as unknown as PeerHandle
    sMgr.addDirectPeer(sSilent2!, p2)
    await flushMicrotasks()
    assert.deepEqual(sDials, [])

    t.mock.timers.tick(499)
    await flushMicrotasks()
    assert.deepEqual(sDials, [])

    // Destroy before the settle timer fires: zero callbacks after teardown.
    sMgr.destroy()
    t.mock.timers.tick(5_000)
    await flushMicrotasks()
    assert.deepEqual(sDials, [])
  } finally {
    sMgr.destroy()
  }
})

void test('hasConvergedComponent ignores disconnected stale cached descriptors when bootstrapping a newcomer', async () => {
  const ids = allocTestPeerIds(9).sort()
  const cliqueIds = ids.slice(0, 5)
  const newcomerId = ids[5]!
  const stalePeerId = ids[6]!
  const missingNeighborId = ids[7]!
  const spamId = ids[8]!
  const appId = 'bfs-conv-app'
  const roomId = 'bfs-conv-room'

  const clique = cliqueIds.map(id => makeManager(id, appId, roomId))
  const newcomer = makeManager(newcomerId, appId, roomId, {
    bootstrapSettleMs: 60_000
  })

  try {
    for (let i = 0; i < clique.length; i++) {
      for (let j = i + 1; j < clique.length; j++) {
        clique[i]!.addDirectPeer(
          cliqueIds[j]!,
          makeOverlayPipe(cliqueIds[i]!, clique[j]!)
        )
        clique[j]!.addDirectPeer(
          cliqueIds[i]!,
          makeOverlayPipe(cliqueIds[j]!, clique[i]!)
        )
      }
    }
    await waitFor(
      () => clique.every(m => m.getSnapshot().roomPeerIds.length === 4),
      3_000
    )

    // Inject an unreachable cached descriptor whose sole neighbor is missing.
    const staleDesc = await signTestDescriptor(
      stalePeerId,
      1,
      [missingNeighborId],
      appId,
      roomId
    )
    deliverDescriptors(clique[0]!, cliqueIds[1]!, [staleDesc])
    await waitFor(
      () => clique[0]!.getPeerSignPublicKey(stalePeerId) !== undefined,
      2_000
    )

    const dials: string[][] = []
    newcomer.setOnTargetsChanged(ts => dials.push([...ts]))
    newcomer.addDirectPeer(
      cliqueIds[0]!,
      makeOverlayPipe(newcomerId, clique[0]!)
    )
    clique[0]!.addDirectPeer(
      newcomerId,
      makeOverlayPipe(cliqueIds[0]!, newcomer)
    )

    // Newcomer must converge on its live 6-peer component immediately (not wait 60s on staleDesc).
    await waitFor(
      () =>
        newcomer.getSnapshot().roomPeerIds.length === 5 &&
        newcomer.getPeerSignPublicKey(stalePeerId) !== undefined &&
        dials.length > 0,
      3_000
    )

    // Confirm newcomer is truly in 'converged' (unverified discovery spam cannot enter targets).
    const beforeSpam = [...newcomer.getTargetNeighbors()].sort()
    newcomer.notePeerDiscovered(spamId)
    assert.deepEqual([...newcomer.getTargetNeighbors()].sort(), beforeSpam)
    assert.equal(newcomer.getTargetNeighbors().has(spamId), false)
  } finally {
    newcomer.destroy()
    clique.forEach(m => m.destroy())
  }
})

void test('RingDialState: enforces in-flight budget, ranks dialable tiers first, rotates past stalled targets, stays silent when exhausted, and retries on degree drop or disconnect', async t => {
  const appId = 'ring-dial-app'
  const roomId = 'ring-dial-room'
  const roomSalt = toJson([appId, roomId])
  const pool = allocTestPeerIds(16).sort()

  // Pick a middle peerId whose 4 ring targets are all distinct and include both lower and higher IDs.
  let selfId = ''
  let ringTargets: string[] = []
  for (const candidate of pool.slice(4, 12)) {
    const ts = [...computeTargetNeighbors(candidate, pool, 4, roomSalt)]
    if (
      ts.length === 4 &&
      ts.some(id => id < candidate) &&
      ts.some(id => id > candidate)
    ) {
      selfId = candidate
      ringTargets = ts
      break
    }
  }
  assert.ok(selfId, 'expected a peer with 4 distinct mixed-order ring targets')

  const targetSet = new Set(ringTargets)
  const others = pool.filter(id => id !== selfId && !targetSet.has(id))
  const bridgeA = others[0]!
  const bridgeB = others[1]!
  const fillers = others.slice(2)

  // Assign degrees so we exercise all 3 priority tiers:
  // - lowerFull (< selfId, degree 4, routed) -> Tier 1
  // - saturated (degree 8 == maxBridgePeerDegree) -> Tier 2
  // - remaining targets -> Tier 0 (degree 2 < maxDirectPeers)
  const lowerFull = ringTargets.find(id => id < selfId)!
  const higherTarget = ringTargets.find(id => id > selfId)!
  const remaining = ringTargets.filter(
    id => id !== lowerFull && id !== higherTarget
  )
  const saturated = remaining[0]!
  const tier0Other = remaining[1]!

  const neighborMap = new Map<string, Set<string>>()
  const link = (a: string, b: string) => {
    ;(neighborMap.get(a) ?? neighborMap.set(a, new Set()).get(a)!).add(b)
    ;(neighborMap.get(b) ?? neighborMap.set(b, new Set()).get(b)!).add(a)
  }
  // Connect everyone to bridgeA so the whole 16-peer component is mutually routed.
  link(bridgeA, selfId)
  link(bridgeB, selfId)
  for (const id of pool) {
    if (id !== selfId && id !== bridgeA) {
      link(bridgeA, id)
    }
  }
  // Give lowerFull 3 extra filler neighbors (total 4 >= maxDirectPeers).
  for (const f of fillers.slice(0, 3)) {
    link(lowerFull, f)
  }
  // Give saturated 7 extra filler neighbors (total 8 == maxBridgePeerDegree).
  for (const f of fillers.slice(0, 7)) {
    link(saturated, f)
  }

  // Pre-sign all descriptors before enabling mocked timers so WebCrypto finishes cleanly.
  const initialDescs = await Promise.all(
    pool
      .filter(id => id !== selfId)
      .map(id =>
        signTestDescriptor(id, 1, [...neighborMap.get(id)!], appId, roomId)
      )
  )
  const saturatedFreedDesc = await signTestDescriptor(
    saturated,
    2,
    [bridgeA],
    appId,
    roomId
  )

  const mgr = makeManager(selfId, appId, roomId, {
    bootstrapSettleMs: 60_000
  })
  const realSetTimeout = globalThis.setTimeout
  const waitReal = async (check: () => boolean) => {
    const start = performance.now()
    while (!check()) {
      if (performance.now() - start > 5_000) {
        throw new Error('timed out waiting for descriptor verification')
      }
      await new Promise<void>(r => realSetTimeout(r, 2))
    }
  }

  try {
    await mgr.getLocalCryptoIdentity()
    t.mock.timers.enable({apis: ['setTimeout', 'Date']})

    const dials: string[][] = []
    mgr.setOnTargetsChanged(ts => dials.push([...ts]))

    const handleA = new LinkedPeer() as unknown as PeerHandle
    const handleB = new LinkedPeer() as unknown as PeerHandle
    mgr.addDirectPeer(bridgeA, handleA)
    mgr.addDirectPeer(bridgeB, handleB)
    deliverDescriptors(mgr, bridgeA, initialDescs)

    await waitReal(() => mgr.getSnapshot().roomPeerIds.length === 15)
    await flushMicrotasks()

    // 1. First batch picks the 2 Tier-0 targets (slots = 4 - 2 = 2), ahead of Tier 1 and Tier 2.
    assert.equal(dials.length, 1)
    assert.deepEqual(new Set(dials[0]), new Set([higherTarget, tier0Other]))

    // 2. Repeated syncTargets while both are in-flight does not over-dial.
    mgr.syncTargets()
    await flushMicrotasks()
    assert.equal(dials.length, 1)

    // 3. One connects (directCount = 3); the other is still in-flight (slots = 4 - 3 - 1 = 0).
    const handleTier0 = new LinkedPeer() as unknown as PeerHandle
    mgr.addDirectPeer(tier0Other, handleTier0)
    await flushMicrotasks()
    assert.equal(dials.length, 1)

    // 4. higherTarget stalls at 2,000ms -> rotates to Tier 1 (lowerFull), no head-of-line blocking!
    t.mock.timers.tick(1_999)
    await flushMicrotasks()
    assert.equal(dials.length, 1)
    t.mock.timers.tick(1)
    await flushMicrotasks()
    assert.equal(dials.length, 2)
    assert.deepEqual(dials[1], [lowerFull])

    // 5. lowerFull stalls at +2,000ms -> rotates to Tier 2 (saturated).
    t.mock.timers.tick(2_000)
    await flushMicrotasks()
    assert.equal(dials.length, 3)
    assert.deepEqual(dials[2], [saturated])

    // 6. saturated stalls -> all ring targets exhausted -> complete idle-room silence.
    t.mock.timers.tick(2_000)
    await flushMicrotasks()
    assert.equal(dials.length, 3)
    t.mock.timers.tick(120_000)
    await flushMicrotasks()
    assert.equal(dials.length, 3)

    // 7. When saturated's advertised degree drops (8 -> 1), it becomes retryable immediately.
    deliverDescriptors(mgr, bridgeA, [saturatedFreedDesc])
    await waitReal(() => dials.length === 4)
    assert.deepEqual(dials[3], [saturated])

    // 8. Let saturated stall again, then drop a local direct peer -> stalled targets reset and retry.
    t.mock.timers.tick(2_000)
    await flushMicrotasks()
    assert.equal(dials.length, 4)
    mgr.removeDirectPeer(bridgeB, handleB)
    await flushMicrotasks()
    assert.equal(dials.length, 5)
    assert.ok(dials[4]!.length >= 1 && dials[4]!.length <= 2)
  } finally {
    mgr.destroy()
  }
})

void test('ConnectionDirection: distinguishes outbound, inbound, and answer; preserves 2nd-bridge redundancy; prevents spurious peer-connect-failed', async t => {
  const ids = allocTestPeerIds(13).sort()
  const existingIds = ids.slice(0, 12)
  const unreachableId = ids[12]!
  const appId = 'conn-dir-app'
  const roomId = 'conn-dir-room'
  const roomSalt = toJson([appId, roomId])

  const managers = existingIds.map(id => makeManager(id, appId, roomId))
  try {
    // 12-peer 4-regular circulant graph (every peer has directCount === 4 === maxDirectPeers).
    for (let i = 0; i < managers.length; i++) {
      for (const offset of [1, 2]) {
        const j = (i + offset) % managers.length
        managers[i]!.addDirectPeer(
          existingIds[j]!,
          makeOverlayPipe(existingIds[i]!, managers[j]!)
        )
        managers[j]!.addDirectPeer(
          existingIds[i]!,
          makeOverlayPipe(existingIds[j]!, managers[i]!)
        )
      }
    }
    await waitFor(
      () =>
        managers.every(
          m =>
            m.getSnapshot().directPeerIds.length === 4 &&
            m.getSnapshot().roomPeerIds.length === 11
        ),
      3_000
    )

    let checkedNonTargetNonBridge = false
    let checkedTarget = false
    let checkedBridge = false

    for (const m of managers) {
      const selfId = m.getSnapshot().peerId
      const direct = new Set(m.getSnapshot().directPeerIds)
      const targets = m.getTargetNeighbors()
      for (const otherId of existingIds) {
        if (otherId === selfId || direct.has(otherId)) {
          continue
        }
        const isTarget = targets.has(otherId)
        const isBridge = isDesignatedBridgeFor(
          selfId,
          otherId,
          existingIds,
          roomSalt
        )
        if (!isTarget && !isBridge && !checkedNonTargetNonBridge) {
          assert.equal(m.shouldConnectPeer(otherId, 'outbound'), false)
          assert.equal(m.shouldConnectPeer(otherId, 'inbound'), false)
          // Targeted answer is still accepted below maxBridgePeerDegree!
          assert.equal(m.shouldConnectPeer(otherId, 'answer'), true)
          // Unreachable peer is accepted inbound for bridging.
          assert.equal(m.shouldConnectPeer(unreachableId, 'inbound'), true)
          // Inbound-only reservation admits inbound/answer without triggering
          // premature outbound dials or polluting getTargetNeighbors().
          m.reserveInboundDirectPeer(otherId)
          assert.equal(m.shouldConnectPeer(otherId, 'outbound'), false)
          assert.equal(m.shouldConnectPeer(otherId, 'inbound'), true)
          assert.equal(m.shouldConnectPeer(otherId, 'answer'), true)
          assert.equal(m.getTargetNeighbors().has(otherId), false)
          // Upgrading to required admits outbound too (and never downgrades back).
          m.requireDirectPeer(otherId, {dial: false})
          m.reserveInboundDirectPeer(otherId)
          assert.equal(m.shouldConnectPeer(otherId, 'outbound'), true)
          assert.equal(m.shouldConnectPeer(otherId, 'inbound'), true)
          assert.equal(m.getTargetNeighbors().has(otherId), true)
          checkedNonTargetNonBridge = true
        } else if (isTarget && !checkedTarget) {
          assert.equal(m.shouldConnectPeer(otherId, 'inbound'), true)
          checkedTarget = true
        } else if (!isTarget && isBridge && !checkedBridge) {
          // 2nd-bridge redundancy even though routes[otherId] is already populated.
          assert.ok(m.getRoute(otherId))
          assert.equal(m.shouldConnectPeer(otherId, 'inbound'), true)
          checkedBridge = true
        }
      }
    }
    assert.equal(checkedNonTargetNonBridge, true)
    assert.equal(checkedTarget, true)
    assert.equal(checkedBridge, true)

    // At maxBridgePeerDegree (8), non-required 'answer' and 'inbound' are rejected,
    // while required peers are still accepted and banned/quarantined peers are rejected.
    const full = managers[0]!
    const extraPeers = allocTestPeerIds(20).slice(13)
    for (const eid of extraPeers.slice(0, 4)) {
      full.addDirectPeer(eid, new LinkedPeer() as unknown as PeerHandle)
    }
    assert.equal(full.getSnapshot().directPeerIds.length, 8)
    const probe = extraPeers[4]!
    assert.equal(full.shouldConnectPeer(probe, 'inbound'), false)
    assert.equal(full.shouldConnectPeer(probe, 'answer'), false)
    full.requireDirectPeer(probe, {dial: false})
    assert.equal(full.shouldConnectPeer(probe, 'answer'), true)
    full.markPeerBanned(probe)
    assert.equal(full.shouldConnectPeer(probe, 'answer'), false)
  } finally {
    managers.forEach(m => m.destroy())
  }

  // Signal-handler race: offerer learns a route before the answer arrives.
  // With 'answer' admission, the answer completes and ticking past answeringTtlMs
  // (23,333ms) emits zero peer-connect-failed errors; unmatched answers drop before decrypt.
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const [lowId, highId, strangerId] = allocTestPeerIds(3).sort()
  const errors: RoomError[] = []
  let routeAppearedMidFlight = false
  let lowToPlainCalls = 0
  const lowDirections: ConnectionDirection[] = []
  let lowConnected = false
  let highConnected = false
  let highPeerHandlers: PeerHandlers = {}

  const makeMockPeer = (onSignal?: (s: Signal) => void): PeerHandle => {
    const handlers: PeerHandlers = {}
    const handle = {
      isDead: false,
      connection: {} as RTCPeerConnection,
      setHandlers(next: PeerHandlers) {
        Object.assign(handlers, next)
      },
      destroy() {
        handle.isDead = true
      },
      async signal(sig: Signal) {
        onSignal?.(sig)
        if (sig.type === 'offer') {
          highPeerHandlers = handlers
          handlers.signal?.({type: 'answer', sdp: 'ans-sdp'})
        } else if (sig.type === 'answer') {
          handlers.connect?.()
          highPeerHandlers.connect?.()
        }
      }
    }
    return handle as unknown as PeerHandle
  }

  const makeCtx = (
    selfId: string,
    overrides: Partial<SignalContext>
  ): SignalContext => ({
    appId: 'ans-race',
    getRoomId: () => 'r',
    config: {appId: 'ans-race'},
    peerStates: new Map(),
    getRootTopicPlaintext: () => 'root',
    rootTopicP: Promise.resolve('root'),
    selfTopicP: Promise.resolve(`self-${selfId}`),
    toPlain: async s => s,
    toCipher: async s => s,
    isLeaving: () => false,
    onError: err => errors.push(err),
    checkoutOffers: (async () => [
      {peer: makeMockPeer(), offer: 'off-sdp', offerId: 'oid-1'}
    ]) as OfferCheckoutFn,
    claimLeasedOffer: () => true,
    reclaimLeasedOffer: () => {},
    encryptOffer: async () => 'off-sdp',
    initPeer: () => makeMockPeer(),
    connectPeer: () => {},
    disconnectPeer: () => {},
    announceIntervals: [],
    announceIntervalMs: 5_333,
    getSelfIdNow: () => selfId,
    selfIdP: Promise.resolve(selfId),
    ...overrides
  })

  const lowPeerStates: SignalContext['peerStates'] = new Map()
  const highPeerStates: SignalContext['peerStates'] = new Map()
  const lowHandler = createSignalHandler(
    makeCtx(lowId!, {
      peerStates: lowPeerStates,
      toPlain: async s => {
        lowToPlainCalls++
        return s
      },
      connectPeer: (peer, pid) => {
        markPeerConnected(getState(lowPeerStates, pid), peer)
        lowConnected = true
      },
      shouldConnectPeer: (_pid, dir) => {
        lowDirections.push(dir)
        if (routeAppearedMidFlight) {
          return dir === 'answer'
        }
        return true
      }
    })
  )
  const highHandler = createSignalHandler(
    makeCtx(highId!, {
      peerStates: highPeerStates,
      connectPeer: (peer, pid) => {
        markPeerConnected(getState(highPeerStates, pid), peer)
        highConnected = true
      }
    })
  )

  const toHigh: string[] = []
  const toLow: string[] = []
  await lowHandler.handleMessage(0)('root', {peerId: highId}, (_t, msg) => {
    toHigh.push(msg)
  })
  assert.equal(toHigh.length, 1)

  await highHandler.handleMessage(0)(
    `self-${highId}`,
    toHigh[0]!,
    (_t, msg) => {
      toLow.push(msg)
    }
  )
  await flushMicrotasks()
  assert.equal(toLow.length, 1)

  // Unsolicited answer with no matching outbound offer is dropped before shouldConnectPeer & toPlain.
  const dirsBefore = lowDirections.length
  await lowHandler.handleMessage(0)(
    `self-${lowId}`,
    {peerId: strangerId, offerId: 'bogus', answer: 'cipher'},
    () => {}
  )
  await lowHandler.handleMessage(0)(
    `self-${lowId}`,
    {peerId: highId, offerId: 'wrong-oid', answer: 'cipher'},
    () => {}
  )
  assert.equal(lowDirections.length, dirsBefore)
  assert.equal(lowToPlainCalls, 0)

  // Now simulate bridge 1 gossiping a route to highId before highId's answer arrives at lowId.
  routeAppearedMidFlight = true
  await lowHandler.handleMessage(0)(`self-${lowId}`, toLow[0]!, () => {})
  await flushMicrotasks()
  assert.equal(lowDirections.at(-1), 'answer')
  assert.equal(lowConnected, true)
  assert.equal(highConnected, true)

  // Advance well past answeringTtlMs (23,333ms): no spurious peer-connect-failed.
  t.mock.timers.tick(30_000)
  await flushMicrotasks()
  assert.deepEqual(errors, [])
})

void test('Bulk-transfer direct promotion is race-free in both peerId directions with async onReceive, and skipped on rejection', async () => {
  const bus = createMemorySignalBus({
    delivery: 'timeout',
    steadyAnnounceIntervalMs: 60_000
  })
  const appId = 'bulk-promo-app'
  const peers = await createSortedJoinRooms(10, () => bus.makeJoinRoom(), appId)
  const rooms = new Map<string, Room & ScalePluginApi>()
  const errors: string[] = []

  try {
    // Join in descending order so existing peers sit at >= maxDirectPeers (4) with indirect pairs.
    for (const p of [...peers].reverse()) {
      const room = p.joinRoom(
        {
          appId,
          rtcPolyfill: bus.rtcPolyfill,
          use: [scale({maxDirectPeers: 4})]
        },
        'bulk-promo-room'
      ) as Room & ScalePluginApi
      room.onError(e => errors.push(`${p.peerId}:${e.code}:${e.message}`))
      rooms.set(p.peerId, room)
      if (rooms.size > 1) {
        await waitFor(() => Object.keys(room.getPeers()).length >= 1, 2_500)
        await wait(40)
      }
    }
    await waitFor(
      () =>
        [...rooms.values()].every(r => Object.keys(r.getPeers()).length === 9),
      4_000
    )
    await wait(60)

    const findIndirectPair = (): [lowId: string, highId: string] => {
      for (const {peerId: lowId} of peers) {
        const lowRoom = rooms.get(lowId)!
        const lowDirect = new Set(lowRoom.getTopology().directPeerIds)
        for (const {peerId: highId} of peers) {
          if (highId <= lowId || lowDirect.has(highId)) {
            continue
          }
          const highRoom = rooms.get(highId)!
          if (
            lowDirect.size >= 4 &&
            highRoom.getTopology().directPeerIds.length >= 4
          ) {
            return [lowId, highId]
          }
        }
      }
      throw new Error(
        'expected an indirect pair where both peers have degree >= 4'
      )
    }

    const payload = new Uint8Array(64 * 1024)
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 17 + 3) & 0xff
    }

    // 1. Rejected bulk offer does NOT open a direct connection.
    const [rejLow, rejHigh] = findIndirectPair()
    const rejSender = rooms.get(rejLow)!.makeAction<Uint8Array>('bulk-rej')
    const rejReceiver = rooms.get(rejHigh)!.makeAction<Uint8Array>('bulk-rej')
    rejReceiver.onReceive(() => false)
    rejReceiver.onMessage(() => {})
    await assert.rejects(() => rejSender.send(payload, {target: rejHigh}))
    await wait(80)
    assert.equal(
      rooms.get(rejLow)!.getTopology().directPeerIds.includes(rejHigh),
      false,
      'rejected bulk transfer must not promote to a direct link'
    )

    // 2. Accepted bulk offer with async onReceive promotes in BOTH directions (low -> high and high -> low).
    for (const dir of ['low-to-high', 'high-to-low'] as const) {
      const [lowId, highId] = findIndirectPair()
      const [senderId, receiverId] =
        dir === 'low-to-high' ? [lowId, highId] : [highId, lowId]
      const senderRoom = rooms.get(senderId)!
      const receiverRoom = rooms.get(receiverId)!
      const actionName = `bulk-${dir}`
      const sendAct = senderRoom.makeAction<Uint8Array>(actionName)
      const recvAct = receiverRoom.makeAction<Uint8Array>(actionName)

      let approve!: (ok: boolean) => void
      let sawOffer = false
      let received: Uint8Array | null = null
      recvAct.onReceive(
        () =>
          new Promise<boolean>(resolve => {
            sawOffer = true
            approve = resolve
          })
      )
      recvAct.onMessage(data => {
        received = new Uint8Array(data)
      })

      const sendP = sendAct.send(payload, {target: receiverId})
      await waitFor(() => sawOffer, 3_000)
      await wait(60)
      assert.equal(
        senderRoom.getTopology().directPeerIds.includes(receiverId),
        false,
        `${dir}: must not open direct link before receiver approves onReceive`
      )

      const approvedAt = performance.now()
      approve(true)
      await sendP
      await waitFor(
        () =>
          received !== null &&
          senderRoom.getTopology().directPeerIds.includes(receiverId),
        1_500
      )
      assert.ok(
        performance.now() - approvedAt < 1_500,
        `${dir}: expected immediate promotion without waiting for the 2s offer retry`
      )
      assert.deepEqual(received, payload)
    }

    assert.deepEqual(errors, [])
  } finally {
    await Promise.all([...rooms.values()].map(r => r.leave()))
    bus.clearRtcRealm()
  }
})

void test('RoomSaltState: passworded room holds ring dials until derived salt is ready and resets cleanly on setRoomId', async () => {
  const ids = allocTestPeerIds(20).sort()
  const selfId = ids[0]!
  const others = ids.slice(1)
  const appId = 'salt-state-app'
  const roomId1 = 'salt-room-1'
  const roomId2 = 'salt-room-2'
  const password = 'correct-horse-battery-staple'

  const derived1 = await signRoomAuth(password, appId, roomId1, '@topology', 0)
  const derived2 = await signRoomAuth(password, appId, roomId2, '@topology', 0)
  const saltedTargets1 = computeTargetNeighbors(
    selfId,
    ids,
    4,
    toJson([appId, roomId1, derived1])
  )
  const saltedTargets2 = computeTargetNeighbors(
    selfId,
    ids,
    4,
    toJson([appId, roomId2, derived2])
  )

  const mgr = makeManager(selfId, appId, roomId1, {password})
  const dials: string[][] = []
  mgr.setOnTargetsChanged(ts => dials.push([...ts]))

  try {
    // Discover immediately while signRoomAuth is still pending (deriving).
    for (const id of others) {
      mgr.notePeerDiscovered(id)
    }
    await waitFor(() => dials.length > 0, 3_000)
    // First and only batch must match the salted ring, never the unsalted ring.
    assert.deepEqual(new Set(dials[0]), saltedTargets1)

    // Switch roomId: old salt and ring dials are cleared; new batch uses roomId2's salted ring.
    dials.length = 0
    mgr.setRoomId(roomId2)
    await waitFor(() => dials.length > 0, 3_000)
    assert.deepEqual(new Set(dials[0]), saltedTargets2)
  } finally {
    mgr.destroy()
  }
})

void test('RecomputeState & OverlayPeerState: same-pass eviction immediately re-admits capacity-rejected peer, and closed transports are never resurrected', async () => {
  const [selfId, relayId, peerY, peerX, peerZ] = allocTestPeerIds(5).sort()
  const appId = 'recompute-app'
  const roomId = 'recompute-room'

  const admitted = new Set<string>()
  const leaves: Array<{id: string; reason?: Error}> = []
  let maxVirtual = 1
  let closeAndAcceptZ = false

  const mgr = makeManager(selfId!, appId, roomId, {
    onVirtualPeerJoin: (id, transport) => {
      if (id === peerZ && closeAndAcceptZ) {
        transport.close?.()
        return true
      }
      if (admitted.size >= maxVirtual) {
        // Mirror room.ts activateVirtualPeer: close transport before returning false.
        transport.close?.()
        return false
      }
      admitted.add(id)
      return true
    },
    onVirtualPeerLeave: (id, reason) => {
      admitted.delete(id)
      leaves.push({id, ...(reason ? {reason} : {})})
    }
  })

  try {
    mgr.addDirectPeer(relayId!, new LinkedPeer() as unknown as PeerHandle)
    const dRelay1 = await signTestDescriptor(
      relayId!,
      1,
      [selfId!, peerY!, peerX!],
      appId,
      roomId
    )
    const dY = await signTestDescriptor(peerY!, 1, [relayId!], appId, roomId)
    const dX = await signTestDescriptor(peerX!, 1, [relayId!], appId, roomId)

    // Admit peerY first, then peerX is capacity-rejected.
    deliverDescriptors(mgr, relayId!, [dRelay1, dY])
    await waitFor(() => admitted.has(peerY!), 2_000)
    deliverDescriptors(mgr, relayId!, [dX])
    await waitFor(() => mgr.getPeerSignPublicKey(peerX!) !== undefined, 2_000)
    await wait(20)
    assert.equal(admitted.has(peerX!), false)
    assert.equal(mgr.isVirtualPeer(peerX!), false)

    // Relay drops peerY in a single gossip update: peerY is evicted AND peerX must be
    // admitted immediately in the same recompute cycle (no stranded awaiting-descriptor).
    const dRelay2 = await signTestDescriptor(
      relayId!,
      2,
      [selfId!, peerX!],
      appId,
      roomId
    )
    deliverDescriptors(mgr, relayId!, [dRelay2])
    await waitFor(() => !admitted.has(peerY!) && admitted.has(peerX!), 2_000)
    assert.equal(mgr.isVirtualPeer(peerX!), true)

    // If onVirtualPeerJoin closes the transport and returns true, router must not resurrect it.
    maxVirtual = 5
    closeAndAcceptZ = true
    const dRelay3 = await signTestDescriptor(
      relayId!,
      3,
      [selfId!, peerX!, peerZ!],
      appId,
      roomId
    )
    const dZ = await signTestDescriptor(peerZ!, 1, [relayId!], appId, roomId)
    deliverDescriptors(mgr, relayId!, [dRelay3, dZ])
    await waitFor(() => mgr.getPeerSignPublicKey(peerZ!) !== undefined, 2_000)
    await wait(20)
    assert.equal(mgr.isVirtualPeer(peerZ!), false)

    // Banning an active virtual peer closes it, emits onVirtualPeerLeave(peerBannedErr),
    // and re-admits a waiting capacity-rejected peer.
    closeAndAcceptZ = false
    maxVirtual = 1
    // Trigger capacity-rejection of peerZ while peerX occupies the sole slot.
    const dZ2 = await signTestDescriptor(peerZ!, 2, [relayId!], appId, roomId)
    deliverDescriptors(mgr, relayId!, [dZ2])
    await wait(20)
    assert.equal(admitted.has(peerZ!), false)

    mgr.markPeerBanned(peerX!)
    assert.equal(mgr.isVirtualPeer(peerX!), false)
    assert.ok(
      leaves.some(l => l.id === peerX! && l.reason === peerBannedErr),
      'markPeerBanned must invoke onVirtualPeerLeave with peerBannedErr for virtual peers'
    )
    assert.equal(admitted.has(peerZ!), true)
    assert.equal(mgr.isVirtualPeer(peerZ!), true)
  } finally {
    mgr.destroy()
  }
})

void test('acceptMediaConnectRequest does not double-count direct required peers, capRoster is symmetric for retained tabs, and quarantine excludes targets until expiry', async () => {
  // 1. acceptMediaConnectRequest: maxDirectPeers = 4 -> cap is 12 (maxDirectPeers * 3).
  const ids = allocTestPeerIds(15).sort()
  const selfId = ids[0]!
  const directSix = ids.slice(1, 7)
  const remoteSeven = ids.slice(7, 14)
  const appId = 'media-cap-app'
  const roomId = 'media-cap-room'
  const mgr = makeManager(selfId, appId, roomId)

  try {
    for (const id of directSix) {
      mgr.addDirectPeer(id, new LinkedPeer() as unknown as PeerHandle)
      mgr.setPeerMediaPinned(id, true)
    }
    const remoteDescs = await Promise.all(
      remoteSeven.map(id =>
        signTestDescriptor(id, 1, [directSix[0]!], appId, roomId)
      )
    )
    deliverDescriptors(mgr, directSix[0]!, remoteDescs)
    await waitFor(
      () => remoteSeven.every(id => mgr.getPeerSignPublicKey(id) !== undefined),
      2_000
    )

    // 6 direct (all pinned) + 6 pending remote = 12 accepted; 7th remote (13th total) rejected.
    for (let i = 0; i < 6; i++) {
      assert.equal(
        mgr.acceptMediaConnectRequest(remoteSeven[i]!),
        true,
        `expected remote peer #${i + 1} to be accepted without double-counting pinned direct peers`
      )
    }
    assert.equal(mgr.acceptMediaConnectRequest(remoteSeven[6]!), false)
  } finally {
    mgr.destroy()
  }

  // 2. Symmetric capRoster: Alice has 3 tabs (a1 < a2 < a3) + 6 other distinct users (u1..u6).
  const cIds = allocTestPeerIds(9).sort()
  const aliceIds = cIds.slice(0, 3)
  const otherIds = cIds.slice(3)
  const aliceUser = await createUserIdentity()
  const otherUsers = await Promise.all(otherIds.map(() => createUserIdentity()))
  const userByPeer = new Map<string, UserIdentity>()
  for (const id of aliceIds) {
    userByPeer.set(id, aliceUser)
  }
  otherIds.forEach((id, i) => userByPeer.set(id, otherUsers[i]!))

  const cApp = 'cap-sym-app'
  const cRoom = 'cap-sym-room'
  const retainedIds = [aliceIds[0]!, ...otherIds]
  const cManagers = new Map<string, OverlayManager>()
  for (const id of cIds) {
    cManagers.set(
      id,
      makeManager(id, cApp, cRoom, {
        getLocalUserIdentity: () => userByPeer.get(id)!
      })
    )
  }
  try {
    // Wire a full mesh of pipes so every manager receives every signed descriptor.
    for (let i = 0; i < cIds.length; i++) {
      for (let j = i + 1; j < cIds.length; j++) {
        const a = cIds[i]!
        const b = cIds[j]!
        cManagers
          .get(a)!
          .addDirectPeer(b, makeOverlayPipe(a, cManagers.get(b)!))
        cManagers
          .get(b)!
          .addDirectPeer(a, makeOverlayPipe(b, cManagers.get(a)!))
      }
    }
    await waitFor(
      () =>
        cIds.every(id =>
          cIds.every(
            other =>
              other === id ||
              cManagers.get(id)!.getPeerUserId(other) !== undefined
          )
        ),
      3_000
    )
    await wait(20)

    const a1Targets = cManagers.get(aliceIds[0]!)!.getTargetNeighbors()
    assert.equal(a1Targets.has(aliceIds[1]!), false)
    assert.equal(a1Targets.has(aliceIds[2]!), false)

    for (const a of retainedIds) {
      const ta = cManagers.get(a)!.getTargetNeighbors()
      for (const b of retainedIds) {
        if (a === b) {
          continue
        }
        const tb = cManagers.get(b)!.getTargetNeighbors()
        assert.equal(
          ta.has(b),
          tb.has(a),
          `expected symmetric target selection between ${a} and ${b}`
        )
      }
    }
  } finally {
    cManagers.forEach(m => m.destroy())
  }

  // 3. Quarantine excludes a peer from getTargetNeighbors and clears directRequirements until expiry.
  const [qSelf, qRelay, qBad] = allocTestPeerIds(3).sort()
  const qApp = 'quar-app'
  const qRoom = 'quar-room'
  const qMgr = makeManager(qSelf!, qApp, qRoom, {quarantineTtlMs: 80})
  try {
    qMgr.addDirectPeer(qRelay!, new LinkedPeer() as unknown as PeerHandle)
    const dRelay = await signTestDescriptor(
      qRelay!,
      1,
      [qSelf!, qBad!],
      qApp,
      qRoom
    )
    const dBad = await signTestDescriptor(qBad!, 1, [qRelay!], qApp, qRoom)
    deliverDescriptors(qMgr, qRelay!, [dRelay, dBad])
    await waitFor(() => qMgr.isVirtualPeer(qBad!), 2_000)
    qMgr.requireDirectPeer(qBad!, {dial: false})
    assert.equal(qMgr.getTargetNeighbors().has(qBad!), true)

    qMgr.removeDirectPeer(qBad!, undefined, mkViolationErr('bad frame'))
    assert.equal(qMgr.getTargetNeighbors().has(qBad!), false)
    assert.equal(qMgr.shouldConnectPeer(qBad!, 'outbound'), false)
    assert.equal(qMgr.shouldConnectPeer(qBad!, 'inbound'), false)
    assert.equal(qMgr.shouldConnectPeer(qBad!, 'answer'), false)

    await wait(110)
    assert.equal(qMgr.getTargetNeighbors().has(qBad!), true)
    assert.equal(qMgr.shouldConnectPeer(qBad!, 'inbound'), true)
  } finally {
    qMgr.destroy()
  }
})
