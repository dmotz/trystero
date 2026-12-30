import {signRoomAuth} from '../crypto'
import type {ConnectionDirection, PeerHandle, Timeout} from '../internal-types'
import type {PeerDataTransport} from '../peer-transport'
import {isValidSignalPeerId} from '../signal-handler'
import {createTokenBucketLimiter} from '../signed-record'
import type {TopologyRoute} from '../types'
import {
  cmpStr,
  createBoundedCache,
  entries,
  fromEntries,
  keys,
  peerDisconnectedErr,
  resetTimer,
  toJson,
  unreachable,
  unrefTimer
} from '../utils'
import {isPeerUsable} from './crypto-frame'
import type {DescriptorStore} from './descriptors'
import {
  computeShortestPathRoutes,
  computeTargetNeighbors,
  deriveMaxHops,
  hashRingKey,
  isExcludedPeer
} from './topology'

const maxDiscoveredCandidates = 512
const maxLocalRequiredPeers = 2_048
const maxIsolatedFallbackMultiplier = 4
// Safety net if a newcomer's initial ring targets in discoveredCandidates are dead/unreachable:
// wait briefly before dialing non-target candidates so normal joins stay sparse instead of cliquing.
export const defaultIsolatedDialGraceMs = 1_500
// Wait briefly for the initial gossip batch from a direct neighbor to converge
// before dialing ring targets so newcomers don't dial intermediate partial rosters.
export const defaultBootstrapSettleMs = 1_000
// Window before an unanswered ring-target dial is marked stalled so the next
// untried ring target can be dialed without head-of-line blocking.
export const defaultRingDialWindowMs = 2_000
export const defaultRequiredPeerIdleTtlMs = 60_000
export const defaultQuarantineTtlMs = 30_000

export type DirectRequireMode = 'reserve' | 'lease' | 'dial'

type RouterLifecycle = 'active' | 'closed'

// 'idle' | 'grace' | 'open' are isolated (0 direct peers);
// 'settling' | 'partial' | 'converged' are connected (>= 1 direct peer).
type BootstrapState =
  | {readonly phase: 'idle'}
  | {readonly phase: 'grace'; readonly timer: Timeout}
  | {readonly phase: 'open'}
  | {readonly phase: 'settling'; readonly timer: Timeout}
  | {readonly phase: 'partial'}
  | {readonly phase: 'converged'}

type RoomSaltState =
  | {readonly phase: 'plain'}
  | {
      readonly phase: 'deriving'
      readonly token: symbol
      readonly roomId: string
    }
  | {readonly phase: 'ready'; readonly roomId: string; readonly salt: string}
  | {readonly phase: 'failed'; readonly roomId: string}

type DirectRequirement =
  | {readonly phase: 'reserved'; readonly expiresAt: number}
  | {readonly phase: 'leased'; readonly expiresAt: number}
  | {readonly phase: 'pinned'}

type OverlayPeerState =
  | {readonly phase: 'direct'}
  | {readonly phase: 'awaiting'; readonly grace: Timeout | null}
  | {readonly phase: 'rejected'; readonly grace: Timeout | null}
  | {
      readonly phase: 'active'
      readonly transport: PeerDataTransport
      readonly grace: Timeout | null
    }

type RingDialState =
  | {readonly phase: 'dialing'; readonly timer: Timeout}
  | {readonly phase: 'stalled'; readonly knownDeg: number}

type TargetsCache = {
  readonly version: number
  readonly targets: Set<string>
} | null

type RecomputeState = 'idle' | 'running' | 'dirty'

const startTimer = (ms: number, fn: () => void): Timeout => {
  const timer = setTimeout(fn, ms)
  unrefTimer(timer)
  return timer
}

const replaceTimer = (prev: Timeout | null, next: Timeout | null): void => {
  if (prev && prev !== next) {
    resetTimer(prev)
  }
}

const getPeerGrace = (
  state: OverlayPeerState | null | undefined
): Timeout | null => (state && state.phase !== 'direct' ? state.grace : null)

const getBootstrapTimer = (state: BootstrapState): Timeout | null =>
  state.phase === 'grace' || state.phase === 'settling' ? state.timer : null

export type OverlayRouterDeps = {
  appId: string
  password: string
  maxDirectPeers: number
  unreachableGraceMs: number
  requiredPeerIdleTtlMs?: number | undefined
  quarantineTtlMs?: number | undefined
  bootstrapSettleMs?: number | undefined
  descriptors: DescriptorStore
  isDestroyed: () => boolean
  getSelfId: () => string
  getLocalUserId?: (() => string | undefined) | undefined
  getRoomId: () => string
  getDirectPeer: (peerId: string) => PeerHandle | undefined
  isDirectPeer: (peerId: string) => boolean
  getDirectPeerIds: () => IterableIterator<string>
  getDirectPeerCount: () => number
  isPeerBanned: (peerId: string) => boolean
  createVirtualTransport: (peerId: string) => PeerDataTransport
  onVirtualTransportDetached?:
    | ((peerId: string, transport: PeerDataTransport) => void)
    | undefined
  onVirtualPeerJoin: (peerId: string, transport: PeerDataTransport) => unknown
  onVirtualPeerLeave: (peerId: string, reason?: Error) => void
  onVirtualPeerReady?: ((peerId: string) => void) | undefined
}

