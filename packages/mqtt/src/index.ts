import {
  clearUserIdentity,
  createRelayManager,
  createTopicStrategy,
  createUserIdentity,
  exportUserIdentity,
  genId,
  getRelays,
  importUserIdentity,
  mkErr,
  roles,
  scale,
  setRelayConnectivity,
  socketInitialFailureSymbol,
  toJson,
  unrefTimer,
  type JoinRoom,
  type JoinRoomConfig,
  type Timeout
} from '@trystero-p2p/core'
import {
  createPacketDecoder,
  disconnectPacket,
  encodeConnect,
  encodePublish,
  encodeSubscribe,
  encodeUnsubscribe,
  maxInboundPacketBytes,
  parseBrokerUrl,
  pingReqPacket,
  type BrokerEndpoint,
  type MqttInboundPacket,
  type MqttVersion
} from './protocol'

const unreachable = (x: never): never => {
  throw mkErr(x)
}

const noOp = (): void => {}

const cancelTimer = (timer: Timeout | null): null => {
  if (timer !== null) {
    clearTimeout(timer)
  }
  return null
}

type SubCallback = (granted: number[] | null, err: Error | null) => void

type MqttConn = {
  readonly socket: WebSocket
  readonly isOpen: () => boolean
  readonly subscribe: (topics: readonly string[], cb: SubCallback) => void
  readonly unsubscribe: (topics: readonly string[]) => void
  readonly publish: (topic: string, payload: string) => void
  readonly close: (sendDisconnect?: boolean) => void
}

type TopicHandler = (topic: string, data: string) => void | Promise<void>

type TopicSubscriptionState =
  | {readonly phase: 'local-only'}
  | {readonly phase: 'batch-queued'; readonly promise: Promise<void>}
  | {readonly phase: 'subscribing'; readonly promise: Promise<void>}
  | {readonly phase: 'subscribed'}
  | {readonly phase: 'failed'}
  | {readonly phase: 'rejected'; readonly error: Error}

type TopicEntry = {
  handlers: Set<TopicHandler>
  refs: number
  announcement: {readonly payload: string; readonly selfTopic: string} | null
  subscription: TopicSubscriptionState
}

type RelayHealthState =
  | {readonly phase: 'healthy'}
  | {
      readonly phase: 'cooldown'
      readonly delayMs: number
      readonly untilMs: number
    }
  | {readonly phase: 'probation'; readonly lastDelayMs: number}
  | {readonly phase: 'retired'}

type SessionLifecycle =
  | {readonly phase: 'parked-offline'}
  | {readonly phase: 'connecting'; readonly conn: MqttConn}
  | {
      readonly phase: 'open'
      readonly conn: MqttConn
      readonly connectedAt: number
    }
  | {
      readonly phase: 'backoff-wait'
      readonly timer: Timeout
      readonly attemptFailure: Error | null
    }
  | {readonly phase: 'closed'; readonly reason: Error | null}

type ReadyPromise = Promise<MqttRelaySession> & {
  [socketInitialFailureSymbol]?: () => Promise<Error | null>
}

type ReadyGate = {
  readonly promise: ReadyPromise
  readonly resolve: (session: MqttRelaySession) => void
  readonly reject: (reason: Error) => void
}

type MqttRelaySession = {
  readonly url: string
  version: MqttVersion
  warn: boolean
  offline: boolean
  retryMs: number
  subRetryMs: number
  subRetryTimer: Timeout | null
  health: RelayHealthState
  state: SessionLifecycle
  gate: ReadyGate
  waiters: Set<(err: Error | null) => void>
  batch: {readonly topics: Set<string>; readonly promise: Promise<void>} | null
  unsubs: Set<string>
  topics: Map<string, TopicEntry>
}

const defaultRedundancy = 2
// MQTT awaits SUBACK for both self and root topics before announcing, so only
// one quick retry is needed for clustered route propagation or QoS 0 drops.
const mqttWarmupIntervalsMs = [533] as const
const defaultRetryMs = 3_333
const maxRetryMs = 60_000
const stableConnectMs = 10_000
const connectTimeoutMs = 30_000
const defaultKeepaliveSec = 60
const steadyAnnounceIntervalMs = 60_000
const maxRelayBackoffMs = 15 * 60_000
const subscriptionRetryMs = 5_333
const topicAliasMaximum = 64
const maxSendTopicAliases = 256
const clientIdLength = 16
const maxV4UrlCache = 64

