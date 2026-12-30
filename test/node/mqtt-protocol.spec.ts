import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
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
  type MqttInboundPacket,
  type MqttVersion
} from '../../packages/mqtt/src/protocol.ts'
import test from './test.ts'

const decodeAll = (
  version: MqttVersion,
  bytes: Uint8Array | number[],
  maxBytes = maxInboundPacketBytes
): MqttInboundPacket[] => {
  const out: MqttInboundPacket[] = []
  const decode = createPacketDecoder(version, maxBytes)
  decode(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes), pkt => {
    out.push(pkt)
  })
  return out
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.byteLength
  }
  return out
}

const encodeVarInt = (value: number): number[] => {
  const out: number[] = []
  let n = value
  do {
    let b = n & 0x7f
    n >>>= 7
    if (n > 0) {
      b |= 0x80
    }
    out.push(b)
  } while (n > 0)
  return out
}

const frame = (header: number, body: number[]): Uint8Array =>
  Uint8Array.from([header, ...encodeVarInt(body.length), ...body])

const strBytes = (s: string): number[] => {
  const raw = [...new TextEncoder().encode(s)]
  return [(raw.length >>> 8) & 0xff, raw.length & 0xff, ...raw]
}

void test('@trystero-p2p/mqtt declares zero external runtime dependencies', () => {
  const pkg = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, '../../packages/mqtt/package.json'),
      'utf8'
    )
  ) as {dependencies?: Record<string, string>}
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['@trystero-p2p/core'])
})

void test('parseBrokerUrl validates scheme and strips percent-decoded credentials', () => {
  assert.deepEqual(parseBrokerUrl('wss://broker.emqx.io:8084/mqtt'), {
    url: 'wss://broker.emqx.io:8084/mqtt'
  })
  assert.deepEqual(parseBrokerUrl('ws://127.0.0.1:9001/mqtt?a=1'), {
    url: 'ws://127.0.0.1:9001/mqtt?a=1'
  })
  assert.deepEqual(parseBrokerUrl('wss://u%201:p%40ss%3A2@example.com/mqtt'), {
    url: 'wss://example.com/mqtt',
    username: 'u 1',
    password: 'p@ss:2'
  })
  assert.deepEqual(parseBrokerUrl('wss://alice@example.com/mqtt'), {
    url: 'wss://example.com/mqtt',
    username: 'alice'
  })
  assert.deepEqual(parseBrokerUrl('wss://:token@example.com/mqtt'), {
    url: 'wss://example.com/mqtt',
    username: '',
    password: 'token'
  })
  assert.throws(() => parseBrokerUrl('mqtt://example.com:1883'), /unsupported/)
  assert.throws(() => parseBrokerUrl('https://example.com/mqtt'), /unsupported/)
  assert.throws(() => parseBrokerUrl('not-a-url'))
  assert.throws(() => parseBrokerUrl('wss://%ZZ:pw@example.com/mqtt'))
})

