import assert from 'node:assert/strict'
import {once} from 'node:events'
import {RTCPeerConnection as WeriftRTCPeerConnection} from 'werift'
import WebSocket, {WebSocketServer} from 'ws'
import type {RoomError} from '../../packages/core/src/types.ts'
import {
  defaultRelayUrls,
  getRelaySockets,
  joinRoom,
  setRelayConnectivity
} from '../../packages/mqtt/src/index.ts'
import {maxInboundPacketBytes} from '../../packages/mqtt/src/protocol.ts'
import {MockRTCPeerConnection, wait, waitFor} from './peer-harness.ts'
import test from './test.ts'

type ConnectRecord = {
  connId: number
  protocolVersion: number
  clientId: string
  username?: string
  password?: string
  topicAliasMaximum?: number
  maximumPacketSize?: number
}

type SubscribeRecord = {
  connId: number
  packetId: number
  filters: Array<{topic: string; options: number}>
}

type UnsubscribeRecord = {
  connId: number
  packetId: number
  topics: string[]
}

type PublishRecord = {
  connId: number
  rawTopic: string
  resolvedTopic: string
  topicAlias?: number
  payload: string
}

type BrokerHooks = {
  onConnect?: (
    rec: ConnectRecord,
    socket: WebSocket
  ) =>
    | {
        action: 'accept'
        topicAliasMaximum?: number
        serverKeepAlive?: number
        maximumPacketSize?: number
      }
    | {action: 'reject'; code: number; v4?: boolean}
    | {action: 'close'}
  onSubscribe?: (
    rec: SubscribeRecord,
    socket: WebSocket,
    reply: (grants: number[]) => void
  ) => void
  routePublishes?: boolean
  useInboundTopicAliases?: boolean
}

const encodeVarInt = (value: number): number[] => {
  const out: number[] = []
  let n = value
  do {
    let byte = n % 128
    n = Math.floor(n / 128)
    if (n > 0) {
      byte |= 0x80
    }
    out.push(byte)
  } while (n > 0)
  return out
}

const readVarInt = (
  buf: Buffer,
  start: number
): [value: number, next: number] | null => {
  let value = 0
  let mult = 1
  let pos = start
  while (pos < buf.length) {
    const byte = buf[pos++]!
    value += (byte & 0x7f) * mult
    if ((byte & 0x80) === 0) {
      return [value, pos]
    }
    mult *= 128
  }
  return null
}

const readStr = (buf: Buffer, pos: number): [value: string, next: number] => {
  const len = buf.readUInt16BE(pos)
  return [buf.toString('utf8', pos + 2, pos + 2 + len), pos + 2 + len]
}

const encodeConnackV5 = (
  code: number,
  opts: {
    topicAliasMaximum?: number
    serverKeepAlive?: number
    maximumPacketSize?: number
  } = {}
): Uint8Array => {
  const props: number[] = []
  if (opts.topicAliasMaximum !== undefined) {
    props.push(
      0x22,
      (opts.topicAliasMaximum >>> 8) & 0xff,
      opts.topicAliasMaximum & 0xff
    )
  }
  if (opts.serverKeepAlive !== undefined) {
    props.push(
      0x13,
      (opts.serverKeepAlive >>> 8) & 0xff,
      opts.serverKeepAlive & 0xff
    )
  }
  if (opts.maximumPacketSize !== undefined) {
    const m = opts.maximumPacketSize
    props.push(
      0x27,
      (m >>> 24) & 0xff,
      (m >>> 16) & 0xff,
      (m >>> 8) & 0xff,
      m & 0xff
    )
  }
  const body = [0, code, ...encodeVarInt(props.length), ...props]
  return Uint8Array.from([0x20, ...encodeVarInt(body.length), ...body])
}

const encodeSuback = (
  version: number,
  packetId: number,
  grants: number[]
): Uint8Array => {
  const body =
    version === 5
      ? [(packetId >>> 8) & 0xff, packetId & 0xff, 0x00, ...grants]
      : [(packetId >>> 8) & 0xff, packetId & 0xff, ...grants]
  return Uint8Array.from([0x90, ...encodeVarInt(body.length), ...body])
}

const encodePublish = (
  version: number,
  topic: string,
  payload: string,
  topicAlias?: number
): Buffer => {
  const topicBuf = Buffer.from(topic, 'utf8')
  const topicLen = Buffer.alloc(2)
  topicLen.writeUInt16BE(topicBuf.length, 0)
  const payloadBuf = Buffer.from(payload, 'utf8')
  const props =
    version === 5
      ? topicAlias !== undefined
        ? Buffer.from([3, 0x23, (topicAlias >> 8) & 0xff, topicAlias & 0xff])
        : Buffer.from([0])
      : Buffer.alloc(0)
  const body = Buffer.concat([topicLen, topicBuf, props, payloadBuf])
  return Buffer.concat([
    Buffer.from([0x30, ...encodeVarInt(body.length)]),
    body
  ])
}

const encodeDisconnectV5 = (reasonCode: number): Uint8Array =>
  Uint8Array.from([0xe0, 0x02, reasonCode, 0x00])

