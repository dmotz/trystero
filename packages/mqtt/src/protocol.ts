import {encodeBytes, mkErr} from '@trystero-p2p/core'

export type MqttVersion = 4 | 5

export type BrokerEndpoint = {
  readonly url: string
  readonly username?: string
  readonly password?: string
}

export type ConnectOptions = {
  readonly version: MqttVersion
  readonly clientId: string
  readonly keepalive: number
  readonly username?: string
  readonly password?: string
  readonly topicAliasMaximum?: number
  readonly maximumPacketSize?: number
}

export type MqttInboundPacket =
  | {
      readonly type: 'connack'
      readonly code: number
      readonly serverKeepAlive?: number
      readonly topicAliasMaximum?: number
      readonly maximumPacketSize?: number
    }
  | {
      readonly type: 'publish'
      readonly topic: string
      readonly payload: string
      readonly topicAlias?: number
    }
  | {
      readonly type: 'suback'
      readonly packetId: number
      readonly granted: number[]
    }
  | {readonly type: 'unsuback'; readonly packetId: number}
  | {readonly type: 'pingresp'}
  | {readonly type: 'disconnect'; readonly code: number}

type ParsedProps = {
  serverKeepAlive?: number
  topicAliasMaximum?: number
  topicAlias?: number
  maximumPacketSize?: number
}

export const maxInboundPacketBytes: number = 256 * 1024
export const pingReqPacket: Uint8Array<ArrayBuffer> =
  /*@__PURE__*/ new Uint8Array([0xc0, 0x00])
export const disconnectPacket: Uint8Array<ArrayBuffer> =
  /*@__PURE__*/ new Uint8Array([0xe0, 0x00])

const protocolName = /*@__PURE__*/ new Uint8Array([
  0, 4, 0x4d, 0x51, 0x54, 0x54
])
const decoder = /*@__PURE__*/ new TextDecoder()

const malformedErr = (): Error => mkErr('malformed MQTT packet')
const tooLargeErr = (): Error => mkErr('MQTT packet too large')

const need = (pos: number, count: number, end: number): void => {
  if (pos + count > end) {
    throw malformedErr()
  }
}

const readU16 = (buf: Uint8Array, pos: number): number =>
  (buf[pos]! << 8) | buf[pos + 1]!

const readU32 = (buf: Uint8Array, pos: number): number =>
  ((buf[pos]! << 24) |
    (buf[pos + 1]! << 16) |
    (buf[pos + 2]! << 8) |
    buf[pos + 3]!) >>>
  0

const writeU16 = (out: Uint8Array, pos: number, val: number): number => {
  out[pos] = (val >>> 8) & 0xff
  out[pos + 1] = val & 0xff
  return pos + 2
}

const writeU32 = (out: Uint8Array, pos: number, val: number): number => {
  out[pos] = (val >>> 24) & 0xff
  out[pos + 1] = (val >>> 16) & 0xff
  out[pos + 2] = (val >>> 8) & 0xff
  out[pos + 3] = val & 0xff
  return pos + 4
}

const writePrefixed = (
  out: Uint8Array,
  pos: number,
  bytes: Uint8Array
): number => {
  if (bytes.byteLength > 0xffff) {
    throw mkErr('MQTT string too long')
  }
  const next = writeU16(out, pos, bytes.byteLength)
  out.set(bytes, next)
  return next + bytes.byteLength
}

const allocPacket = (
  header: number,
  bodyLen: number
): readonly [Uint8Array<ArrayBuffer>, number] => {
  if (bodyLen > 0x0fff_ffff) {
    throw tooLargeErr()
  }
  let vbiLen = 1
  for (let n = bodyLen; n >= 0x80; n >>>= 7) {
    vbiLen++
  }
  const out = new Uint8Array(1 + vbiLen + bodyLen)
  out[0] = header
  let pos = 1
  let n = bodyLen
  do {
    let byte = n & 0x7f
    n >>>= 7
    if (n > 0) {
      byte |= 0x80
    }
    out[pos++] = byte
  } while (n > 0)
  return [out, pos]
}

const readVarInt = (
  buf: Uint8Array,
  start: number,
  end: number
): readonly [value: number, next: number] | null => {
  let value = 0
  let shift = 0
  for (let i = 0; i < 4; i++) {
    const idx = start + i
    if (idx >= end) {
      return null
    }
    const byte = buf[idx]!
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      if (i > 0 && byte === 0) {
        throw malformedErr()
      }
      return [value, idx + 1]
    }
    shift += 7
  }
  throw malformedErr()
}