void test('MQTT encoders emit exact MQTT 3.1.1 and 5.0 wire packets', () => {
  // CONNECT v4 with username + password
  assert.deepEqual(
    encodeConnect({
      version: 4,
      clientId: 'id',
      keepalive: 60,
      username: 'u',
      password: 'p'
    }),
    frame(0x10, [
      ...strBytes('MQTT'),
      4,
      0xc2, // clean + user + pass
      0x00,
      60,
      ...strBytes('id'),
      ...strBytes('u'),
      ...strBytes('p')
    ])
  )

  // MQTT 3.1.1 forbids password flag without username flag.
  assert.deepEqual(
    encodeConnect({
      version: 4,
      clientId: 'id',
      keepalive: 60,
      password: 'ignored'
    }),
    frame(0x10, [...strBytes('MQTT'), 4, 0x02, 0x00, 60, ...strBytes('id')])
  )

  // CONNECT v5 with topicAliasMaximum + maximumPacketSize (and password-only allowed)
  assert.deepEqual(
    encodeConnect({
      version: 5,
      clientId: 'id',
      keepalive: 0x0102,
      password: 'tok',
      topicAliasMaximum: 64,
      maximumPacketSize: 256 * 1024
    }),
    frame(0x10, [
      ...strBytes('MQTT'),
      5,
      0x42, // clean + pass
      0x01,
      0x02,
      8, // property length
      0x22,
      0x00,
      64,
      0x27,
      0x00,
      0x04,
      0x00,
      0x00,
      ...strBytes('id'),
      ...strBytes('tok')
    ])
  )

  // SUBSCRIBE (0x82) and UNSUBSCRIBE (0xa2)
  assert.deepEqual(
    encodeSubscribe(5, 0x0102, ['a', 'b'], true),
    frame(0x82, [
      0x01,
      0x02,
      0x00,
      ...strBytes('a'),
      0x04,
      ...strBytes('b'),
      0x04
    ])
  )
  assert.deepEqual(
    encodeSubscribe(4, 0x0007, ['a'], true),
    frame(0x82, [0x00, 0x07, ...strBytes('a'), 0x00])
  )
  assert.deepEqual(
    encodeUnsubscribe(5, 0x0009, ['a', 'b']),
    frame(0xa2, [0x00, 0x09, 0x00, ...strBytes('a'), ...strBytes('b')])
  )
  assert.deepEqual(
    encodeUnsubscribe(4, 0x0009, ['a']),
    frame(0xa2, [0x00, 0x09, ...strBytes('a')])
  )

  // PUBLISH QoS 0 (v4, v5, v5 with alias, and aliased empty topic = 41 bytes for announce)
  const announce = JSON.stringify({peerId: 'A'.repeat(20)})
  const aliased = encodePublish(5, '', announce, 1)
  assert.equal(aliased.byteLength, 41)
  assert.deepEqual(decodeAll(5, aliased), [
    {type: 'publish', topic: '', payload: announce, topicAlias: 1}
  ])
  assert.deepEqual(decodeAll(4, encodePublish(4, 't', 'hi 🌍')), [
    {type: 'publish', topic: 't', payload: 'hi 🌍'}
  ])

  // Multi-byte VBI boundaries (1, 2, 3 bytes)
  for (const size of [0, 120, 128, 16_380, 16_400, 70_000]) {
    const payload = 'z'.repeat(size)
    const pkt = encodePublish(5, 't', payload)
    assert.deepEqual(decodeAll(5, pkt), [
      {type: 'publish', topic: 't', payload}
    ])
  }

  // Fixed control packets
  assert.deepEqual(pingReqPacket, Uint8Array.from([0xc0, 0x00]))
  assert.deepEqual(disconnectPacket, Uint8Array.from([0xe0, 0x00]))

  // Overlong UTF-8 prefixed string (> 65535 bytes)
  assert.throws(() => encodePublish(5, 'x'.repeat(0x10000), ''), /too long/)
})

void test('MQTT 5 decoder skips all 27 property IDs accurately and extracts target properties', () => {
  // Include every MQTT 5.0 Table 2-4 property ID before the values we read.
  const props: number[] = [
    // Byte (1B): 1, 23, 25, 36, 37, 40, 41, 42
    1,
    1,
    23,
    1,
    25,
    0,
    36,
    1,
    37,
    1,
    40,
    1,
    41,
    1,
    42,
    1,
    // u16 (2B): 33 (receiveMaximum)
    33,
    0x00,
    0x20,
    // u32 (4B): 2, 17, 24
    2,
    0,
    0,
    0,
    10,
    17,
    0,
    0,
    0,
    0,
    24,
    0,
    0,
    0,
    5,
    // VBI: 11 (subscriptionIdentifier = 300 -> 0xac, 0x02)
    11,
    0xac,
    0x02,
    // UTF-8 string / binary (u16-prefixed): 3, 8, 9, 18, 21, 22, 26, 28, 31
    3,
    ...strBytes('text/plain'),
    8,
    ...strBytes('resp'),
    9,
    0,
    2,
    0xde,
    0xad,
    18,
    ...strBytes('cid'),
    21,
    ...strBytes('auth'),
    22,
    0,
    1,
    0xff,
    26,
    ...strBytes('info'),
    28,
    ...strBytes('ref'),
    31,
    ...strBytes('ok'),
    // String pair: 38 (userProperty, repeated)
    38,
    ...strBytes('k1'),
    ...strBytes('v1'),
    38,
    ...strBytes('k2'),
    ...strBytes('v2'),
    // Target properties placed last (19, 34, 39 with high bit set to verify unsigned u32)
    19,
    0x00,
    45,
    34,
    0xff,
    0xff,
    39,
    0x80,
    0x00,
    0x00,
    0x01
  ]
  const connack = frame(0x20, [0, 0, ...encodeVarInt(props.length), ...props])
  assert.deepEqual(decodeAll(5, connack), [
    {
      type: 'connack',
      code: 0,
      serverKeepAlive: 45,
      topicAliasMaximum: 65_535,
      maximumPacketSize: 0x8000_0001
    }
  ])

  // PUBLISH with user property + subscriptionIdentifier before topicAlias (35)
  const pubProps = [
    38,
    ...strBytes('k'),
    ...strBytes('v'),
    11,
    0x80,
    0x01,
    35,
    0x00,
    0x09
  ]
  const pub = frame(0x30, [
    ...strBytes('room'),
    ...encodeVarInt(pubProps.length),
    ...pubProps,
    ...new TextEncoder().encode('body')
  ])
  assert.deepEqual(decodeAll(5, pub), [
    {type: 'publish', topic: 'room', payload: 'body', topicAlias: 9}
  ])
})