const cooldownCodes = /*@__PURE__*/ new Set([137, 150, 151, 152, 159])
const terminalCodes = /*@__PURE__*/ new Set([
  1, 2, 4, 5, 132, 133, 134, 135, 138, 140
])
const rejectedSubCodes = /*@__PURE__*/ new Set([143, 161, 162])
const v4OnlyUrls = /*@__PURE__*/ new Set<string>()
const relayClosedErr = /*@__PURE__*/ mkErr('MQTT relay closed')
const stopAnnouncing = {stopAnnouncing: true} as const

const getLiveConn = (s: MqttRelaySession): MqttConn | undefined =>
  s.state.phase === 'connecting' || s.state.phase === 'open'
    ? s.state.conn
    : undefined

const getOpenConn = (s: MqttRelaySession): MqttConn | undefined =>
  s.state.phase === 'open' && s.state.conn.isOpen() ? s.state.conn : undefined

const isSubscribed = (entry: TopicEntry | undefined): boolean =>
  Boolean(entry && entry.refs > 0 && entry.subscription.phase === 'subscribed')

const logErr = (s: MqttRelaySession, err: unknown): void => {
  if (s.warn && err) {
    console.error(err)
  }
}

const getHealth = (s: MqttRelaySession): RelayHealthState => {
  const {health} = s
  if (health.phase === 'cooldown' && Date.now() >= health.untilMs) {
    s.health = {phase: 'probation', lastDelayMs: health.delayMs}
  }
  return s.health
}

const getCooldownMs = (s: MqttRelaySession): number => {
  const health = getHealth(s)
  return health.phase === 'cooldown'
    ? Math.max(0, health.untilMs - Date.now())
    : 0
}

const backoffRelay = (s: MqttRelaySession): void => {
  const cur = getHealth(s)
  let prev = 0
  switch (cur.phase) {
    case 'retired':
      return
    case 'healthy':
      break
    case 'cooldown':
      prev = cur.delayMs
      break
    case 'probation':
      prev = cur.lastDelayMs
      break
    default:
      unreachable(cur)
  }
  const delayMs = Math.min(
    Math.max(steadyAnnounceIntervalMs, prev * 2),
    maxRelayBackoffMs
  )
  s.health = {phase: 'cooldown', delayMs, untilMs: Date.now() + delayMs}
}

const settleAttempt = (s: MqttRelaySession, err: Error | null): void => {
  s.waiters.forEach(fn => fn(err))
  s.waiters.clear()
}

const createReadyGate = (s: MqttRelaySession): ReadyGate => {
  const {promise, resolve, reject} = Promise.withResolvers<MqttRelaySession>()
  const readyP = promise as ReadyPromise
  void readyP.catch(noOp)
  readyP[socketInitialFailureSymbol] = () => {
    switch (s.state.phase) {
      case 'open':
      case 'parked-offline':
        return Promise.resolve(null)
      case 'closed':
        return Promise.resolve(s.state.reason)
      case 'backoff-wait':
        if (s.state.attemptFailure) {
          return Promise.resolve(s.state.attemptFailure)
        }
        return new Promise(res => s.waiters.add(res))
      case 'connecting':
        return new Promise(res => s.waiters.add(res))
      default:
        return unreachable(s.state)
    }
  }
  return {promise: readyP, resolve, reject}
}

const activeTopics = (
  s: MqttRelaySession,
  match: (entry: TopicEntry) => boolean
): string[] => {
  const out: string[] = []
  for (const [topic, entry] of s.topics) {
    if (entry.refs > 0 && match(entry)) {
      out.push(topic)
    }
  }
  return out
}

const resetTopics = (s: MqttRelaySession): void => {
  s.unsubs.clear()
  s.subRetryTimer = cancelTimer(s.subRetryTimer)
  for (const [topic, entry] of s.topics) {
    if (entry.refs === 0) {
      s.topics.delete(topic)
      continue
    }
    switch (entry.subscription.phase) {
      case 'subscribed':
      case 'failed':
        entry.subscription = {phase: 'local-only'}
        break
      case 'local-only':
      case 'batch-queued':
      case 'subscribing':
      case 'rejected':
        break
      default:
        unreachable(entry.subscription)
    }
  }
}

const queueUnsubscribe = (s: MqttRelaySession, topic: string): void => {
  if (s.state.phase !== 'open') {
    return
  }
  const queued = s.unsubs.size > 0
  s.unsubs.add(topic)
  if (queued) {
    return
  }
  const {conn} = s.state
  queueMicrotask(() => {
    if (s.state.phase !== 'open' || s.state.conn !== conn) {
      return
    }
    const list = [...s.unsubs].filter(t => !s.topics.get(t)?.refs)
    s.unsubs.clear()
    if (list.length > 0 && conn.isOpen()) {
      conn.unsubscribe(list)
    }
  })
}