const skipPrefixed = (buf: Uint8Array, pos: number, end: number): number => {
  need(pos, 2, end)
  const next = pos + 2 + readU16(buf, pos)
  if (next > end) {
    throw malformedErr()
  }
  return next
}

const skipProperties = (buf: Uint8Array, pos: number, end: number): number => {
  const parsed = readVarInt(buf, pos, end)
  if (!parsed) {
    throw malformedErr()
  }
  const next = parsed[1] + parsed[0]
  if (next > end) {
    throw malformedErr()
  }
  return next
}

const setOnce = <K extends keyof ParsedProps>(
  props: ParsedProps,
  key: K,
  value: number
): void => {
  if (props[key] !== undefined) {
    throw malformedErr()
  }
  props[key] = value
}

// MQTT 5.0 properties are not self-describing TLV; Table 2-4 maps all 27 IDs
// to their wire types so we can skip unused properties safely.
const readProperties = (
  buf: Uint8Array,
  pos: number,
  end: number
): readonly [ParsedProps, number] => {
  const lenParsed = readVarInt(buf, pos, end)
  if (!lenParsed) {
    throw malformedErr()
  }
  let p = lenParsed[1]
  const propEnd = p + lenParsed[0]
  if (propEnd > end) {
    throw malformedErr()
  }
  const props: ParsedProps = {}
  while (p < propEnd) {
    const idParsed = readVarInt(buf, p, propEnd)
    if (!idParsed) {
      throw malformedErr()
    }
    const [id, afterId] = idParsed
    p = afterId
    switch (id) {
      case 1:
      case 23:
      case 25:
      case 36:
      case 37:
      case 40:
      case 41:
      case 42:
        need(p, 1, propEnd)
        p += 1
        break
      case 19:
      case 33:
      case 34:
      case 35: {
        need(p, 2, propEnd)
        const val = readU16(buf, p)
        if (id === 19) {
          setOnce(props, 'serverKeepAlive', val)
        } else if (id === 34) {
          setOnce(props, 'topicAliasMaximum', val)
        } else if (id === 35) {
          if (val === 0) {
            throw malformedErr()
          }
          setOnce(props, 'topicAlias', val)
        }
        p += 2
        break
      }
      case 2:
      case 17:
      case 24:
      case 39: {
        need(p, 4, propEnd)
        const val = readU32(buf, p)
        if (id === 39) {
          if (val === 0) {
            throw malformedErr()
          }
          setOnce(props, 'maximumPacketSize', val)
        }
        p += 4
        break
      }
      case 11: {
        const sub = readVarInt(buf, p, propEnd)
        if (!sub) {
          throw malformedErr()
        }
        p = sub[1]
        break
      }
      case 3:
      case 8:
      case 9:
      case 18:
      case 21:
      case 22:
      case 26:
      case 28:
      case 31:
        p = skipPrefixed(buf, p, propEnd)
        break
      case 38:
        p = skipPrefixed(buf, skipPrefixed(buf, p, propEnd), propEnd)
        break
      default:
        throw malformedErr()
    }
  }
  return [props, propEnd]
}

export const parseBrokerUrl = (rawUrl: string): BrokerEndpoint => {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw mkErr(`unsupported MQTT URL protocol: ${parsed.protocol}`)
  }
  if (!parsed.username && !parsed.password) {
    return {url: rawUrl}
  }
  const username = decodeURIComponent(parsed.username)
  const password = parsed.password
    ? decodeURIComponent(parsed.password)
    : undefined
  parsed.username = ''
  parsed.password = ''
  return {
    url: parsed.href,
    username,
    ...(password !== undefined ? {password} : {})
  }
}