void test('MQTT decoder handles coalesced, 1-byte split, early-stop, and optional-body frames', () => {
  const stream = concat(
    frame(0x20, [0, 0, 0]),
    frame(0x90, [0, 1, 4, 31, 0, 1, 0x61, 0x00, 0x80]), // SUBACK with reasonString
    frame(0xb0, [0, 2, 0, 0, 17]), // UNSUBACK with reason codes
    frame(0xd0, []), // PINGRESP
    encodePublish(5, 't', 'p'.repeat(200), 3), // 2-byte VBI split across bytes
    frame(0xe0, []), // DISCONNECT remLen 0
    frame(0xe0, [150]), // DISCONNECT remLen 1 (omitted propLen)
    frame(0xe0, [135, 0]) // DISCONNECT remLen 2
  )
  const expected: MqttInboundPacket[] = [
    {type: 'connack', code: 0},
    {type: 'suback', packetId: 1, granted: [0, 128]},
    {type: 'unsuback', packetId: 2},
    {type: 'pingresp'},
    {type: 'publish', topic: 't', payload: 'p'.repeat(200), topicAlias: 3},
    {type: 'disconnect', code: 0},
    {type: 'disconnect', code: 150},
    {type: 'disconnect', code: 135}
  ]

  assert.deepEqual(decodeAll(5, stream), expected)

  // 1 byte at a time (including empty chunks)
  const split: MqttInboundPacket[] = []
  const decode = createPacketDecoder(5)
  decode(new Uint8Array(0), p => {
    split.push(p)
  })
  for (let i = 0; i < stream.byteLength; i++) {
    decode(stream.subarray(i, i + 1), p => {
      split.push(p)
    })
  }
  assert.deepEqual(split, expected)

  // Returning false stops processing and discards trailing buffered bytes.
  const stopped: MqttInboundPacket[] = []
  const stopDec = createPacketDecoder(5)
  stopDec(stream, p => {
    stopped.push(p)
    return stopped.length < 2
  })
  assert.equal(stopped.length, 2)

  // 2-byte MQTT 3.1.1 refusal CONNACK is accepted in v5 mode for fallback probing.
  assert.deepEqual(decodeAll(5, [0x20, 0x02, 0x00, 0x01]), [
    {type: 'connack', code: 1}
  ])

  // MQTT 3.1.1 inbound round-trip.
  const v4 = concat(
    frame(0x20, [0, 0]),
    frame(0x90, [0, 5, 0, 128]),
    frame(0xb0, [0, 6]),
    frame(0xd0, [])
  )
  assert.deepEqual(decodeAll(4, v4), [
    {type: 'connack', code: 0},
    {type: 'suback', packetId: 5, granted: [0, 128]},
    {type: 'unsuback', packetId: 6},
    {type: 'pingresp'}
  ])
})