const closeSession = (
  s: MqttRelaySession,
  reason: Error | null,
  sendDisconnect = false
): void => {
  const prev = s.state
  if (prev.phase === 'closed') {
    return
  }
  s.state = {phase: 'closed', reason}
  resetTopics(s)
  settleAttempt(s, reason)
  s.gate.reject(reason ?? relayClosedErr)
  switch (prev.phase) {
    case 'parked-offline':
      return
    case 'backoff-wait':
      clearTimeout(prev.timer)
      return
    case 'connecting':
    case 'open':
      prev.conn.close(sendDisconnect && prev.phase === 'open')
      return
    default:
      unreachable(prev)
  }
}

const retireSession = (
  s: MqttRelaySession,
  reason: Error | null,
  sendDisconnect = false
): void => {
  if (s.health.phase === 'retired') {
    return
  }
  s.health = {phase: 'retired'}
  relayManager.evict(s)
  closeSession(s, reason, sendDisconnect)
}

const scheduleBackoff = (
  s: MqttRelaySession,
  delayMs: number,
  attemptFailure: Error | null
): void => {
  const timer = setTimeout(() => {
    if (s.state.phase === 'backoff-wait') {
      s.state = {phase: 'parked-offline'}
      connectOrWait(s)
    }
  }, delayMs)
  s.state = {phase: 'backoff-wait', timer, attemptFailure}
}

const dropConn = (
  s: MqttRelaySession,
  conn: MqttConn,
  err: Error | null
): void => {
  const prev = s.state
  if (
    (prev.phase !== 'connecting' && prev.phase !== 'open') ||
    prev.conn !== conn
  ) {
    return
  }
  const wasOpen = prev.phase === 'open'
  const cooldownMs = getCooldownMs(s)
  if (
    wasOpen &&
    cooldownMs === 0 &&
    Date.now() - prev.connectedAt >= stableConnectMs
  ) {
    s.retryMs = defaultRetryMs
    if (s.health.phase === 'probation') {
      s.health = {phase: 'healthy'}
    }
  }
  resetTopics(s)
  if (wasOpen) {
    s.gate = createReadyGate(s)
  }
  if (s.offline) {
    s.state = {phase: 'parked-offline'}
    if (!wasOpen) {
      settleAttempt(s, null)
    }
  } else {
    const attemptFailure =
      !wasOpen || cooldownMs > 0
        ? (err ?? mkErr(`MQTT connection failed: ${s.url}`))
        : null
    const period = s.retryMs
    s.retryMs = Math.min(period * 2, maxRetryMs)
    scheduleBackoff(
      s,
      Math.max(Math.random() * period, cooldownMs),
      attemptFailure
    )
    if (!wasOpen && attemptFailure) {
      settleAttempt(s, attemptFailure)
    }
  }
  conn.close()
}

const handleReasonCode = (
  s: MqttRelaySession,
  conn: MqttConn,
  code: number,
  err: Error | null,
  alwaysLog: boolean
): void => {
  const isTerminal = terminalCodes.has(code)
  const isCooldown = cooldownCodes.has(code)
  if (alwaysLog || isTerminal || isCooldown) {
    logErr(s, err)
  }
  if (isTerminal) {
    retireSession(s, err)
    return
  }
  if (isCooldown) {
    backoffRelay(s)
  }
  dropConn(s, conn, err)
}