export const encodeConnect = ({
  version,
  clientId,
  keepalive,
  username,
  password,
  topicAliasMaximum = 0,
  maximumPacketSize = 0
}: ConnectOptions): Uint8Array<ArrayBuffer> => {
  const idBytes = encodeBytes(clientId)
  const userBytes = username !== undefined ? encodeBytes(username) : undefined
  // MQTT 3.1.1 forbids setting the password flag without the username flag.
  const passBytes =
    password !== undefined && (version === 5 || userBytes !== undefined)
      ? encodeBytes(password)
      : undefined
  const flags = 0x02 | (userBytes ? 0x80 : 0) | (passBytes ? 0x40 : 0)
  const isV5 = version === 5
  const propLen = isV5
    ? (topicAliasMaximum > 0 ? 3 : 0) + (maximumPacketSize > 0 ? 5 : 0)
    : 0
  const bodyLen =
    10 +
    (isV5 ? 1 + propLen : 0) +
    2 +
    idBytes.byteLength +
    (userBytes ? 2 + userBytes.byteLength : 0) +
    (passBytes ? 2 + passBytes.byteLength : 0)

  const [out, start] = allocPacket(0x10, bodyLen)
  let pos = start
  out.set(protocolName, pos)
  pos += 6
  out[pos++] = version
  out[pos++] = flags
  pos = writeU16(out, pos, keepalive)
  if (isV5) {
    out[pos++] = propLen
    if (topicAliasMaximum > 0) {
      out[pos++] = 0x22
      pos = writeU16(out, pos, topicAliasMaximum)
    }
    if (maximumPacketSize > 0) {
      out[pos++] = 0x27
      pos = writeU32(out, pos, maximumPacketSize)
    }
  }
  pos = writePrefixed(out, pos, idBytes)
  if (userBytes) {
    pos = writePrefixed(out, pos, userBytes)
  }
  if (passBytes) {
    writePrefixed(out, pos, passBytes)
  }
  return out
}

const encodeTopicList = (
  header: number,
  version: MqttVersion,
  packetId: number,
  topics: readonly string[],
  optionByte?: number
): Uint8Array<ArrayBuffer> => {
  const encoded = topics.map(encodeBytes)
  const extra = optionByte !== undefined ? 1 : 0
  let bodyLen = 2 + (version === 5 ? 1 : 0)
  for (const bytes of encoded) {
    bodyLen += 2 + bytes.byteLength + extra
  }
  const [out, start] = allocPacket(header, bodyLen)
  let pos = writeU16(out, start, packetId)
  if (version === 5) {
    out[pos++] = 0
  }
  for (const bytes of encoded) {
    pos = writePrefixed(out, pos, bytes)
    if (optionByte !== undefined) {
      out[pos++] = optionByte
    }
  }
  return out
}

export const encodeSubscribe = (
  version: MqttVersion,
  packetId: number,
  topics: readonly string[],
  noLocal = false
): Uint8Array<ArrayBuffer> =>
  encodeTopicList(
    0x82,
    version,
    packetId,
    topics,
    version === 5 && noLocal ? 0x04 : 0x00
  )

export const encodeUnsubscribe = (
  version: MqttVersion,
  packetId: number,
  topics: readonly string[]
): Uint8Array<ArrayBuffer> => encodeTopicList(0xa2, version, packetId, topics)

export const encodePublish = (
  version: MqttVersion,
  topic: string,
  payload: string,
  topicAlias?: number
): Uint8Array<ArrayBuffer> => {
  const topicBytes = encodeBytes(topic)
  const payloadBytes = encodeBytes(payload)
  const isV5 = version === 5
  const hasAlias = isV5 && topicAlias !== undefined
  const bodyLen =
    2 +
    topicBytes.byteLength +
    (isV5 ? (hasAlias ? 4 : 1) : 0) +
    payloadBytes.byteLength
  const [out, start] = allocPacket(0x30, bodyLen)
  let pos = writePrefixed(out, start, topicBytes)
  if (isV5) {
    if (hasAlias) {
      out[pos++] = 3
      out[pos++] = 0x23
      pos = writeU16(out, pos, topicAlias)
    } else {
      out[pos++] = 0
    }
  }
  out.set(payloadBytes, pos)
  return out
}