export type OverlayRouter = {
  bumpTopologyVersion: () => void
  currentMaxHops: () => number
  isAllowedTargetPeer: (peerId: string) => boolean
  getDiscoveredCandidateCount: () => number
  computeEffectiveTargets: () => Set<string>
  getTargetNeighbors: () => Set<string>
  setOnTargetsChanged: (cb: (targetPeerIds: string[]) => void) => void
  syncTargets: () => void
  requireDirectPeer: (peerId: string, mode?: DirectRequireMode) => void
  setPeerMediaPinned: (peerId: string, pinned: boolean) => void
  acceptMediaConnectRequest: (fromPeerId: string) => boolean
  notePeerDiscovered: (peerId: string) => boolean
  shouldConnectPeer: (peerId: string, direction: ConnectionDirection) => boolean
  resolveHealthyNextHopId: (
    destPeerId: string,
    excludePeerIds?: string | ReadonlySet<string>
  ) => string | undefined
  getRoute: (peerId: string) => TopologyRoute | undefined
  getRoutesCopy: () => Record<string, TopologyRoute>
  getReachablePeerIds: () => string[]
  virtualTransports: ReadonlyMap<string, PeerDataTransport>
  detachVirtualTransport: (
    peerId: string,
    transport?: PeerDataTransport
  ) => void
  onDirectPeerAdded: (peerId: string) => void
  onDirectPeerRemoved: (peerId: string) => void
  ensureOriginVirtualPeer: (origin: string, fromPeerId: string) => boolean
  recomputeTopologyAndRoutes: () => void
  removeVirtualPeer: (peerId: string, reason: Error, purge?: boolean) => void
  quarantinePeer: (peerId: string) => void
  clearQuarantined: (peerId: string) => void
  isPeerQuarantined: (peerId: string) => boolean
  resetForRoomIdChange: () => void
  destroy: () => void
}