const openConn = (s: MqttRelaySession, endpoint: BrokerEndpoint): MqttConn => {
  const {version} = s
  const isV5 = version === 5
  const socket = new WebSocket(endpoint.url, ['mqtt'])
  socket.binaryType = 'arraybuffer'

  const decode = createPacketDecoder(version)
  const pendingSubs = new Map<number, {count: number; cb: SubCallback}>()
  const sendAliases = new Map<string, number>()
  const recvAliases = new Map<number, string>()
  let closed = false
  let ready = false
  let nextId = 1
  let keepaliveSec = 0
  let sendAliasMax = 0
  let serverMaxBytes = 0
  let connackTimer: Timeout | null = null
  let pingTimer: Timeout | null = null
  let pongTimer: Timeout | null = null

  const clearKeepalive = (): void => {
    pingTimer = cancelTimer(pingTimer)
    pongTimer = cancelTimer(pongTimer)
  }

  const close = (sendDisconnect = false): void => {
    if (closed) {
      return
    }
    closed = true
    connackTimer = cancelTimer(connackTimer)
    clearKeepalive()
    socket.onopen = socket.onclose = socket.onmessage = null
    socket.onerror = noOp
    if (sendDisconnect && ready && socket.readyState === 1) {
      try {
        socket.send(disconnectPacket)
      } catch {}
    }
    try {
      socket.close()
    } catch {}
    const waiters = [...pendingSubs.values()]
    pendingSubs.clear()
    waiters.forEach(w => w.cb(null, relayClosedErr))
  }

  const fail = (err: Error): void => {
    if (closed) {
      return
    }
    logErr(s, err)
    dropConn(s, conn, err)
    close()
  }

  const send = (data: Uint8Array<ArrayBuffer>): boolean => {
    if (closed || socket.readyState !== 1) {
      return false
    }
    try {
      socket.send(data)
      return true
    } catch (err) {
      fail(err instanceof Error ? err : mkErr('MQTT send failed'))
      return false
    }
  }

  const schedulePing = (): void => {
    clearKeepalive()
    if (closed || keepaliveSec <= 0) {
      return
    }
    pingTimer = setTimeout(() => {
      pingTimer = null
      if (!send(pingReqPacket)) {
        return
      }
      pongTimer = setTimeout(
        () => {
          pongTimer = null
          fail(mkErr(`MQTT keepalive timeout: ${s.url}`))
        },
        Math.ceil(keepaliveSec * 500)
      )
    }, keepaliveSec * 1_000)
  }

  const allocId = (): number | null => {
    for (let i = 0; i < 0xffff; i++) {
      const id = nextId
      nextId = id === 0xffff ? 1 : id + 1
      if (!pendingSubs.has(id)) {
        return id
      }
    }
    return null
  }

  const handlePacket = (pkt: MqttInboundPacket): void => {
    if (!ready) {
      if (pkt.type !== 'connack') {
        fail(mkErr('MQTT expected CONNACK'))
        return
      }
      connackTimer = cancelTimer(connackTimer)
      if (pkt.code !== 0) {
        if ((pkt.code === 1 || pkt.code === 132) && isV5) {
          s.version = 4
          if (v4OnlyUrls.size < maxV4UrlCache) {
            v4OnlyUrls.add(s.url)
          }
          s.state = {phase: 'parked-offline'}
          close()
          connectOrWait(s)
          return
        }
        handleReasonCode(
          s,
          conn,
          pkt.code,
          mkErr(`MQTT connection refused (${pkt.code}): ${s.url}`),
          true
        )
        close()
        return
      }
      ready = true
      sendAliasMax = isV5
        ? Math.min(pkt.topicAliasMaximum ?? 0, maxSendTopicAliases)
        : 0
      serverMaxBytes = isV5 ? (pkt.maximumPacketSize ?? 0) : 0
      keepaliveSec = isV5
        ? (pkt.serverKeepAlive ?? defaultKeepaliveSec)
        : defaultKeepaliveSec
      schedulePing()
      if (getLiveConn(s) === conn) {
        s.state = {phase: 'open', conn, connectedAt: Date.now()}
        settleAttempt(s, null)
        void runSubscribeBatch(
          s,
          activeTopics(s, e => e.subscription.phase !== 'rejected'),
          true
        )
        s.gate.resolve(s)
      }
      return
    }

    switch (pkt.type) {
      case 'connack':
        fail(mkErr('MQTT duplicate CONNACK'))
        return
      case 'publish': {
        let {topic} = pkt
        if (isV5 && pkt.topicAlias !== undefined) {
          if (pkt.topicAlias > topicAliasMaximum) {
            fail(mkErr('MQTT topic alias out of range'))
            return
          }
          if (topic.length > 0) {
            recvAliases.set(pkt.topicAlias, topic)
          } else {
            const mapped = recvAliases.get(pkt.topicAlias)
            if (!mapped) {
              fail(mkErr('MQTT unregistered topic alias'))
              return
            }
            topic = mapped
          }
        } else if (topic.length === 0) {
          fail(mkErr('MQTT empty publish topic'))
          return
        }
        if (getLiveConn(s) === conn) {
          s.topics
            .get(topic)
            ?.handlers.forEach(fn => void fn(topic, pkt.payload))
        }
        return
      }
      case 'suback': {
        schedulePing()
        const pending = pendingSubs.get(pkt.packetId)
        if (!pending) {
          return
        }
        pendingSubs.delete(pkt.packetId)
        if (pkt.granted.length !== pending.count) {
          const err = mkErr('MQTT SUBACK count mismatch')
          fail(err)
          pending.cb(null, err)
          return
        }
        pending.cb(pkt.granted, null)
        return
      }
      case 'unsuback':
      case 'pingresp':
        schedulePing()
        return
      case 'disconnect':
        handleReasonCode(
          s,
          conn,
          pkt.code,
          pkt.code ? mkErr(`MQTT disconnected (${pkt.code}): ${s.url}`) : null,
          false
        )
        close()
        return
      default:
        unreachable(pkt)
    }
  }

  const conn: MqttConn = {
    socket,
    isOpen: () => !closed && ready && socket.readyState === 1,
    subscribe: (topics, cb) => {
      const id = allocId()
      if (id === null) {
        cb(null, mkErr('MQTT packet IDs exhausted'))
        return
      }
      const pkt = encodeSubscribe(version, id, topics, isV5)
      if (serverMaxBytes > 0 && pkt.byteLength > serverMaxBytes) {
        cb(null, mkErr('MQTT packet too large'))
        return
      }
      pendingSubs.set(id, {count: topics.length, cb})
      if (!send(pkt) && pendingSubs.delete(id)) {
        cb(null, relayClosedErr)
      }
    },
    unsubscribe: topics => {
      const id = allocId()
      if (id !== null) {
        const pkt = encodeUnsubscribe(version, id, topics)
        if (serverMaxBytes === 0 || pkt.byteLength <= serverMaxBytes) {
          send(pkt)
        }
      }
    },
    publish: (topic, payload) => {
      let wireTopic = topic
      let alias: number | undefined
      let evict: string | undefined
      if (sendAliasMax > 0) {
        const existing = sendAliases.get(topic)
        if (existing !== undefined) {
          wireTopic = ''
          alias = existing
        } else if (sendAliases.size < sendAliasMax) {
          alias = sendAliases.size + 1
        } else {
          const oldest = sendAliases.entries().next().value!
          evict = oldest[0]
          alias = oldest[1]
        }
      }
      const pkt = encodePublish(version, wireTopic, payload, alias)
      if (serverMaxBytes > 0 && pkt.byteLength > serverMaxBytes) {
        return
      }
      if (send(pkt) && alias !== undefined) {
        sendAliases.delete(evict ?? topic)
        sendAliases.set(topic, alias)
      }
    },
    close
  }

  connackTimer = setTimeout(() => {
    connackTimer = null
    fail(mkErr(`MQTT CONNACK timeout: ${s.url}`))
  }, connectTimeoutMs)

  socket.onerror = noOp
  socket.onopen = () => {
    send(
      encodeConnect({
        version,
        clientId: genId(clientIdLength),
        keepalive: defaultKeepaliveSec,
        ...(endpoint.username !== undefined
          ? {username: endpoint.username}
          : {}),
        ...(endpoint.password !== undefined
          ? {password: endpoint.password}
          : {}),
        ...(isV5
          ? {topicAliasMaximum, maximumPacketSize: maxInboundPacketBytes}
          : {})
      })
    )
  }
  socket.onmessage = e => {
    if (closed) {
      return
    }
    const data: unknown = e.data
    let chunk: Uint8Array
    if (data instanceof ArrayBuffer) {
      chunk = new Uint8Array(data)
    } else if (ArrayBuffer.isView(data)) {
      chunk = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    } else {
      fail(mkErr('MQTT expected binary frame'))
      return
    }
    try {
      decode(chunk, pkt => {
        if (closed) {
          return false
        }
        handlePacket(pkt)
        return !closed
      })
    } catch (err) {
      fail(err instanceof Error ? err : mkErr('MQTT protocol error'))
    }
  }
  socket.onclose = () => {
    if (!closed) {
      dropConn(s, conn, null)
      close()
    }
  }

  return conn
}