const parseClientPacket = (
  pkt: Buffer,
  bodyStart: number,
  connId: number,
  version: number,
  inAliases: Map<number, string>
):
  | {kind: 'connect'; rec: ConnectRecord}
  | {kind: 'subscribe'; rec: SubscribeRecord}
  | {kind: 'unsubscribe'; rec: UnsubscribeRecord}
  | {kind: 'publish'; rec: PublishRecord}
  | {kind: 'pingreq'}
  | {kind: 'disconnect'}
  | null => {
  const type = (pkt[0]! & 0xf0) >> 4
  let pos = bodyStart
  if (type === 1) {
    const [, afterProto] = readStr(pkt, pos)
    pos = afterProto
    const protocolVersion = pkt[pos++]!
    const flags = pkt[pos++]!
    pos += 2 // keepalive
    let topicAliasMaximum: number | undefined
    let maximumPacketSize: number | undefined
    if (protocolVersion === 5) {
      const [propLen, afterPropLen] = readVarInt(pkt, pos)!
      const propEnd = afterPropLen + propLen
      pos = afterPropLen
      while (pos < propEnd) {
        const id = pkt[pos++]!
        if (id === 0x22) {
          topicAliasMaximum = pkt.readUInt16BE(pos)
          pos += 2
        } else if (id === 0x27) {
          maximumPacketSize = pkt.readUInt32BE(pos)
          pos += 4
        } else {
          pos = propEnd
        }
      }
    }
    const [clientId, afterId] = readStr(pkt, pos)
    pos = afterId
    let username: string | undefined
    let password: string | undefined
    if ((flags & 0x80) !== 0) {
      ;[username, pos] = readStr(pkt, pos)
    }
    if ((flags & 0x40) !== 0) {
      ;[password, pos] = readStr(pkt, pos)
    }
    return {
      kind: 'connect',
      rec: {
        connId,
        protocolVersion,
        clientId,
        ...(username !== undefined ? {username} : {}),
        ...(password !== undefined ? {password} : {}),
        ...(topicAliasMaximum !== undefined ? {topicAliasMaximum} : {}),
        ...(maximumPacketSize !== undefined ? {maximumPacketSize} : {})
      }
    }
  }
  if (type === 8) {
    const packetId = pkt.readUInt16BE(pos)
    pos += 2
    if (version === 5) {
      const [propLen, afterPropLen] = readVarInt(pkt, pos)!
      pos = afterPropLen + propLen
    }
    const filters: Array<{topic: string; options: number}> = []
    while (pos < pkt.length) {
      const [topic, afterTopic] = readStr(pkt, pos)
      const options = pkt[afterTopic]!
      pos = afterTopic + 1
      filters.push({topic, options})
    }
    return {kind: 'subscribe', rec: {connId, packetId, filters}}
  }
  if (type === 10) {
    const packetId = pkt.readUInt16BE(pos)
    pos += 2
    if (version === 5) {
      const [propLen, afterPropLen] = readVarInt(pkt, pos)!
      pos = afterPropLen + propLen
    }
    const topics: string[] = []
    while (pos < pkt.length) {
      const [topic, afterTopic] = readStr(pkt, pos)
      pos = afterTopic
      topics.push(topic)
    }
    return {kind: 'unsubscribe', rec: {connId, packetId, topics}}
  }
  if (type === 3) {
    const [rawTopic, afterTopic] = readStr(pkt, pos)
    pos = afterTopic
    let topicAlias: number | undefined
    if (version === 5) {
      const [propLen, afterPropLen] = readVarInt(pkt, pos)!
      const propEnd = afterPropLen + propLen
      pos = afterPropLen
      while (pos < propEnd) {
        const id = pkt[pos++]!
        if (id === 0x23) {
          topicAlias = pkt.readUInt16BE(pos)
          pos += 2
        } else {
          pos = propEnd
        }
      }
    }
    let resolvedTopic = rawTopic
    if (topicAlias !== undefined) {
      if (rawTopic.length > 0) {
        inAliases.set(topicAlias, rawTopic)
      } else {
        resolvedTopic = inAliases.get(topicAlias) ?? ''
      }
    }
    return {
      kind: 'publish',
      rec: {
        connId,
        rawTopic,
        resolvedTopic,
        ...(topicAlias !== undefined ? {topicAlias} : {}),
        payload: pkt.toString('utf8', pos)
      }
    }
  }
  if (type === 12) {
    return {kind: 'pingreq'}
  }
  if (type === 14) {
    return {kind: 'disconnect'}
  }
  return null
}

const startMockBroker = async (hooks: BrokerHooks = {}) => {
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    handleProtocols: protocols =>
      protocols.has('mqtt') ? 'mqtt' : ([...protocols][0] ?? false)
  })
  await once(wss, 'listening')
  const addr = wss.address()
  assert.ok(addr && typeof addr === 'object')

  const connects: ConnectRecord[] = []
  const subscribes: SubscribeRecord[] = []
  const unsubscribes: UnsubscribeRecord[] = []
  const publishes: PublishRecord[] = []
  const disconnects: number[] = []
  const sockets: WebSocket[] = []
  let wsFrameCount = 0
  let mqttPacketCount = 0
  const connSubs = new Map<
    WebSocket,
    {
      version: number
      topics: Map<string, {nl: boolean}>
      outAliases: Map<string, number>
      clientAliasMax: number
    }
  >()
  let nextConnId = 0

  wss.on('connection', socket => {
    const connId = ++nextConnId
    sockets.push(socket)
    let version = 4
    let rx = Buffer.alloc(0)
    const inAliases = new Map<number, string>()

    socket.on('close', () => {
      connSubs.delete(socket)
    })

    socket.on('message', raw => {
      wsFrameCount++
      const chunk = Array.isArray(raw)
        ? Buffer.concat(raw)
        : Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw as ArrayBuffer)
      rx = Buffer.concat([rx, chunk])

      while (rx.length >= 2) {
        const parsedLen = readVarInt(rx, 1)
        if (!parsedLen) {
          break
        }
        const [remLen, bodyStart] = parsedLen
        if (rx.length < bodyStart + remLen) {
          break
        }
        const pkt = rx.subarray(0, bodyStart + remLen)
        rx = rx.subarray(bodyStart + remLen)
        mqttPacketCount++
        const parsed = parseClientPacket(
          pkt,
          bodyStart,
          connId,
          version,
          inAliases
        )
        if (!parsed) {
          continue
        }

        if (parsed.kind === 'connect') {
          const {rec} = parsed
          version = rec.protocolVersion
          connects.push(rec)
          const decision = hooks.onConnect?.(rec, socket) ?? {action: 'accept'}
          if (decision.action === 'close') {
            socket.close()
            return
          }
          if (decision.action === 'reject') {
            if (decision.v4 || version === 4) {
              socket.send(Buffer.from([0x20, 0x02, 0x00, decision.code]))
            } else {
              socket.send(encodeConnackV5(decision.code))
            }
            socket.close()
            return
          }
          connSubs.set(socket, {
            version,
            topics: new Map(),
            outAliases: new Map(),
            clientAliasMax: rec.topicAliasMaximum ?? 0
          })
          socket.send(
            version === 5
              ? encodeConnackV5(0, decision)
              : Buffer.from([0x20, 0x02, 0x00, 0x00])
          )
        } else if (parsed.kind === 'subscribe') {
          const {rec} = parsed
          subscribes.push(rec)
          const reply = (grants: number[]) => {
            const state = connSubs.get(socket)
            if (state) {
              rec.filters.forEach((f, i) => {
                if (((grants[i] ?? 0) & 0x80) === 0) {
                  state.topics.set(f.topic, {nl: (f.options & 0x04) !== 0})
                }
              })
            }
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(encodeSuback(version, rec.packetId, grants))
            }
          }
          if (hooks.onSubscribe) {
            hooks.onSubscribe(rec, socket, reply)
          } else {
            reply(rec.filters.map(() => 0))
          }
        } else if (parsed.kind === 'unsubscribe') {
          const {rec} = parsed
          for (const t of rec.topics) {
            connSubs.get(socket)?.topics.delete(t)
          }
          unsubscribes.push(rec)
          const body =
            version === 5
              ? [
                  (rec.packetId >> 8) & 0xff,
                  rec.packetId & 0xff,
                  0x00,
                  ...rec.topics.map(() => 0)
                ]
              : [(rec.packetId >> 8) & 0xff, rec.packetId & 0xff]
          socket.send(
            Buffer.from([0xb0, ...encodeVarInt(body.length), ...body])
          )
        } else if (parsed.kind === 'publish') {
          const {rec} = parsed
          publishes.push(rec)
          if (hooks.routePublishes && rec.resolvedTopic) {
            for (const [peerSock, state] of connSubs) {
              if (peerSock.readyState !== WebSocket.OPEN) {
                continue
              }
              const sub = state.topics.get(rec.resolvedTopic)
              if (!sub || (sub.nl && peerSock === socket)) {
                continue
              }
              if (
                hooks.useInboundTopicAliases &&
                state.version === 5 &&
                state.clientAliasMax > 0
              ) {
                const existing = state.outAliases.get(rec.resolvedTopic)
                if (existing !== undefined) {
                  peerSock.send(encodePublish(5, '', rec.payload, existing))
                } else {
                  const alias = state.outAliases.size + 1
                  state.outAliases.set(rec.resolvedTopic, alias)
                  peerSock.send(
                    encodePublish(5, rec.resolvedTopic, rec.payload, alias)
                  )
                }
              } else {
                peerSock.send(
                  encodePublish(state.version, rec.resolvedTopic, rec.payload)
                )
              }
            }
          }
        } else if (parsed.kind === 'pingreq') {
          socket.send(Buffer.from([0xd0, 0x00]))
        } else if (parsed.kind === 'disconnect') {
          disconnects.push(connId)
        }
      }
    })
  })

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    port: addr.port,
    connects,
    subscribes,
    unsubscribes,
    publishes,
    disconnects,
    sockets,
    get wsFrameCount() {
      return wsFrameCount
    },
    get mqttPacketCount() {
      return mqttPacketCount
    },
    close: async () => {
      for (const s of wss.clients) {
        s.terminate()
      }
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
  }
}