const decodePacket = (
  version: MqttVersion,
  type: number,
  flags: number,
  buf: Uint8Array,
  start: number,
  end: number
): MqttInboundPacket => {
  let pos = start
  switch (type) {
    case 2: {
      // CONNACK
      if (flags !== 0) {
        throw malformedErr()
      }
      need(pos, 2, end)
      const ackFlags = buf[pos++]!
      if (ackFlags > 1) {
        throw malformedErr()
      }
      const code = buf[pos++]!
      if (version === 4) {
        if (pos !== end) {
          throw malformedErr()
        }
        return {type: 'connack', code}
      }
      // Allow 2-byte MQTT 3.1.1 refusal CONNACKs (e.g. rc=1) during v5 probing.
      if (pos === end) {
        if (code === 0) {
          throw malformedErr()
        }
        return {type: 'connack', code}
      }
      const [props, next] = readProperties(buf, pos, end)
      if (next !== end) {
        throw malformedErr()
      }
      return {
        type: 'connack',
        code,
        ...(props.serverKeepAlive !== undefined
          ? {serverKeepAlive: props.serverKeepAlive}
          : {}),
        ...(props.topicAliasMaximum !== undefined
          ? {topicAliasMaximum: props.topicAliasMaximum}
          : {}),
        ...(props.maximumPacketSize !== undefined
          ? {maximumPacketSize: props.maximumPacketSize}
          : {})
      }
    }
    case 3: {
      // PUBLISH (we only ever subscribe at QoS 0; DUP must be 0 for QoS 0)
      const qos = (flags >>> 1) & 0x03
      if (qos !== 0 || (flags & 0x08) !== 0) {
        throw malformedErr()
      }
      const afterTopic = skipPrefixed(buf, pos, end)
      const topic = decoder.decode(buf.subarray(pos + 2, afterTopic))
      pos = afterTopic
      let topicAlias: number | undefined
      if (version === 5) {
        const [props, next] = readProperties(buf, pos, end)
        topicAlias = props.topicAlias
        pos = next
      }
      return {
        type: 'publish',
        topic,
        payload: decoder.decode(buf.subarray(pos, end)),
        ...(topicAlias !== undefined ? {topicAlias} : {})
      }
    }
    case 9: {
      // SUBACK
      if (flags !== 0) {
        throw malformedErr()
      }
      need(pos, 2, end)
      const packetId = readU16(buf, pos)
      if (packetId === 0) {
        throw malformedErr()
      }
      pos += 2
      if (version === 5) {
        pos = skipProperties(buf, pos, end)
      }
      if (pos >= end) {
        throw malformedErr()
      }
      return {
        type: 'suback',
        packetId,
        granted: Array.from(buf.subarray(pos, end))
      }
    }
    case 11: {
      // UNSUBACK
      if (flags !== 0) {
        throw malformedErr()
      }
      need(pos, 2, end)
      const packetId = readU16(buf, pos)
      if (packetId === 0) {
        throw malformedErr()
      }
      pos += 2
      if (version === 4) {
        if (pos !== end) {
          throw malformedErr()
        }
      } else {
        skipProperties(buf, pos, end)
      }
      return {type: 'unsuback', packetId}
    }
    case 13:
      // PINGRESP
      if (flags !== 0 || pos !== end) {
        throw malformedErr()
      }
      return {type: 'pingresp'}
    case 14: {
      // DISCONNECT (server-initiated is MQTT 5.0 only)
      if (version !== 5 || flags !== 0) {
        throw malformedErr()
      }
      if (pos === end) {
        return {type: 'disconnect', code: 0}
      }
      const code = buf[pos++]!
      if (pos < end && skipProperties(buf, pos, end) !== end) {
        throw malformedErr()
      }
      return {type: 'disconnect', code}
    }
    default:
      throw malformedErr()
  }
}

export const createPacketDecoder = (
  version: MqttVersion,
  maxBytes = maxInboundPacketBytes
): ((
  chunk: Uint8Array,
  onPacket: (pkt: MqttInboundPacket) => boolean | void
) => void) => {
  let pending: Uint8Array | null = null

  return (chunk, onPacket) => {
    if (chunk.byteLength === 0) {
      return
    }
    if ((pending?.byteLength ?? 0) + chunk.byteLength > maxBytes * 2) {
      pending = null
      throw tooLargeErr()
    }
    let buf = chunk
    if (pending) {
      buf = new Uint8Array(pending.byteLength + chunk.byteLength)
      buf.set(pending, 0)
      buf.set(chunk, pending.byteLength)
      pending = null
    }
    try {
      let pos = 0
      while (pos < buf.byteLength) {
        const first = buf[pos]!
        const lenParsed = readVarInt(buf, pos + 1, buf.byteLength)
        if (!lenParsed) {
          break
        }
        const [remLen, bodyStart] = lenParsed
        const pktEnd = bodyStart + remLen
        if (pktEnd - pos > maxBytes) {
          throw tooLargeErr()
        }
        if (pktEnd > buf.byteLength) {
          break
        }
        const pkt = decodePacket(
          version,
          first >>> 4,
          first & 0x0f,
          buf,
          bodyStart,
          pktEnd
        )
        pos = pktEnd
        if (onPacket(pkt) === false) {
          pending = null
          return
        }
      }
      pending = pos < buf.byteLength ? buf.slice(pos) : null
    } catch (err) {
      pending = null
      throw err
    }
  }
}