const connectOrWait = (s: MqttRelaySession): void => {
  if (
    s.offline ||
    s.state.phase === 'closed' ||
    getHealth(s).phase === 'retired'
  ) {
    return
  }
  const cooldownMs = getCooldownMs(s)
  if (cooldownMs > 0) {
    scheduleBackoff(s, cooldownMs, mkErr(`MQTT relay cooling down: ${s.url}`))
    return
  }
  let endpoint: BrokerEndpoint
  try {
    endpoint = parseBrokerUrl(s.url)
    s.state = {phase: 'connecting', conn: openConn(s, endpoint)}
  } catch (err) {
    const errObj =
      err instanceof Error ? err : mkErr(`MQTT connection failed: ${s.url}`)
    logErr(s, errObj)
    retireSession(s, errObj)
  }
}

const handleConnectivity = (s: MqttRelaySession, online: boolean): void => {
  s.offline = !online
  const prev = s.state
  if (!online) {
    switch (prev.phase) {
      case 'closed':
      case 'parked-offline':
        return
      case 'backoff-wait':
        clearTimeout(prev.timer)
        s.state = {phase: 'parked-offline'}
        settleAttempt(s, null)
        return
      case 'connecting':
      case 'open':
        s.state = {phase: 'parked-offline'}
        resetTopics(s)
        if (prev.phase === 'open') {
          s.gate = createReadyGate(s)
        }
        settleAttempt(s, null)
        prev.conn.close(prev.phase === 'open')
        return
      default:
        unreachable(prev)
    }
    return
  }

  switch (prev.phase) {
    case 'backoff-wait':
      if (getCooldownMs(s) > 0) {
        return
      }
      clearTimeout(prev.timer)
      s.state = {phase: 'parked-offline'}
      s.retryMs = defaultRetryMs
      connectOrWait(s)
      return
    case 'parked-offline':
      s.retryMs = defaultRetryMs
      connectOrWait(s)
      return
    case 'connecting':
    case 'open':
    case 'closed':
      return
    default:
      unreachable(prev)
  }
}