class MockMqttWebSocket {
  readonly url: string
  readonly protocols: string | string[] | undefined
  binaryType = 'blob'
  readyState = 0
  closed = false
  version = 5
  connects: ConnectRecord[] = []
  subscribes: SubscribeRecord[] = []
  publishes: PublishRecord[] = []
  pings = 0
  disconnects = 0
  autoSuback = true
  onSubscribe?: (
    rec: SubscribeRecord,
    reply: (grants: number[]) => void
  ) => void
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  onmessage: ((event: {data: unknown}) => void) | null = null
  private readonly inAliases = new Map<number, string>()

  constructor(url: string, protocols?: string | string[]) {
    this.url = url
    this.protocols = protocols
  }

  open(
    connackOpts: {
      topicAliasMaximum?: number
      serverKeepAlive?: number
      maximumPacketSize?: number
    } = {}
  ): void {
    this.readyState = 1
    this.onopen?.()
    this.deliver(
      this.version === 5
        ? encodeConnackV5(0, connackOpts)
        : Uint8Array.from([0x20, 0x02, 0x00, 0x00])
    )
  }

  deliver(data: Uint8Array | string): void {
    if (typeof data === 'string') {
      this.onmessage?.({data})
      return
    }
    const copy = data.slice()
    this.onmessage?.({data: copy.buffer})
  }

  drop(): void {
    this.readyState = 3
    this.onclose?.()
  }

  send(data: Uint8Array): void {
    const buf = Buffer.from(data)
    const parsedLen = readVarInt(buf, 1)!
    const parsed = parseClientPacket(
      buf,
      parsedLen[1],
      1,
      this.version,
      this.inAliases
    )
    if (!parsed) {
      return
    }
    if (parsed.kind === 'connect') {
      this.version = parsed.rec.protocolVersion
      this.connects.push(parsed.rec)
    } else if (parsed.kind === 'subscribe') {
      this.subscribes.push(parsed.rec)
      const reply = (grants: number[]) =>
        this.deliver(encodeSuback(this.version, parsed.rec.packetId, grants))
      if (this.onSubscribe) {
        this.onSubscribe(parsed.rec, reply)
      } else if (this.autoSuback) {
        queueMicrotask(() => reply(parsed.rec.filters.map(() => 0)))
      }
    } else if (parsed.kind === 'publish') {
      this.publishes.push(parsed.rec)
    } else if (parsed.kind === 'pingreq') {
      this.pings++
    } else if (parsed.kind === 'disconnect') {
      this.disconnects++
    }
  }

  close(): void {
    this.closed = true
    this.readyState = 3
    this.onclose?.()
  }
}

const installMockWebSocket = () => {
  const real = globalThis.WebSocket
  const sockets: MockMqttWebSocket[] = []
  class Tracked extends MockMqttWebSocket {
    constructor(url: string, protocols?: string | string[]) {
      super(url, protocols)
      sockets.push(this)
    }
  }
  globalThis.WebSocket = Tracked as unknown as typeof globalThis.WebSocket
  return {
    sockets,
    restore: () => {
      globalThis.WebSocket = real
    }
  }
}

const realSetTimeout = globalThis.setTimeout
const realDateNow = Date.now

const flushAsync = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => setImmediate(resolve))
  }
}

// WebCrypto calls (identity setup, topic hashing) finish on the libuv
// threadpool outside the mocked clock; poll on real wall time instead of
// assuming a fixed number of setImmediate turns outlasts threadpool load.
const waitForMock = async (
  check: () => boolean,
  timeoutMs = 5_000
): Promise<void> => {
  const deadline = realDateNow() + timeoutMs
  let spins = 0
  while (!check()) {
    if (realDateNow() >= deadline) {
      throw new Error('timed out waiting for mock condition')
    }
    if (spins++ < 4) {
      await new Promise<void>(resolve => setImmediate(resolve))
    } else {
      await new Promise<void>(resolve => realSetTimeout(resolve, 2))
    }
  }
  await flushAsync()
}

const rtcPolyfill = MockRTCPeerConnection as unknown as typeof RTCPeerConnection