export const createOverlayRouter = ({
  appId,
  password,
  maxDirectPeers,
  unreachableGraceMs,
  requiredPeerIdleTtlMs = defaultRequiredPeerIdleTtlMs,
  quarantineTtlMs = defaultQuarantineTtlMs,
  bootstrapSettleMs = defaultBootstrapSettleMs,
  descriptors,
  isDestroyed,
  getSelfId,
  getLocalUserId,
  getRoomId,
  getDirectPeer,
  isDirectPeer,
  getDirectPeerIds,
  getDirectPeerCount,
  isPeerBanned,
  createVirtualTransport,
  onVirtualTransportDetached,
  onVirtualPeerJoin,
  onVirtualPeerLeave,
  onVirtualPeerReady
}: OverlayRouterDeps): OverlayRouter => {
  const {getDescriptor, getKnownRoster, hasConvergedComponent} = descriptors
  const maxBridgePeerDegree = maxDirectPeers * 2
  const peers = new Map<string, OverlayPeerState>()
  const virtualTransportsView = new Map<string, PeerDataTransport>()
  const everConfirmedNeighbors = new Map<string, Set<string>>()
  const discoveredCandidates = createBoundedCache<string, true>(
    maxDiscoveredCandidates
  )
  const quarantinedPeers = createBoundedCache<string, number>(
    maxDiscoveredCandidates
  )
  const directRequirements = new Map<string, DirectRequirement>()
  const ringDials = new Map<string, RingDialState>()
  const connectLimiter = createTokenBucketLimiter(0.5, 2, 512)

  let lifecycle: RouterLifecycle = 'active'
  let bootstrap: BootstrapState = {phase: 'idle'}
  let saltState: RoomSaltState = {phase: 'plain'}
  let targetsCache: TargetsCache = null
  let recomputeState: RecomputeState = 'idle'
  let notifyToken: symbol | null = null
  let targetsChangedCallback: ((targetPeerIds: string[]) => void) | null = null
  let routes: Record<string, TopologyRoute> = {}
  let topologyVersion = 0

  const isClosed = (): boolean => lifecycle === 'closed' || isDestroyed()

  const transitionPeer = (
    peerId: string,
    next: OverlayPeerState | null
  ): void => {
    replaceTimer(getPeerGrace(peers.get(peerId)), getPeerGrace(next))
    if (next?.phase === 'active') {
      virtualTransportsView.set(peerId, next.transport)
    } else {
      virtualTransportsView.delete(peerId)
    }
    if (next) {
      peers.set(peerId, next)
    } else {
      peers.delete(peerId)
    }
  }

  const clearPeerGrace = (
    peerId: string,
    state: Exclude<OverlayPeerState, {phase: 'direct'}>
  ): void => {
    if (state.grace !== null) {
      transitionPeer(peerId, {...state, grace: null})
    }
  }

  const transitionBootstrap = (next: BootstrapState): void => {
    const prev = bootstrap
    replaceTimer(getBootstrapTimer(prev), getBootstrapTimer(next))
    bootstrap = next
    if ((prev.phase === 'converged') !== (next.phase === 'converged')) {
      topologyVersion++
    }
  }

  const transitionRingDial = (
    peerId: string,
    next: RingDialState | null
  ): void => {
    const prev = ringDials.get(peerId)
    replaceTimer(
      prev?.phase === 'dialing' ? prev.timer : null,
      next?.phase === 'dialing' ? next.timer : null
    )
    if (next) {
      ringDials.set(peerId, next)
    } else {
      ringDials.delete(peerId)
    }
  }

  const clearRingDials = (stalledOnly = false): void => {
    for (const [id, entry] of ringDials) {
      if (!stalledOnly || entry.phase === 'stalled') {
        transitionRingDial(id, null)
      }
    }
  }

  const armBootstrap = (
    phase: 'grace' | 'settling',
    ms: number,
    resolveNext: () => 'open' | 'partial' | 'converged'
  ): void => {
    const finish = (): void => transitionBootstrap({phase: resolveNext()})
    if (ms <= 0) {
      finish()
      return
    }
    const timer = startTimer(ms, () => {
      if (
        !isClosed() &&
        bootstrap.phase === phase &&
        bootstrap.timer === timer
      ) {
        finish()
        scheduleTargetsNotification()
      }
    })
    transitionBootstrap({phase, timer})
  }

  const syncBootstrap = (): void => {
    if (isClosed()) {
      return
    }
    const {phase} = bootstrap
    if (!getDirectPeerCount()) {
      if (!discoveredCandidates.size) {
        if (phase !== 'idle') {
          transitionBootstrap({phase: 'idle'})
        }
      } else if (phase !== 'grace' && phase !== 'open') {
        armBootstrap('grace', defaultIsolatedDialGraceMs, () => 'open')
      }
      return
    }
    if (phase === 'converged') {
      return
    }
    if (hasConvergedComponent()) {
      transitionBootstrap({phase: 'converged'})
    } else if (phase !== 'settling' && phase !== 'partial') {
      armBootstrap('settling', bootstrapSettleMs, () =>
        hasConvergedComponent() ? 'converged' : 'partial'
      )
    }
  }

  const getRoomSalt = (): string => {
    const roomId = getRoomId()
    if (saltState.phase === 'ready' && saltState.roomId === roomId) {
      return toJson([appId, roomId, saltState.salt])
    }
    return appId || roomId ? toJson([appId, roomId]) : ''
  }

  const refreshPasswordSalt = (): void => {
    if (!password || isClosed()) {
      saltState = {phase: 'plain'}
      return
    }
    const token = Symbol()
    const roomId = getRoomId()
    saltState = {phase: 'deriving', token, roomId}
    const settle = (salt?: string): void => {
      if (
        isClosed() ||
        saltState.phase !== 'deriving' ||
        saltState.token !== token ||
        getRoomId() !== roomId
      ) {
        return
      }
      if (salt) {
        saltState = {phase: 'ready', roomId, salt}
        recomputeTopologyAndRoutes()
      } else {
        saltState = {phase: 'failed', roomId}
        scheduleTargetsNotification()
      }
    }
    void signRoomAuth(password, appId, roomId, '@topology', 0).then(
      settle,
      () => settle()
    )
  }

  const isPeerQuarantined = (peerId: string, now = Date.now()): boolean => {
    const expiresAt = quarantinedPeers.get(peerId)
    if (expiresAt === undefined) {
      return false
    }
    if (now > expiresAt) {
      quarantinedPeers.delete(peerId)
      topologyVersion++
      return false
    }
    return true
  }

  const isValidRemotePeer = (peerId: string): boolean =>
    !isClosed() && isValidSignalPeerId(peerId) && peerId !== getSelfId()

  const isBlocked = (peerId: string): boolean =>
    isPeerBanned(peerId) || isPeerQuarantined(peerId)

  const isAllowedTargetPeer = (peerId: string): boolean =>
    isValidRemotePeer(peerId) && !isBlocked(peerId)

  const clearPeerPolicy = (peerId: string): void => {
    directRequirements.delete(peerId)
    discoveredCandidates.delete(peerId)
    transitionRingDial(peerId, null)
    topologyVersion++
    if (!discoveredCandidates.size) {
      syncBootstrap()
    }
  }

  const quarantinePeer = (peerId: string): void => {
    if (quarantineTtlMs <= 0 || !isValidRemotePeer(peerId)) {
      return
    }
    quarantinedPeers.set(peerId, Date.now() + quarantineTtlMs)
    clearPeerPolicy(peerId)
  }

  const clearQuarantined = (peerId: string): void => {
    if (quarantinedPeers.delete(peerId)) {
      topologyVersion++
    }
  }

  const getLiveRequirement = (
    peerId: string,
    now: number
  ): DirectRequirement | undefined => {
    const req = directRequirements.get(peerId)
    if (req && req.phase !== 'pinned' && now > req.expiresAt) {
      directRequirements.delete(peerId)
      if (req.phase === 'leased') {
        topologyVersion++
      }
      return undefined
    }
    return req
  }

  const pruneExpiredRequiredPeers = (now: number): void => {
    for (const id of directRequirements.keys()) {
      getLiveRequirement(id, now)
    }
  }

  const setRequirement = (peerId: string, req: DirectRequirement): void => {
    directRequirements.delete(peerId)
    directRequirements.set(peerId, req)
  }

  const isRequiredForDirection = (
    peerId: string,
    direction: ConnectionDirection
  ): boolean => {
    const req = getLiveRequirement(peerId, Date.now())
    return Boolean(
      req && (req.phase !== 'reserved' || direction !== 'outbound')
    )
  }

  const getActiveRequiredPeers = (now = Date.now()): Set<string> => {
    const out = new Set<string>()
    for (const id of directRequirements.keys()) {
      const req = getLiveRequirement(id, now)
      if (req && req.phase !== 'reserved' && isAllowedTargetPeer(id)) {
        out.add(id)
      }
    }
    return out
  }

  const getMissingRequired = (required: Set<string>): string[] =>
    [...required].filter(id => !isDirectPeer(id))

  const capRoster = (base: Set<string>): Set<string> => {
    if (base.size <= maxDirectPeers + 1) {
      return base
    }
    const selfId = getSelfId()
    const maxSlots = Math.max(1, Math.floor(maxDirectPeers / 3))
    const byUser = new Map<string, string[]>()
    for (const id of base) {
      const uid =
        (id === selfId ? getLocalUserId?.() : undefined) ??
        getDescriptor(id)?.userId
      if (uid) {
        const list = byUser.get(uid) ?? []
        list.push(id)
        byUser.set(uid, list)
      }
    }
    if (!byUser.size) {
      return base
    }
    const filtered = new Set(base)
    for (const userPeers of byUser.values()) {
      // Include self in the grouping and use a peer-independent threshold so
      // every retained peer computes the exact same symmetric capped roster.
      if (
        userPeers.length > maxSlots &&
        base.size - userPeers.length > maxDirectPeers
      ) {
        for (const id of userPeers.sort().slice(maxSlots)) {
          if (id !== selfId) {
            filtered.delete(id)
          }
        }
      }
    }
    return filtered
  }

  const computeEffectiveTargets = (): Set<string> => {
    const now = Date.now()
    pruneExpiredRequiredPeers(now)
    if (quarantinedPeers.size) {
      for (const id of quarantinedPeers.keys()) {
        isPeerQuarantined(id, now)
      }
    }
    syncBootstrap()
    const selfId = getSelfId()
    if (!selfId) {
      return getActiveRequiredPeers(now)
    }
    if (targetsCache?.version === topologyVersion) {
      return targetsCache.targets
    }
    const knownRoster = getKnownRoster()
    const includeDiscovered = bootstrap.phase !== 'converged'
    const rawRoster =
      includeDiscovered || quarantinedPeers.size
        ? new Set(
            [
              ...knownRoster,
              ...(includeDiscovered ? discoveredCandidates.keys() : [])
            ].filter(
              id =>
                id === selfId ||
                (!isPeerBanned(id) && !quarantinedPeers.has(id))
            )
          )
        : knownRoster
    const targets = computeTargetNeighbors(
      selfId,
      capRoster(rawRoster),
      maxDirectPeers,
      getRoomSalt()
    )
    for (const reqId of getActiveRequiredPeers(now)) {
      targets.add(reqId)
    }
    targetsCache = {version: topologyVersion, targets}
    return targets
  }

  const getKnownDegree = (peerId: string): number =>
    getDescriptor(peerId)?.neighbors.length ?? 0

  // Prefer ring targets likely to accept immediately, preserving ring order
  // within each tier and still retaining lower tiers in case descriptors are stale.
  const getDialPriorityTier = (peerId: string, selfId: string): 0 | 1 | 2 => {
    const deg = getKnownDegree(peerId)
    return deg >= maxBridgePeerDegree
      ? 2
      : selfId && peerId < selfId && routes[peerId] && deg >= maxDirectPeers
        ? 1
        : 0
  }

  const selectDialTargets = (): string[] => {
    syncBootstrap()
    const required = getActiveRequiredPeers()
    const out = getMissingRequired(required)

    const directCount = getDirectPeerCount()
    if (
      directCount >= maxDirectPeers ||
      saltState.phase === 'deriving' ||
      bootstrap.phase === 'settling'
    ) {
      return out
    }

    const candidates = new Set<string>()
    const addCandidate = (id: string): boolean => {
      if (
        candidates.has(id) ||
        isDirectPeer(id) ||
        required.has(id) ||
        !isAllowedTargetPeer(id)
      ) {
        return false
      }
      candidates.add(id)
      return true
    }
    for (const id of computeEffectiveTargets()) {
      addCandidate(id)
    }
    if (bootstrap.phase === 'open') {
      let added = 0
      for (const id of discoveredCandidates.keys()) {
        if (
          addCandidate(id) &&
          ++added >= maxDirectPeers * maxIsolatedFallbackMultiplier
        ) {
          break
        }
      }
    }

    let inFlight = 0
    for (const [id, entry] of ringDials) {
      if (isDirectPeer(id) || !isAllowedTargetPeer(id)) {
        transitionRingDial(id, null)
      } else if (entry.phase === 'dialing') {
        inFlight++
      } else if (!candidates.has(id) || getKnownDegree(id) < entry.knownDeg) {
        transitionRingDial(id, null)
      }
    }

    const slots = maxDirectPeers - directCount - inFlight
    if (slots <= 0) {
      return out
    }

    const selfId = getSelfId()
    const untried = [...candidates]
      .filter(id => !ringDials.has(id))
      .sort(
        (a, b) =>
          getDialPriorityTier(a, selfId) - getDialPriorityTier(b, selfId)
      )

    for (const id of untried.slice(0, slots)) {
      const timer = startTimer(defaultRingDialWindowMs, () => {
        const cur = ringDials.get(id)
        if (!isClosed() && cur?.phase === 'dialing' && cur.timer === timer) {
          transitionRingDial(id, {
            phase: 'stalled',
            knownDeg: getKnownDegree(id)
          })
          scheduleTargetsNotification()
        }
      })
      transitionRingDial(id, {phase: 'dialing', timer})
      out.push(id)
    }
    return out
  }

  function scheduleTargetsNotification(): void {
    if (notifyToken || isClosed() || !targetsChangedCallback) {
      return
    }
    const token = (notifyToken = Symbol())
    queueMicrotask(() => {
      if (notifyToken !== token) {
        return
      }
      notifyToken = null
      if (!isClosed() && targetsChangedCallback) {
        const missing = selectDialTargets()
        if (missing.length) {
          targetsChangedCallback(missing)
        }
      }
    })
  }

  const recordDiscovered = (peerId: string): boolean => {
    if (getKnownRoster().has(peerId) || discoveredCandidates.has(peerId)) {
      return false
    }
    discoveredCandidates.set(peerId, true)
    if (bootstrap.phase !== 'converged') {
      topologyVersion++
    }
    syncBootstrap()
    return true
  }

  const evictRequirementSlotIfFull = (): void => {
    if (directRequirements.size < maxLocalRequiredPeers) {
      return
    }
    let oldestLeased: string | undefined
    for (const [candidate, req] of directRequirements) {
      if (req.phase === 'reserved') {
        directRequirements.delete(candidate)
        return
      }
      if (req.phase === 'leased') {
        oldestLeased ??= candidate
      }
    }
    if (oldestLeased !== undefined) {
      directRequirements.delete(oldestLeased)
      topologyVersion++
    }
  }

  // 'reserve' admits inbound/answer while awaiting remote approval (e.g.
  // pending bulk offer or mctrl ack) without triggering premature outbound
  // dials on warmup announcements or unrelated topology notifications.
  const requireDirectPeer = (
    peerId: string,
    mode: DirectRequireMode = 'dial'
  ): void => {
    if (!isAllowedTargetPeer(peerId)) {
      return
    }
    const now = Date.now()
    pruneExpiredRequiredPeers(now)
    const existing = directRequirements.get(peerId)
    const isReserve = mode === 'reserve'
    if (
      existing?.phase !== 'pinned' &&
      !(isReserve && existing?.phase === 'leased')
    ) {
      if (!existing) {
        evictRequirementSlotIfFull()
      }
      setRequirement(peerId, {
        phase: isReserve ? 'reserved' : 'leased',
        expiresAt: now + requiredPeerIdleTtlMs
      })
      if (!isReserve && existing?.phase !== 'leased') {
        topologyVersion++
      }
    }
    if (mode === 'dial' && !isDirectPeer(peerId)) {
      targetsChangedCallback?.([peerId])
    }
  }

  const setPeerMediaPinned = (peerId: string, pinned: boolean): void => {
    if (!isValidRemotePeer(peerId)) {
      return
    }
    const now = Date.now()
    pruneExpiredRequiredPeers(now)
    const wasPinned = directRequirements.get(peerId)?.phase === 'pinned'
    if (pinned === wasPinned || (pinned && isBlocked(peerId))) {
      return
    }
    setRequirement(
      peerId,
      pinned
        ? {phase: 'pinned'}
        : {phase: 'leased', expiresAt: now + requiredPeerIdleTtlMs}
    )
    topologyVersion++
  }

  const acceptMediaConnectRequest = (fromPeerId: string): boolean => {
    if (!isAllowedTargetPeer(fromPeerId) || descriptors.hasLeft(fromPeerId)) {
      return false
    }
    if (isDirectPeer(fromPeerId)) {
      return true
    }
    if (
      !getKnownRoster().has(fromPeerId) &&
      !descriptors.hasDescriptor(fromPeerId)
    ) {
      return false
    }
    const activeRequired = getActiveRequiredPeers()
    if (
      !activeRequired.has(fromPeerId) &&
      getDirectPeerCount() + getMissingRequired(activeRequired).length >=
        maxDirectPeers * 3
    ) {
      return false
    }
    if (
      !connectLimiter.consume(getDescriptor(fromPeerId)?.userId ?? fromPeerId)
    ) {
      return false
    }
    requireDirectPeer(fromPeerId, 'dial')
    return true
  }

  const clearCapacityRejected = (): boolean => {
    let cleared = false
    for (const [id, rec] of peers) {
      if (rec.phase === 'rejected') {
        cleared = true
        transitionPeer(id, routes[id] ? {phase: 'awaiting', grace: null} : null)
      }
    }
    return cleared
  }

  const detachVirtualTransport = (
    peerId: string,
    transport?: PeerDataTransport
  ): void => {
    const curTransport = virtualTransportsView.get(peerId)
    if (!curTransport) {
      if (transport) {
        onVirtualTransportDetached?.(peerId, transport)
      }
      return
    }
    if (transport && curTransport !== transport) {
      return
    }
    transitionPeer(peerId, isDirectPeer(peerId) ? {phase: 'direct'} : null)
    onVirtualTransportDetached?.(peerId, curTransport)
  }

  const promoteToDirect = (peerId: string): void => {
    if (peers.get(peerId)?.phase === 'direct') {
      return
    }
    const prevTransport = virtualTransportsView.get(peerId)
    transitionPeer(peerId, {phase: 'direct'})
    if (prevTransport) {
      onVirtualTransportDetached?.(peerId, prevTransport)
    }
  }

  const purgePeerRoutingState = (peerId: string): void => {
    clearPeerPolicy(peerId)
    const prevTransport = virtualTransportsView.get(peerId)
    transitionPeer(peerId, null)
    everConfirmedNeighbors.delete(peerId)
    for (const set of everConfirmedNeighbors.values()) {
      set.delete(peerId)
    }
    prevTransport?.close?.()
  }

  const removeVirtualPeer = (
    peerId: string,
    reason: Error,
    purge = false
  ): void => {
    const transport = virtualTransportsView.get(peerId)
    transitionPeer(peerId, null)
    const hadRejected = transport ? clearCapacityRejected() : false
    transport?.close?.()
    if (purge) {
      descriptors.purgePeer(peerId)
      purgePeerRoutingState(peerId)
    }
    if (transport) {
      onVirtualPeerLeave(peerId, reason)
      if (hadRejected && !isClosed()) {
        recomputeTopologyAndRoutes()
      }
    }
  }

  const onDirectPeerAdded = (peerId: string): void => {
    transitionRingDial(peerId, null)
    promoteToDirect(peerId)
    recomputeTopologyAndRoutes()
  }

  const onDirectPeerRemoved = (peerId: string): void => {
    descriptors.purgePeer(peerId)
    clearCapacityRejected()
    clearRingDials(true)
    purgePeerRoutingState(peerId)
    recomputeTopologyAndRoutes()
  }

  const currentMaxHops = (): number =>
    deriveMaxHops(
      Math.max(
        getKnownRoster().size,
        descriptors.getDescriptorCount(),
        getDirectPeerCount() + 1
      ),
      maxDirectPeers
    )

  const resolveHealthyNextHopId = (
    destPeerId: string,
    excludePeerIds?: string | ReadonlySet<string>
  ): string | undefined => {
    const isUsable = (id: string): boolean =>
      !isExcludedPeer(id, excludePeerIds) && isPeerUsable(getDirectPeer(id))
    if (isUsable(destPeerId)) {
      return destPeerId
    }
    const nextHop = routes[destPeerId]?.nextHop
    if (nextHop && isUsable(nextHop)) {
      return nextHop
    }
    const usableDirects = [...getDirectPeerIds()].filter(isUsable)
    if (!usableDirects.length) {
      return undefined
    }
    const selfId = getSelfId()
    const adjacency = descriptors.getAdjacency()
    const maxHops = currentMaxHops()
    const find = (allowRelaxed?: boolean): string | undefined =>
      computeShortestPathRoutes(
        selfId,
        adjacency,
        usableDirects,
        maxHops,
        excludePeerIds,
        allowRelaxed
      )[destPeerId]?.nextHop
    return find() ?? (excludePeerIds !== undefined ? find(true) : undefined)
  }

  const admitVirtualPeer = (peerId: string): boolean => {
    const vTransport = createVirtualTransport(peerId)
    transitionPeer(peerId, {
      phase: 'active',
      transport: vTransport,
      grace: null
    })
    const accepted = onVirtualPeerJoin(peerId, vTransport)
    const cur = peers.get(peerId)
    const stillSame = cur?.phase === 'active' && cur.transport === vTransport
    if (accepted === false) {
      // onVirtualPeerJoin may close vTransport (detaching it to undefined) before returning false.
      if (
        !isClosed() &&
        !isDirectPeer(peerId) &&
        !isBlocked(peerId) &&
        (stillSame || !cur)
      ) {
        transitionPeer(peerId, {phase: 'rejected', grace: null})
      } else if (stillSame) {
        transitionPeer(peerId, null)
      }
      if (stillSame) {
        vTransport.close?.()
      }
      return false
    }
    return stillSame || isDirectPeer(peerId)
  }

  const ensureOriginVirtualPeer = (
    origin: string,
    fromPeerId: string
  ): boolean => {
    if (!isAllowedTargetPeer(origin)) {
      return false
    }
    if (isDirectPeer(origin)) {
      return true
    }
    const cur = peers.get(origin)
    if (cur?.phase === 'rejected') {
      return false
    }
    routes[origin] ??= {nextHop: fromPeerId, hops: 2}
    if (cur?.phase === 'active') {
      clearPeerGrace(origin, cur)
      return true
    }
    descriptors.addKnownPeer(origin)
    topologyVersion++
    return admitVirtualPeer(origin)
  }

  const haveAllConfirmedNeighborsDropped = (
    peerId: string,
    selfId: string
  ): boolean => {
    const desc = getDescriptor(peerId)
    const confirmedSet = everConfirmedNeighbors.get(peerId)
    if (!desc?.neighbors.length || !confirmedSet?.size) {
      return false
    }
    let anyDropped = false
    const allDropped = desc.neighbors.every(n => {
      if (!confirmedSet.has(n)) {
        return false
      }
      if (n === selfId) {
        if (!isDirectPeer(peerId)) {
          anyDropped = true
          return true
        }
        return false
      }
      const nDesc = getDescriptor(n)
      if (nDesc && !nDesc.neighbors.includes(peerId)) {
        anyDropped = true
        return true
      }
      return !isDirectPeer(n) && !routes[n]
    })
    return allDropped && anyDropped
  }

  const notifyVirtualReady = (peerId: string): void => {
    if (getDescriptor(peerId)?.encPubKey) {
      onVirtualPeerReady?.(peerId)
    }
  }

  const runRecomputePass = (): void => {
    const selfId = getSelfId()
    topologyVersion++
    descriptors.setLocalAdjacency(getDirectPeerIds())
    syncBootstrap()
    const adjacency = descriptors.getAdjacency()

    for (const [u, uNeighbors] of adjacency) {
      for (const v of uNeighbors) {
        if (adjacency.get(v)?.has(u)) {
          const set = everConfirmedNeighbors.get(u) ?? new Set<string>()
          set.add(v)
          everConfirmedNeighbors.set(u, set)
        }
      }
    }

    routes = computeShortestPathRoutes(
      selfId,
      adjacency,
      getDirectPeerIds(),
      currentMaxHops()
    )

    for (const peerId of keys(routes)) {
      if (isClosed() || recomputeState === 'dirty') {
        return
      }
      if (peerId === selfId || isBlocked(peerId)) {
        continue
      }
      if (isDirectPeer(peerId)) {
        promoteToDirect(peerId)
        continue
      }
      const cur = peers.get(peerId)
      if (cur?.phase === 'rejected') {
        clearPeerGrace(peerId, cur)
      } else if (cur?.phase === 'active') {
        clearPeerGrace(peerId, cur)
        notifyVirtualReady(peerId)
      } else if (!descriptors.hasDescriptor(peerId)) {
        if (cur?.phase !== 'awaiting' || cur.grace !== null) {
          transitionPeer(peerId, {phase: 'awaiting', grace: null})
        }
      } else if (
        admitVirtualPeer(peerId) &&
        !isClosed() &&
        virtualTransportsView.has(peerId)
      ) {
        notifyVirtualReady(peerId)
      }
    }

    for (const peerId of Array.from(peers.keys())) {
      if (isClosed()) {
        return
      }
      if (peerId === selfId || isDirectPeer(peerId) || routes[peerId]) {
        continue
      }
      const cur = peers.get(peerId)
      if (!cur) {
        continue
      }
      if (haveAllConfirmedNeighborsDropped(peerId, selfId)) {
        const desc = getDescriptor(peerId)
        if (desc) {
          descriptors.markLeft(peerId, desc.seq)
        }
        removeVirtualPeer(peerId, peerDisconnectedErr, true)
      } else if (cur.phase === 'direct') {
        transitionPeer(peerId, null)
      } else if (cur.grace === null) {
        const timer = startTimer(unreachableGraceMs, () => {
          const latest = peers.get(peerId)
          if (
            isClosed() ||
            !latest ||
            latest.phase === 'direct' ||
            latest.grace !== timer
          ) {
            return
          }
          transitionPeer(peerId, {...latest, grace: null})
          if (!isDirectPeer(peerId) && !routes[peerId]) {
            removeVirtualPeer(peerId, peerDisconnectedErr)
          }
        })
        transitionPeer(peerId, {...cur, grace: timer})
      }
    }
  }

  function recomputeTopologyAndRoutes(): void {
    if (isClosed()) {
      return
    }
    if (recomputeState !== 'idle') {
      recomputeState = 'dirty'
      return
    }
    try {
      do {
        recomputeState = 'running'
        runRecomputePass()
      } while ((recomputeState as RecomputeState) === 'dirty' && !isClosed())
    } finally {
      recomputeState = 'idle'
    }
    scheduleTargetsNotification()
  }

  const getComponentPeerIds = (): Set<string> =>
    new Set([...getDirectPeerIds(), ...keys(routes)])

  // Select up to 2 rendezvous bridges per unreachable peer on each side of the tie-breaker:
  // - 'bridge-lo' (selfId < peerId): sends SDP offers to higher-ID newcomers/components.
  // - 'bridge-hi' (selfId > peerId): replies with a direct counter-ping when a lower-ID newcomer
  //   announces (critical under 60 s steady announce intervals where existing peers stay silent).
  const isDesignatedComponentBridge = (
    peerId: string,
    directCount: number
  ): boolean => {
    const selfId = getSelfId()
    if (directCount >= maxBridgePeerDegree || !selfId) {
      return false
    }
    const wantLower = selfId < peerId
    const bridgeSalt = toJson([
      getRoomSalt(),
      wantLower ? 'bridge-lo' : 'bridge-hi',
      peerId
    ])
    const selfKey = hashRingKey(bridgeSalt, selfId)
    let betterCount = 0
    for (const id of getComponentPeerIds()) {
      if (
        !id ||
        id === selfId ||
        isBlocked(id) ||
        (wantLower ? id >= peerId : id <= peerId) ||
        getKnownDegree(id) >= maxBridgePeerDegree
      ) {
        continue
      }
      if (
        cmpStr(hashRingKey(bridgeSalt, id), selfKey) < 0 &&
        ++betterCount >= 2
      ) {
        return false
      }
    }
    return true
  }

  const clearRuntimeState = (): void => {
    notifyToken = null
    targetsCache = null
    transitionBootstrap({phase: 'idle'})
    clearRingDials()
    for (const [id, rec] of Array.from(peers)) {
      transitionPeer(id, null)
      if (rec.phase === 'active') {
        rec.transport.close?.()
      }
    }
    routes = {}
    everConfirmedNeighbors.clear()
    quarantinedPeers.clear()
    directRequirements.clear()
  }

  refreshPasswordSalt()

  return {
    bumpTopologyVersion: () => {
      topologyVersion++
    },
    currentMaxHops,
    isAllowedTargetPeer,
    getDiscoveredCandidateCount: () => discoveredCandidates.size,
    computeEffectiveTargets,
    getTargetNeighbors: () => new Set(computeEffectiveTargets()),
    setOnTargetsChanged: cb => {
      targetsChangedCallback = cb
    },
    syncTargets: scheduleTargetsNotification,
    requireDirectPeer,
    setPeerMediaPinned,
    acceptMediaConnectRequest,
    notePeerDiscovered: peerId => {
      if (!isAllowedTargetPeer(peerId) || !recordDiscovered(peerId)) {
        return false
      }
      if (bootstrap.phase !== 'converged' && bootstrap.phase !== 'settling') {
        scheduleTargetsNotification()
      }
      return true
    },
    shouldConnectPeer: (peerId, direction) => {
      if (!isAllowedTargetPeer(peerId)) {
        return false
      }
      if (isDirectPeer(peerId) || isRequiredForDirection(peerId, direction)) {
        return true
      }
      if (direction !== 'answer') {
        recordDiscovered(peerId)
      }
      const directCount = getDirectPeerCount()
      switch (direction) {
        case 'answer':
          // Answer to a targeted SDP offer we already vetted and sent; dropping
          // it solely because a route appeared mid-flight strands the answerer
          // until answeringTtlMs and triggers a spurious peer-connect-failed.
          return directCount < maxBridgePeerDegree
        case 'outbound': {
          const targets = computeEffectiveTargets()
          if (
            (targets.has(peerId) && directCount < maxDirectPeers) ||
            (directCount === 0 && (!targets.size || bootstrap.phase === 'open'))
          ) {
            return true
          }
          // Key off !routes[peerId] (not !knownRoster.has) so partitioned components re-bridge
          // immediately even while stale descriptors remain cached within their 180 s TTL.
          return (
            bootstrap.phase === 'converged' &&
            !routes[peerId] &&
            !descriptors.hasLeft(peerId) &&
            peers.get(peerId)?.phase !== 'rejected' &&
            isDesignatedComponentBridge(peerId, directCount)
          )
        }
        case 'inbound':
          if (directCount >= maxBridgePeerDegree) {
            return false
          }
          if (directCount < maxDirectPeers || !routes[peerId]) {
            return true
          }
          // Compute targets first so syncBootstrap() runs before inspecting phase.
          // Preserve 2nd-bridge redundancy if bridge 1's gossip arrives before
          // the newcomer's offer reaches bridge 2.
          return (
            computeEffectiveTargets().has(peerId) ||
            bootstrap.phase === 'settling' ||
            saltState.phase === 'deriving' ||
            (bootstrap.phase === 'converged' &&
              isDesignatedComponentBridge(peerId, directCount))
          )
        default:
          return unreachable(direction)
      }
    },
    resolveHealthyNextHopId,
    getRoute: peerId => {
      const r = routes[peerId]
      return r ? {...r} : undefined
    },
    getRoutesCopy: () =>
      fromEntries(entries(routes).map(([id, r]) => [id, {...r}])),
    getReachablePeerIds: () =>
      [...getComponentPeerIds()].filter(id => resolveHealthyNextHopId(id)),
    virtualTransports: virtualTransportsView,
    detachVirtualTransport,
    onDirectPeerAdded,
    onDirectPeerRemoved,
    ensureOriginVirtualPeer,
    recomputeTopologyAndRoutes,
    removeVirtualPeer,
    quarantinePeer,
    clearQuarantined,
    isPeerQuarantined,
    resetForRoomIdChange: () => {
      if (isClosed()) {
        return
      }
      clearRuntimeState()
      topologyVersion++
      refreshPasswordSalt()
    },
    destroy: () => {
      if (lifecycle === 'closed') {
        return
      }
      lifecycle = 'closed'
      saltState = {phase: 'plain'}
      clearRuntimeState()
      discoveredCandidates.clear()
      connectLimiter.clear()
      targetsChangedCallback = null
    }
  }
}