const createSession = (url: string, warn: boolean): MqttRelaySession => {
  const s = {
    url,
    version: v4OnlyUrls.has(url) ? 4 : 5,
    warn,
    offline: false,
    retryMs: defaultRetryMs,
    subRetryMs: subscriptionRetryMs,
    subRetryTimer: null,
    health: {phase: 'healthy'},
    state: {phase: 'parked-offline'},
    waiters: new Set(),
    batch: null,
    unsubs: new Set(),
    topics: new Map()
  } as unknown as MqttRelaySession
  s.gate = createReadyGate(s)
  return s
}

const relayManager = /*@__PURE__*/ createRelayManager<MqttRelaySession>(
  s => getLiveConn(s)?.socket,
  s => closeSession(s, null, true),
  s => s.state.phase === 'closed',
  handleConnectivity
)

const retrySubscription = (s: MqttRelaySession, rateLimited: boolean): void => {
  if (
    s.state.phase !== 'open' ||
    (s.subRetryTimer !== null && !rateLimited) ||
    activeTopics(s, e => e.subscription.phase === 'failed').length === 0
  ) {
    return
  }
  const delay = rateLimited ? getCooldownMs(s) : s.subRetryMs
  s.subRetryMs = Math.min(s.subRetryMs * 2, steadyAnnounceIntervalMs)
  s.subRetryTimer = cancelTimer(s.subRetryTimer)
  s.subRetryTimer = setTimeout(
    () => {
      s.subRetryTimer = null
      if (s.state.phase !== 'open') {
        return
      }
      if (getCooldownMs(s) > 0) {
        retrySubscription(s, true)
        return
      }
      void runSubscribeBatch(
        s,
        activeTopics(s, e => e.subscription.phase === 'failed'),
        true
      )
    },
    Math.max(delay, subscriptionRetryMs)
  )
  unrefTimer(s.subRetryTimer)
}