void test('MQTT defaults to redundancy 2 spread deterministically across defaultRelayUrls by appId', async () => {
  const {sockets, restore} = installMockWebSocket()
  const rooms = []
  try {
    const seen = new Set<string>()
    for (let i = 0; i < 12; i++) {
      const before = sockets.length
      const room = joinRoom(
        {
          appId: `mqtt-default-redundancy-${i}`,
          relayConfig: {warnOnRelayFailure: false},
          rtcPolyfill
        },
        'room'
      )
      rooms.push(room)
      const picked = sockets.slice(before).map(s => s.url)
      assert.equal(picked.length, 2, 'default redundancy should be 2')
      for (const url of picked) {
        assert.ok(defaultRelayUrls.includes(url))
        seen.add(url)
      }
      assert.deepEqual(sockets[before]!.protocols, ['mqtt'])
      assert.equal(sockets[before]!.binaryType, 'arraybuffer')
      await room.leave()
    }
    assert.equal(
      seen.size,
      defaultRelayUrls.length,
      'appId-derived selection should distribute load across all default brokers'
    )

    // Same appId picks the exact same 2 brokers.
    const aStart = sockets.length
    const r1 = joinRoom(
      {
        appId: 'mqtt-deterministic-app',
        relayConfig: {warnOnRelayFailure: false},
        rtcPolyfill
      },
      'room'
    )
    const firstPair = sockets.slice(aStart).map(s => s.url)
    await r1.leave()

    const bStart = sockets.length
    const r2 = joinRoom(
      {
        appId: 'mqtt-deterministic-app',
        relayConfig: {warnOnRelayFailure: false},
        rtcPolyfill
      },
      'room'
    )
    const secondPair = sockets.slice(bStart).map(s => s.url)
    await r2.leave()
    assert.deepEqual(firstPair, secondPair)
  } finally {
    await Promise.all(rooms.map(r => r.leave().catch(() => {})))
    restore()
  }
})