void test('MQTT decoder rejects malformed and oversized packets strictly', () => {
  const badV5: Array<[string, number[]]> = [
    ['5-byte VBI', [0x30, 0xff, 0xff, 0xff, 0x80, 0x00]],
    ['overlong VBI zero', [0xd0, 0x80, 0x00]],
    ['overlong VBI non-zero', [0x30, 0x81, 0x00, 0x00]],
    ['oversized remLen header only', [0x30, 0xff, 0xff, 0xff, 0x7f]],
    ['CONNACK bad flags', [0x21, 0x03, 0x00, 0x00, 0x00]],
    ['CONNACK truncated', [0x20, 0x01, 0x00]],
    ['CONNACK reserved ackFlags', [0x20, 0x03, 0x02, 0x00, 0x00]],
    ['CONNACK v5 2-byte success', [0x20, 0x02, 0x00, 0x00]],
    ['CONNACK trailing byte', [0x20, 0x04, 0x00, 0x00, 0x00, 0x99]],
    ['CONNACK maxPacketSize 0', [0x20, 0x08, 0, 0, 5, 39, 0, 0, 0, 0]],
    [
      'CONNACK duplicate topicAliasMaximum',
      [0x20, 0x09, 0, 0, 6, 34, 0, 1, 34, 0, 2]
    ],
    [
      'CONNACK duplicate serverKeepAlive',
      [0x20, 0x09, 0, 0, 6, 19, 0, 10, 19, 0, 20]
    ],
    [
      'CONNACK duplicate maxPacketSize',
      [0x20, 0x0d, 0, 0, 10, 39, 0, 0, 0, 1, 39, 0, 0, 0, 2]
    ],
    ['CONNACK unknown prop 0', [0x20, 0x04, 0, 0, 1, 0]],
    ['CONNACK unknown prop 43', [0x20, 0x04, 0, 0, 1, 43]],
    ['CONNACK propLen overflow', [0x20, 0x03, 0, 0, 5]],
    ['CONNACK truncated u16 prop', [0x20, 0x05, 0, 0, 2, 34, 0]],
    ['CONNACK truncated u32 prop', [0x20, 0x06, 0, 0, 3, 39, 0, 0]],
    ['CONNACK truncated string prop', [0x20, 0x06, 0, 0, 3, 31, 0, 5]],
    ['CONNACK truncated pair prop', [0x20, 0x07, 0, 0, 4, 38, 0, 0, 0]],
    ['CONNACK truncated varint prop', [0x20, 0x05, 0, 0, 2, 11, 0x80]],
    ['CONNACK truncated prop id', [0x20, 0x04, 0, 0, 1, 0x80]],
    ['PUBLISH QoS 1', [0x32, 0x05, 0, 1, 0x61, 0, 1]],
    ['PUBLISH QoS 2', [0x34, 0x05, 0, 1, 0x61, 0, 1]],
    ['PUBLISH QoS 3', [0x36, 0x03, 0, 1, 0x61]],
    ['PUBLISH QoS 0 with DUP', [0x38, 0x04, 0, 1, 0x61, 0]],
    ['PUBLISH truncated topic', [0x30, 0x02, 0, 5]],
    ['PUBLISH missing propLen', [0x30, 0x03, 0, 1, 0x61]],
    ['PUBLISH topicAlias 0', [0x30, 0x07, 0, 1, 0x61, 3, 35, 0, 0]],
    [
      'PUBLISH duplicate topicAlias',
      [0x30, 0x0a, 0, 1, 0x61, 6, 35, 0, 1, 35, 0, 2]
    ],
    ['SUBACK bad flags', [0x91, 0x04, 0, 1, 0, 0]],
    ['SUBACK packetId 0', [0x90, 0x04, 0, 0, 0, 0]],
    ['SUBACK empty grants', [0x90, 0x03, 0, 1, 0]],
    ['SUBACK truncated propLen', [0x90, 0x03, 0, 1, 9]],
    ['UNSUBACK bad flags', [0xb2, 0x03, 0, 1, 0]],
    ['UNSUBACK packetId 0', [0xb0, 0x03, 0, 0, 0]],
    ['UNSUBACK missing propLen', [0xb0, 0x02, 0, 1]],
    ['PINGRESP bad flags', [0xd1, 0x00]],
    ['PINGRESP non-empty', [0xd0, 0x01, 0x00]],
    ['DISCONNECT bad flags', [0xe1, 0x00]],
    ['DISCONNECT trailing byte', [0xe0, 0x03, 0x00, 0x00, 0x01]],
    ['reserved type 0', [0x00, 0x00]],
    ['unexpected CONNECT', [0x10, 0x00]],
    ['unexpected PUBACK', [0x40, 0x02, 0, 1]],
    ['unexpected SUBSCRIBE', [0x82, 0x00]],
    ['unexpected UNSUBSCRIBE', [0xa2, 0x00]],
    ['unexpected PINGREQ', [0xc0, 0x00]],
    ['unexpected AUTH', [0xf0, 0x00]]
  ]

  for (const [label, bytes] of badV5) {
    assert.throws(() => decodeAll(5, bytes), `expected v5 rejection: ${label}`)
  }

  const badV4: Array<[string, number[]]> = [
    ['CONNACK trailing byte', [0x20, 0x03, 0, 0, 0]],
    ['UNSUBACK trailing byte', [0xb0, 0x03, 0, 1, 0]],
    ['server DISCONNECT in v4', [0xe0, 0x00]]
  ]
  for (const [label, bytes] of badV4) {
    assert.throws(() => decodeAll(4, bytes), `expected v4 rejection: ${label}`)
  }

  // Oversized single chunk rejected without buffering, and decoder resets cleanly.
  const smallDec = createPacketDecoder(5, 64)
  assert.throws(() => smallDec(new Uint8Array(129), () => {}), /too large/)
  const after: MqttInboundPacket[] = []
  smallDec(Uint8Array.from([0xd0, 0x00]), p => {
    after.push(p)
  })
  assert.deepEqual(after, [{type: 'pingresp'}])
})