const runSubscribeBatch = (
  s: MqttRelaySession,
  topics: string[],
  replay: boolean
): Promise<void> => {
  if (topics.length === 0) {
    return Promise.resolve()
  }

  const conn = getOpenConn(s)
  const inCooldown = getCooldownMs(s) > 0
  if (!conn || inCooldown) {
    for (const topic of topics) {
      const entry = s.topics.get(topic)
      if (!entry) {
        continue
      }
      if (entry.refs === 0) {
        s.topics.delete(topic)
      } else if (entry.subscription.phase !== 'rejected') {
        entry.subscription = {phase: inCooldown ? 'failed' : 'local-only'}
      }
    }
    if (inCooldown) {
      retrySubscription(s, true)
    }
    return Promise.resolve()
  }

  const {promise: subP, resolve} = Promise.withResolvers<void>()
  for (const topic of topics) {
    const entry = s.topics.get(topic)
    if (entry) {
      entry.subscription = {phase: 'subscribing', promise: subP}
    }
  }

  conn.subscribe(topics, (granted, err) => {
    const isCurrent = getOpenConn(s) === conn
    const added = new Set<string>()
    let transient = false
    let rateLimited = false
    let terminal = false
    const firstBad = granted?.find(c => (c & 0x80) !== 0)
    const errObj =
      err ??
      (firstBad !== undefined
        ? mkErr(`MQTT subscribe rejected (${firstBad}): ${s.url}`)
        : null)

    topics.forEach((topic, i) => {
      const entry = s.topics.get(topic)
      const code = granted ? (granted[i] ?? 128) : 128
      const ok = isCurrent && (code & 0x80) === 0
      if (!entry || entry.refs === 0) {
        s.topics.delete(topic)
        if (ok) {
          queueUnsubscribe(s, topic)
        }
        return
      }
      if (
        entry.subscription.phase !== 'subscribing' ||
        entry.subscription.promise !== subP
      ) {
        return
      }
      if (!isCurrent) {
        entry.subscription = {phase: 'local-only'}
      } else if (ok) {
        entry.subscription = {phase: 'subscribed'}
        added.add(topic)
      } else if (terminalCodes.has(code) || rejectedSubCodes.has(code)) {
        entry.subscription = {
          phase: 'rejected',
          error: errObj ?? relayClosedErr
        }
        terminal ||= terminalCodes.has(code)
      } else {
        entry.subscription = {phase: 'failed'}
        transient = true
        rateLimited ||= cooldownCodes.has(code)
      }
    })

    if (isCurrent) {
      logErr(s, errObj)
      if (terminal) {
        retireSession(s, errObj, true)
        resolve()
        return
      }
      if (rateLimited) {
        backoffRelay(s)
      } else if (added.size > 0 && !transient && s.state.phase === 'open') {
        s.subRetryMs = subscriptionRetryMs
        if (
          getHealth(s).phase === 'probation' &&
          Date.now() - s.state.connectedAt >= stableConnectMs
        ) {
          s.health = {phase: 'healthy'}
        }
      }
      if (transient) {
        retrySubscription(s, rateLimited)
      }
      if (replay && added.size > 0 && getCooldownMs(s) === 0) {
        for (const [topic, entry] of s.topics) {
          const ann = entry.announcement
          if (
            ann &&
            (added.has(topic) || added.has(ann.selfTopic)) &&
            isSubscribed(entry) &&
            isSubscribed(s.topics.get(ann.selfTopic))
          ) {
            conn.publish(topic, ann.payload)
          }
        }
      }
    }
    resolve()
  })

  return subP
}

const ensureSubscribed = (
  s: MqttRelaySession,
  topic: string
): Promise<void> => {
  const entry = s.topics.get(topic)
  if (!entry || entry.refs <= 0) {
    return Promise.resolve()
  }

  switch (entry.subscription.phase) {
    case 'subscribed':
    case 'rejected':
      return Promise.resolve()
    case 'batch-queued':
    case 'subscribing':
      return entry.subscription.promise
    case 'local-only':
    case 'failed':
      break
    default:
      return unreachable(entry.subscription)
  }

  let batch = s.batch
  if (!batch) {
    const topics = new Set<string>()
    const {promise, resolve} = Promise.withResolvers<void>()
    batch = {topics, promise}
    s.batch = batch

    queueMicrotask(() => {
      if (s.batch?.promise === promise) {
        s.batch = null
      }
      const ready: string[] = []
      const pending: Array<Promise<void>> = []

      for (const t of topics) {
        const cur = s.topics.get(t)
        if (!cur || cur.refs <= 0) {
          if (cur && cur.subscription.phase !== 'subscribing') {
            s.topics.delete(t)
          }
          continue
        }
        switch (cur.subscription.phase) {
          case 'batch-queued':
            if (cur.subscription.promise === promise) {
              ready.push(t)
            } else {
              pending.push(cur.subscription.promise)
            }
            break
          case 'subscribing':
            pending.push(cur.subscription.promise)
            break
          case 'local-only':
          case 'failed':
            ready.push(t)
            break
          case 'subscribed':
          case 'rejected':
            break
          default:
            unreachable(cur.subscription)
        }
      }

      const subP = runSubscribeBatch(s, ready, false)
      resolve(
        pending.length ? Promise.all([subP, ...pending]).then(noOp) : subP
      )
    })
  }

  batch.topics.add(topic)
  entry.subscription = {phase: 'batch-queued', promise: batch.promise}
  return batch.promise
}