void test('MQTT 5 sends 1 WS frame per packet, high-entropy clientId, No Local, topic aliases, 2-msg burst, and clean DISCONNECT', async () => {
  const broker = await startMockBroker({
    onConnect: () => ({action: 'accept', topicAliasMaximum: 16})
  })
  const room = joinRoom(
    {
      appId: `mqtt-v5-wire-${Date.now()}`,
      relayConfig: {urls: [broker.url], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )

  try {
    await waitFor(() => broker.publishes.length >= 2, 3_000)
    await wait(1_200)

    assert.ok(getRelaySockets()[broker.url], 'getRelaySockets exposes socket')
    assert.equal(
      broker.wsFrameCount,
      broker.mqttPacketCount,
      'each MQTT packet should be sent as a single WebSocket frame'
    )

    assert.equal(broker.connects.length, 1)
    const conn = broker.connects[0]!
    assert.equal(conn.protocolVersion, 5)
    assert.match(conn.clientId, /^[0-9A-Za-z]{16}$/)
    assert.equal(conn.topicAliasMaximum, 64)
    assert.equal(conn.maximumPacketSize, maxInboundPacketBytes)

    assert.equal(broker.subscribes.length, 1)
    assert.equal(broker.subscribes[0]!.filters.length, 2)
    for (const f of broker.subscribes[0]!.filters) {
      assert.equal(f.options & 0x04, 0x04, 'SUBSCRIBE must set No Local (nl)')
    }

    assert.equal(
      broker.publishes.length,
      2,
      'startup burst should stop after initial announce + 1 retry'
    )
    const [first, second] = broker.publishes
    assert.ok(first!.rawTopic.length > 0)
    assert.equal(typeof first!.topicAlias, 'number')
    assert.equal(
      second!.rawTopic,
      '',
      'second publish to rootTopic should omit topic string via topic alias'
    )
    assert.equal(second!.topicAlias, first!.topicAlias)
    assert.equal(second!.resolvedTopic, first!.rawTopic)

    await room.leave()
    await waitFor(() => broker.disconnects.length === 1, 2_000)
    assert.equal(getRelaySockets()[broker.url], undefined)
  } finally {
    await room.leave().catch(() => {})
    await broker.close()
  }
})

void test('MQTT strips URL credentials into CONNECT and retires unsupported URL schemes', async () => {
  const broker = await startMockBroker()
  const authUrl = `ws://alice:p%40ss@127.0.0.1:${broker.port}/mqtt`
  const room = joinRoom(
    {
      appId: `mqtt-auth-url-${Date.now()}`,
      relayConfig: {urls: [authUrl], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )
  try {
    await waitFor(() => broker.connects.length === 1, 3_000)
    assert.equal(broker.connects[0]!.username, 'alice')
    assert.equal(broker.connects[0]!.password, 'p@ss')
    assert.equal(getRelaySockets()[authUrl]?.url.includes('alice'), false)
  } finally {
    await room.leave()
    await broker.close()
  }

  const badErrors: RoomError[] = []
  const badRoom = joinRoom(
    {
      appId: `mqtt-bad-scheme-${Date.now()}`,
      relayConfig: {
        urls: ['mqtt://127.0.0.1:1883'],
        warnOnRelayFailure: false
      },
      rtcPolyfill
    },
    'room'
  )
  badRoom.onError(err => badErrors.push(err))
  try {
    await waitFor(() => badErrors.length === 1, 2_000)
    assert.equal(badErrors[0]!.code, 'relay-failed')
    assert.match(badErrors[0]!.message, /unsupported MQTT URL protocol/)
  } finally {
    await badRoom.leave()
  }
})

for (const reject of [
  {label: 'MQTT 3.1.1 CONNACK rc=1', code: 1, v4: true},
  {label: 'MQTT 5 CONNACK rc=132', code: 132, v4: false}
]) {
  void test(`MQTT falls back to 3.1.1 immediately on ${reject.label} and caches it`, async () => {
    const broker = await startMockBroker({
      onConnect: rec =>
        rec.protocolVersion === 5
          ? {action: 'reject', code: reject.code, v4: reject.v4}
          : {action: 'accept'}
    })
    const errors: RoomError[] = []
    const cfg = {
      appId: `mqtt-v4-fallback-${reject.code}-${Date.now()}`,
      relayConfig: {urls: [broker.url], warnOnRelayFailure: false},
      rtcPolyfill
    }
    const room = joinRoom(cfg, 'room-1')
    room.onError(err => errors.push(err))

    try {
      await waitFor(() => broker.publishes.length >= 1, 3_000)
      assert.deepEqual(
        broker.connects.map(c => c.protocolVersion),
        [5, 4]
      )
      assert.deepEqual(errors, [], 'fallback must not emit relay-failed')
      assert.equal(broker.subscribes[0]!.filters[0]!.options, 0)
      await room.leave()

      // Subsequent session to the same URL skips the v5 probe.
      const room2 = joinRoom(cfg, 'room-2')
      try {
        await waitFor(() => broker.connects.length === 3, 3_000)
        assert.equal(broker.connects[2]!.protocolVersion, 4)
      } finally {
        await room2.leave()
      }
    } finally {
      await room.leave().catch(() => {})
      await broker.close()
    }
  })
}

void test('MQTT batches UNSUBSCRIBE for multi-room leave and skips offline/last-room UNSUBSCRIBE', async () => {
  const broker = await startMockBroker()
  const cfg = {
    appId: `mqtt-unsub-${Date.now()}`,
    relayConfig: {urls: [broker.url], warnOnRelayFailure: false},
    rtcPolyfill
  }
  const roomA = joinRoom(cfg, 'room-a')
  const roomB = joinRoom(cfg, 'room-b')
  const roomC = joinRoom(cfg, 'room-c')

  try {
    await waitFor(
      () =>
        broker.subscribes.reduce((sum, s) => sum + s.filters.length, 0) === 6,
      3_000
    )

    // Leaving 1 of 3 rooms while connected sends 1 batched UNSUBSCRIBE (2 topics).
    await roomA.leave()
    await waitFor(() => broker.unsubscribes.length === 1, 2_000)
    await wait(50)
    assert.equal(broker.unsubscribes.length, 1)
    assert.equal(broker.unsubscribes[0]!.topics.length, 2)

    // Leaving roomB while disconnected must NOT replay stale UNSUBSCRIBEs on reconnect.
    setRelayConnectivity('offline')
    await wait(30)
    await roomB.leave()
    const unsubsBeforeReconnect = broker.unsubscribes.length
    setRelayConnectivity('online')

    await waitFor(() => broker.subscribes.some(s => s.connId === 2), 3_000)
    await wait(50)
    assert.equal(broker.unsubscribes.length, unsubsBeforeReconnect)
    const resub = broker.subscribes.find(s => s.connId === 2)!
    assert.equal(
      resub.filters.length,
      2,
      'only remaining roomC should be resubscribed'
    )

    // Leaving the last room closes cleanly without sending UNSUBSCRIBE.
    await roomC.leave()
    await wait(50)
    assert.equal(broker.unsubscribes.length, unsubsBeforeReconnect)
  } finally {
    setRelayConnectivity('auto')
    await Promise.all([
      roomA.leave().catch(() => {}),
      roomB.leave().catch(() => {}),
      roomC.leave().catch(() => {})
    ])
    await broker.close()
  }
})

void test('MQTT suppresses announces on failed SUBACK, retries transient failures, and handles partial SUBACK', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const {sockets, restore} = installMockWebSocket()
  const room = joinRoom(
    {
      appId: 'mqtt-suback-partial',
      relayConfig: {
        urls: [`wss://mqtt-suback-${Math.random()}.test`],
        warnOnRelayFailure: false
      },
      rtcPolyfill
    },
    'room'
  )

  try {
    const sock = sockets[0]!
    let attempt = 0
    sock.onSubscribe = (rec, reply) => {
      attempt++
      // selfTopic (index 0) fails transiently with 0x80; rootTopic (index 1) succeeds.
      queueMicrotask(() =>
        reply(attempt === 1 ? [0x80, 0x00] : rec.filters.map(() => 0))
      )
    }

    sock.open()
    await waitForMock(() => sock.subscribes.length === 1)
    assert.equal(sock.subscribes.length, 1)
    assert.equal(sock.subscribes[0]!.filters.length, 2)
    assert.equal(sock.publishes.length, 0)

    // Warmup tick must also stay silent.
    t.mock.timers.tick(600)
    await flushAsync()
    assert.equal(sock.publishes.length, 0)

    // Retry fires at 5_333ms for ONLY the failed selfTopic, then replays announce.
    t.mock.timers.tick(5_000)
    await flushAsync()
    assert.equal(sock.subscribes.length, 2)
    assert.equal(sock.subscribes[1]!.filters.length, 1)
    assert.equal(sock.publishes.length, 1)
  } finally {
    await room.leave()
    restore()
  }
})

void test('MQTT does not publish between reconnect CONNACK and SUBACK and replays once after SUBACK', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const realRandom = Math.random
  Math.random = () => 0.5
  const {sockets, restore} = installMockWebSocket()
  const room = joinRoom(
    {
      appId: 'mqtt-resub-window',
      relayConfig: {
        urls: [`wss://mqtt-resub-window-${Math.random()}.test`],
        warnOnRelayFailure: false
      },
      rtcPolyfill
    },
    'room'
  )

  try {
    sockets[0]!.open()
    await waitForMock(() => sockets[0]!.publishes.length === 1)
    assert.equal(sockets[0]!.publishes.length, 1)

    sockets[0]!.drop()
    t.mock.timers.tick(2_000)
    await flushAsync()
    assert.equal(sockets.length, 2)

    let releaseSuback!: () => void
    sockets[1]!.onSubscribe = (rec, reply) => {
      releaseSuback = () => reply(rec.filters.map(() => 0))
    }
    sockets[1]!.open({serverKeepAlive: 0})
    await flushAsync()
    assert.equal(sockets[1]!.subscribes.length, 1)

    t.mock.timers.tick(65_000)
    await flushAsync()
    assert.equal(sockets[1]!.publishes.length, 0)

    releaseSuback()
    await flushAsync()
    assert.equal(sockets[1]!.publishes.length, 1)
  } finally {
    Math.random = realRandom
    await room.leave()
    restore()
  }
})

void test('MQTT retires on terminal SUBACK 135, rejects SUBACK 143, and cools down on SUBACK 151', async t => {
  const authBroker = await startMockBroker({
    onSubscribe: (rec, _sock, reply) => reply(rec.filters.map(() => 135))
  })
  const authErrors: RoomError[] = []
  const authRoom = joinRoom(
    {
      appId: `mqtt-suback-135-${Date.now()}`,
      relayConfig: {urls: [authBroker.url], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )
  authRoom.onError(err => authErrors.push(err))
  try {
    await waitFor(() => authErrors.length === 1, 3_000)
    assert.equal(authErrors[0]!.code, 'relay-failed')
    await waitFor(() => authBroker.sockets[0]!.readyState === WebSocket.CLOSED)
    assert.equal(authBroker.publishes.length, 0)
    assert.equal(authBroker.connects.length, 1)
  } finally {
    await authRoom.leave()
    await authBroker.close()
  }

  const invalidBroker = await startMockBroker({
    onSubscribe: (rec, _sock, reply) => reply(rec.filters.map(() => 143))
  })
  const invalidErrors: RoomError[] = []
  const invalidRoom = joinRoom(
    {
      appId: `mqtt-suback-143-${Date.now()}`,
      relayConfig: {urls: [invalidBroker.url], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )
  invalidRoom.onError(err => invalidErrors.push(err))
  try {
    await waitFor(() => invalidErrors.length === 1, 3_000)
    assert.equal(invalidErrors[0]!.code, 'relay-failed')
    assert.equal(invalidBroker.publishes.length, 0)
  } finally {
    await invalidRoom.leave()
    await invalidBroker.close()
  }

  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const {sockets, restore} = installMockWebSocket()
  const quotaRoom = joinRoom(
    {
      appId: 'mqtt-suback-151',
      relayConfig: {
        urls: [`wss://mqtt-quota-${Math.random()}.test`],
        warnOnRelayFailure: false
      },
      rtcPolyfill
    },
    'room'
  )
  try {
    const sock = sockets[0]!
    let calls = 0
    sock.onSubscribe = (rec, reply) => {
      calls++
      queueMicrotask(() =>
        reply(rec.filters.map(() => (calls === 1 ? 151 : 0)))
      )
    }
    sock.open({serverKeepAlive: 0})
    await waitForMock(() => sock.subscribes.length === 1)
    assert.equal(sock.subscribes.length, 1)

    t.mock.timers.tick(59_000)
    await flushAsync()
    assert.equal(sock.subscribes.length, 1)
    assert.equal(sock.publishes.length, 0)

    t.mock.timers.tick(2_000)
    await flushAsync()
    assert.equal(sock.subscribes.length, 2)
    assert.equal(sock.publishes.length, 1)
  } finally {
    await quotaRoom.leave()
    restore()
  }
})

void test('MQTT uses jittered exponential backoff with flap protection, wake-on-join, and offline hold', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const realRandom = Math.random
  Math.random = () => 1
  const {sockets, restore} = installMockWebSocket()
  const cfg = {
    appId: 'mqtt-backoff-app',
    relayConfig: {
      urls: [`wss://mqtt-backoff-${Math.random()}.test`],
      warnOnRelayFailure: false
    },
    rtcPolyfill
  }

  const roomA = joinRoom(cfg, 'room-a')
  let roomB: typeof roomA | undefined
  let roomOffline: typeof roomA | undefined

  try {
    assert.equal(sockets.length, 1)

    const expected = [3_333, 6_666, 13_332, 26_664, 53_328, 60_000]
    for (const delay of expected) {
      const before: number = sockets.length
      sockets.at(-1)!.drop()
      t.mock.timers.tick(delay - 1)
      await flushAsync(2)
      assert.equal(sockets.length, before, `must not reconnect before ${delay}`)
      t.mock.timers.tick(1)
      await flushAsync(2)
      assert.equal(sockets.length, before + 1, `must reconnect at ${delay}`)
    }

    // Joining a second room wakes a sleeping backoff-wait session immediately.
    sockets.at(-1)!.drop()
    const beforeWake = sockets.length
    const roomBErrors: RoomError[] = []
    roomB = joinRoom(cfg, 'room-b')
    roomB.onError(err => roomBErrors.push(err))
    assert.equal(sockets.length, beforeWake + 1)
    sockets.at(-1)!.drop()
    await flushAsync()
    assert.equal(
      roomBErrors.some(e => e.code === 'relay-failed'),
      true
    )

    t.mock.timers.tick(3_333)
    await flushAsync(2)
    assert.equal(sockets.length, beforeWake + 2)

    // Short-lived connection (<10s) must NOT reset backoff (next delay is 6_666).
    sockets.at(-1)!.open()
    t.mock.timers.tick(500)
    sockets.at(-1)!.drop()
    const beforeFlap = sockets.length
    t.mock.timers.tick(6_665)
    await flushAsync(2)
    assert.equal(sockets.length, beforeFlap)
    t.mock.timers.tick(1)
    await flushAsync(2)
    assert.equal(sockets.length, beforeFlap + 1)

    // Stable connection (>=10s) resets backoff back to 3_333.
    sockets.at(-1)!.open()
    t.mock.timers.tick(10_000)
    sockets.at(-1)!.drop()
    const beforeStable = sockets.length
    t.mock.timers.tick(3_333)
    await flushAsync(2)
    assert.equal(sockets.length, beforeStable + 1)

    // setRelayConnectivity('offline') sends clean DISCONNECT, closes, and holds new joins.
    const active = sockets.at(-1)!
    active.open()
    setRelayConnectivity('offline')
    assert.equal(active.closed, true)
    assert.equal(active.disconnects, 1)
    const countOffline = sockets.length
    const offlineErrors: RoomError[] = []
    roomOffline = joinRoom(
      {
        appId: 'mqtt-offline-new',
        relayConfig: {
          urls: [`wss://mqtt-offline-${Math.random()}.test`],
          warnOnRelayFailure: false
        },
        rtcPolyfill
      },
      'room'
    )
    roomOffline.onError(err => offlineErrors.push(err))
    t.mock.timers.tick(120_000)
    await flushAsync()
    assert.equal(sockets.length, countOffline)
    assert.deepEqual(offlineErrors, [])

    setRelayConnectivity('online')
    assert.equal(sockets.length, countOffline + 2)
  } finally {
    Math.random = realRandom
    setRelayConnectivity('auto')
    await Promise.all([
      roomA.leave().catch(() => {}),
      roomB?.leave().catch(() => {}),
      roomOffline?.leave().catch(() => {})
    ])
    restore()
  }
})

void test('MQTT handles keepalive, serverKeepAlive, CONNACK timeout, and protocol errors', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const realRandom = Math.random
  Math.random = () => 1
  const {sockets, restore} = installMockWebSocket()
  const room = joinRoom(
    {
      appId: 'mqtt-keepalive-app',
      relayConfig: {
        urls: [`wss://mqtt-ka-${Math.random()}.test`],
        warnOnRelayFailure: false
      },
      rtcPolyfill
    },
    'room'
  )

  try {
    // 1. CONNACK timeout at 30s closes and schedules reconnect.
    const s0 = sockets[0]!
    t.mock.timers.tick(29_999)
    assert.equal(s0.closed, false)
    t.mock.timers.tick(1)
    assert.equal(s0.closed, true)
    t.mock.timers.tick(3_333)
    assert.equal(sockets.length, 2)

    // 2. serverKeepAlive=20s sends PINGREQ at 20s, resets on PINGRESP, and
    // times out at +10s (1.5x) when PINGRESP is missing.
    const s1 = sockets[1]!
    s1.open({serverKeepAlive: 20})
    await waitForMock(() => s1.publishes.length === 1)
    t.mock.timers.tick(19_999)
    assert.equal(s1.pings, 0)
    t.mock.timers.tick(1)
    assert.equal(s1.pings, 1)
    s1.deliver(Uint8Array.from([0xd0, 0x00])) // PINGRESP
    t.mock.timers.tick(20_000)
    assert.equal(s1.pings, 2)
    t.mock.timers.tick(9_999)
    assert.equal(s1.closed, false)
    t.mock.timers.tick(1)
    assert.equal(s1.closed, true)

    // 3. Protocol errors cleanly close and reconnect:
    const badCases: Array<(s: MockMqttWebSocket) => void> = [
      // Non-CONNACK first packet
      s => {
        s.readyState = 1
        s.onopen?.()
        s.deliver(Uint8Array.from([0xd0, 0x00]))
      },
      // Duplicate CONNACK
      s => {
        s.open()
        s.deliver(encodeConnackV5(0))
      },
      // Out-of-range inbound topic alias (65 > 64)
      s => {
        s.open()
        s.deliver(encodePublish(5, 't', 'x', 65))
      },
      // Unregistered inbound topic alias
      s => {
        s.open()
        s.deliver(encodePublish(5, '', 'x', 3))
      },
      // Empty topic without alias
      s => {
        s.open()
        s.deliver(encodePublish(5, '', 'x'))
      },
      // Non-binary WebSocket frame
      s => {
        s.open()
        s.deliver('not-binary')
      },
      // Malformed MQTT packet
      s => {
        s.open()
        s.deliver(Uint8Array.from([0xd0, 0x01, 0x00]))
      },
      // SUBACK grant count mismatch
      s => {
        s.autoSuback = false
        s.onSubscribe = (rec, reply) => reply([0]) // expects 2 grants
        s.open()
      }
    ]
    for (const trigger of badCases) {
      t.mock.timers.tick(60_000)
      await flushAsync(2)
      const cur = sockets.at(-1)!
      assert.equal(cur.closed, false)
      trigger(cur)
      await flushAsync(2)
      assert.equal(cur.closed, true)
    }

    // 4. serverKeepAlive=0 disables PINGREQ entirely.
    t.mock.timers.tick(60_000)
    const sNoKa = sockets.at(-1)!
    sNoKa.open({serverKeepAlive: 0})
    await flushAsync()
    t.mock.timers.tick(300_000)
    assert.equal(sNoKa.pings, 0)
    assert.equal(sNoKa.closed, false)
  } finally {
    Math.random = realRandom
    await room.leave()
    restore()
  }
})

void test('MQTT evicts outbound topic aliases LRU and respects server maximumPacketSize', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const {sockets, restore} = installMockWebSocket()
  const cfg = {
    appId: 'mqtt-alias-lru',
    relayConfig: {
      urls: [`wss://mqtt-lru-${Math.random()}.test`],
      warnOnRelayFailure: false
    },
    rtcPolyfill
  }
  const r1 = joinRoom(cfg, 'r1')
  const r2 = joinRoom(cfg, 'r2')
  let rSmall: typeof r1 | undefined

  try {
    const sock = sockets[0]!
    sock.open({topicAliasMaximum: 1, serverKeepAlive: 0})
    await waitForMock(() => sock.publishes.length === 2)
    assert.equal(sock.publishes.length, 2)
    // Both rooms bind alias 1 with their full topic (r2 evicts r1).
    assert.equal(sock.publishes[0]!.topicAlias, 1)
    assert.ok(sock.publishes[0]!.rawTopic.length > 0)
    assert.equal(sock.publishes[1]!.topicAlias, 1)
    assert.ok(sock.publishes[1]!.rawTopic.length > 0)
    assert.notEqual(sock.publishes[0]!.rawTopic, sock.publishes[1]!.rawTopic)

    // On the 533ms retry, r1 was evicted so it MUST re-send its full topic with alias 1.
    t.mock.timers.tick(533)
    await flushAsync()
    assert.equal(sock.publishes.length, 4)
    assert.equal(sock.publishes[2]!.rawTopic, sock.publishes[0]!.rawTopic)
    assert.equal(sock.publishes[2]!.topicAlias, 1)
    assert.equal(sock.publishes[3]!.rawTopic, sock.publishes[1]!.rawTopic)
    assert.equal(sock.publishes[3]!.topicAlias, 1)

    // Tiny server maximumPacketSize drops oversized subscribe/publish without crashing.
    const errMock = t.mock.method(console, 'error', () => {})
    const smallStart = sockets.length
    rSmall = joinRoom(
      {
        appId: 'mqtt-max-pkt',
        relayConfig: {
          urls: [`wss://mqtt-maxpkt-${Math.random()}.test`],
          warnOnRelayFailure: true
        },
        rtcPolyfill
      },
      'r'
    )
    try {
      const smallSock = sockets[smallStart]!
      smallSock.open({maximumPacketSize: 16, serverKeepAlive: 0})
      await waitForMock(() =>
        errMock.mock.calls.some(call =>
          String(call.arguments[0]).includes('MQTT packet too large')
        )
      )
      assert.equal(smallSock.subscribes.length, 0)
      assert.equal(smallSock.publishes.length, 0)
      assert.equal(smallSock.closed, false)
    } finally {
      errMock.mock.restore()
    }
  } finally {
    await Promise.all([
      r1.leave().catch(() => {}),
      r2.leave().catch(() => {}),
      rSmall?.leave().catch(() => {})
    ])
    restore()
  }
})

void test('MQTT handles CONNACK and DISCONNECT cooldown and terminal retirement', async t => {
  t.mock.timers.enable({apis: ['setTimeout', 'Date']})
  const realRandom = Math.random
  Math.random = () => 0.1
  const {sockets, restore} = installMockWebSocket()

  const cfg = {
    appId: 'mqtt-rate-app',
    relayConfig: {
      urls: [`wss://mqtt-rate-${Math.random()}.test`],
      warnOnRelayFailure: false
    },
    rtcPolyfill
  }
  const room1 = joinRoom(cfg, 'r1')
  let room2: typeof room1 | undefined
  try {
    sockets[0]!.open()
    await waitForMock(() => sockets[0]!.publishes.length === 1)
    sockets[0]!.deliver(encodeDisconnectV5(150))
    assert.equal(sockets[0]!.closed, true)

    // Early joinRoom and setRelayConnectivity('online') must respect cooldown.
    const r2Errors: RoomError[] = []
    room2 = joinRoom(cfg, 'r2')
    room2.onError(err => r2Errors.push(err))
    setRelayConnectivity('online')
    await flushAsync()
    assert.equal(sockets.length, 1)
    assert.equal(
      r2Errors.some(e => e.code === 'relay-failed'),
      true
    )

    t.mock.timers.tick(59_999)
    await flushAsync(2)
    assert.equal(sockets.length, 1)
    t.mock.timers.tick(1)
    await flushAsync(2)
    assert.equal(sockets.length, 2)

    // Kicked again right away during probation -> 120s cooldown.
    sockets[1]!.open()
    t.mock.timers.tick(100)
    sockets[1]!.deliver(encodeDisconnectV5(137))
    t.mock.timers.tick(119_999)
    await flushAsync(2)
    assert.equal(sockets.length, 2)
    t.mock.timers.tick(1)
    await flushAsync(2)
    assert.equal(sockets.length, 3)

    // Terminal CONNACK 135 retires and evicts; a new joinRoom gets a fresh socket.
    // Open sockets[2] first so its 30s CONNACK timeout doesn't fire during the 120s tick.
    sockets[2]!.open({serverKeepAlive: 0})
    const termUrl = `wss://mqtt-term-${Math.random()}.test`
    const termErrors: RoomError[] = []
    const termStart = sockets.length
    const termRoom = joinRoom(
      {
        appId: 'mqtt-term-app',
        relayConfig: {urls: [termUrl], warnOnRelayFailure: false},
        rtcPolyfill
      },
      't1'
    )
    termRoom.onError(err => termErrors.push(err))
    sockets[termStart]!.readyState = 1
    sockets[termStart]!.onopen?.()
    sockets[termStart]!.deliver(encodeConnackV5(135))
    await flushAsync()
    assert.equal(
      termErrors.some(e => e.code === 'relay-failed'),
      true
    )
    t.mock.timers.tick(120_000)
    await flushAsync(2)
    assert.equal(sockets.length, termStart + 1, 'retired broker must not retry')

    const freshRoom = joinRoom(
      {
        appId: 'mqtt-term-app',
        relayConfig: {urls: [termUrl], warnOnRelayFailure: false},
        rtcPolyfill
      },
      't2'
    )
    assert.equal(sockets.length, termStart + 2)
    await Promise.all([termRoom.leave(), freshRoom.leave()])

    // Transient CONNACK 3 (Server unavailable) retries with backoff.
    const unavailStart = sockets.length
    const unavailRoom = joinRoom(
      {
        appId: 'mqtt-unavail-app',
        relayConfig: {
          urls: [`wss://mqtt-unavail-${Math.random()}.test`],
          warnOnRelayFailure: false
        },
        rtcPolyfill
      },
      'u1'
    )
    sockets[unavailStart]!.readyState = 1
    sockets[unavailStart]!.onopen?.()
    sockets[unavailStart]!.deliver(Uint8Array.from([0x20, 0x02, 0x00, 0x03]))
    t.mock.timers.tick(400)
    await flushAsync(2)
    assert.equal(sockets.length, unavailStart + 2)
    await unavailRoom.leave()
  } finally {
    Math.random = realRandom
    setRelayConnectivity('auto')
    await Promise.all([
      room1.leave().catch(() => {}),
      room2?.leave().catch(() => {})
    ])
    restore()
  }
})

void test('MQTT retires on real-wire DISCONNECT 135 and CONNACK 138 without reconnecting', async () => {
  const broker = await startMockBroker()
  const room = joinRoom(
    {
      appId: `mqtt-disconnect-135-${Date.now()}`,
      relayConfig: {urls: [broker.url], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )

  try {
    await waitFor(() => broker.publishes.length >= 1, 3_000)
    broker.sockets[0]!.send(encodeDisconnectV5(135))
    await waitFor(() => broker.sockets[0]!.readyState === WebSocket.CLOSED)
    const pubsAtDrop = broker.publishes.length
    await wait(700)
    assert.equal(broker.connects.length, 1)
    assert.equal(broker.publishes.length, pubsAtDrop)
  } finally {
    await room.leave()
    await broker.close()
  }

  const bannedBroker = await startMockBroker({
    onConnect: () => ({action: 'reject', code: 138})
  })
  const bannedErrors: RoomError[] = []
  const bannedRoom = joinRoom(
    {
      appId: `mqtt-connack-138-${Date.now()}`,
      relayConfig: {urls: [bannedBroker.url], warnOnRelayFailure: false},
      rtcPolyfill
    },
    'room'
  )
  bannedRoom.onError(err => bannedErrors.push(err))
  try {
    await waitFor(() => bannedErrors.length === 1, 3_000)
    assert.equal(bannedErrors[0]!.code, 'relay-failed')
    await wait(200)
    assert.equal(bannedBroker.connects.length, 1)
  } finally {
    await bannedRoom.leave()
    await bannedBroker.close()
  }
})

void test('MQTT 5 peers connect end-to-end with No Local and bidirectional topic aliases', async () => {
  const broker = await startMockBroker({
    onConnect: () => ({action: 'accept', topicAliasMaximum: 8}),
    routePublishes: true,
    useInboundTopicAliases: true
  })
  const peerBSpec = '../../packages/mqtt/src/index.ts?mqttPeerB'
  const {joinRoom: joinRoomB} = (await import(peerBSpec)) as {
    joinRoom: typeof joinRoom
  }
  const cfg = {
    appId: `mqtt-e2e-v5-${Date.now()}`,
    rtcConfig: {iceServers: []},
    relayConfig: {urls: [broker.url], warnOnRelayFailure: false},
    rtcPolyfill: WeriftRTCPeerConnection as unknown as typeof RTCPeerConnection
  }
  const roomA = joinRoom(cfg, 'room')
  const roomB = joinRoomB(cfg, 'room')

  try {
    const pingA = roomA.makeAction<string>('ping')
    const pingB = roomB.makeAction<string>('ping')
    const received: string[] = []
    pingB.onMessage(msg => received.push(msg))
    roomA.onPeerJoin(({peerId}) => {
      void pingA.send('hello-mqtt5', {target: peerId})
    })
    await waitFor(() => received.includes('hello-mqtt5'), 8_000)
    assert.deepEqual(received, ['hello-mqtt5'])
  } finally {
    await Promise.all([roomA.leave(), roomB.leave()])
    await broker.close()
  }
})