export type MqttRoomConfig = JoinRoomConfig

export const joinRoom: JoinRoom<MqttRoomConfig> =
  /*@__PURE__*/ createTopicStrategy<MqttRelaySession, MqttRoomConfig>({
    announceWarmupIntervalsMs: mqttWarmupIntervalsMs,

    init: config => {
      const warn = config.relayConfig?.warnOnRelayFailure !== false
      return getRelays(config, defaultRelayUrls, defaultRedundancy, true).map(
        url => {
          const s = relayManager.register(url, () => createSession(url, warn))
          s.warn = warn
          return relayManager.lease(s, s.gate.promise)
        }
      )
    },

    subscribeTopic: (s, topic, onMessage, context) => {
      const restored = s.unsubs.delete(topic) && s.state.phase === 'open'
      let entry = s.topics.get(topic)
      if (!entry) {
        entry = {
          handlers: new Set(),
          refs: 0,
          announcement: null,
          subscription: {phase: restored ? 'subscribed' : 'local-only'}
        }
        s.topics.set(topic, entry)
      }
      const handler: TopicHandler = (t, data) => onMessage(t, data)
      entry.handlers.add(handler)
      entry.refs += 1

      const cleanup = (): void => {
        if (!entry.handlers.delete(handler)) {
          return
        }
        entry.refs = Math.max(0, entry.refs - 1)
        if (entry.refs > 0) {
          return
        }
        entry.announcement = null
        switch (entry.subscription.phase) {
          case 'local-only':
          case 'batch-queued':
          case 'failed':
          case 'rejected':
            if (s.topics.get(topic) === entry) {
              s.topics.delete(topic)
            }
            return
          case 'subscribed':
            if (s.topics.get(topic) === entry) {
              s.topics.delete(topic)
            }
            queueUnsubscribe(s, topic)
            return
          case 'subscribing':
            // Leave entry with refs === 0 so runSubscribeBatch settles the
            // in-flight SUBSCRIBE first and unsubscribes if granted.
            return
          default:
            unreachable(entry.subscription)
        }
      }

      // Rooms subscribe to self before root; waiting on root batches
      // all concurrent room SUBSCRIBEs into a single packet before announcing.
      return context.kind === 'root'
        ? Promise.all([
            ensureSubscribed(s, context.selfTopic),
            ensureSubscribed(s, topic)
          ]).then(() => {
            const selfSub = s.topics.get(context.selfTopic)?.subscription
            const err =
              s.state.phase === 'closed'
                ? (s.state.reason ?? relayClosedErr)
                : selfSub?.phase === 'rejected'
                  ? selfSub.error
                  : entry.subscription.phase === 'rejected'
                    ? entry.subscription.error
                    : null
            if (err) {
              cleanup()
              throw err
            }
            return cleanup
          })
        : cleanup
    },

    publishTopic: (s, topic, msg, {kind, selfTopic}) => {
      const isAnnounce = kind === 'announce'
      if (getHealth(s).phase === 'retired' || s.state.phase === 'closed') {
        return isAnnounce ? stopAnnouncing : undefined
      }

      const cooldownMs = getCooldownMs(s)
      const conn = cooldownMs === 0 ? getOpenConn(s) : undefined
      const selfEntry = s.topics.get(selfTopic)
      const payload = typeof msg === 'string' ? msg : toJson(msg)

      if (!isAnnounce) {
        if (conn && isSubscribed(selfEntry)) {
          conn.publish(topic, payload)
        }
        return undefined
      }

      const blocked = {
        nextAnnounceMs: Math.max(steadyAnnounceIntervalMs, cooldownMs)
      }
      const entry = s.topics.get(topic)
      if (!entry?.refs || !selfEntry?.refs) {
        return blocked
      }
      if (
        entry.subscription.phase === 'rejected' ||
        selfEntry.subscription.phase === 'rejected'
      ) {
        return stopAnnouncing
      }
      entry.announcement = {payload, selfTopic}
      if (!conn || !isSubscribed(entry) || !isSubscribed(selfEntry)) {
        return blocked
      }
      conn.publish(topic, payload)
      return undefined
    }
  })

export const getRelaySockets = (): Record<string, WebSocket> =>
  relayManager.getSockets()

export {
  clearUserIdentity,
  createUserIdentity,
  exportUserIdentity,
  importUserIdentity,
  roles,
  scale,
  setRelayConnectivity
}
export type * from '@trystero-p2p/core/types'

export const defaultRelayUrls: string[] = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt'
]
