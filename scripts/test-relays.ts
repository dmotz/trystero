import chalk from 'chalk'
import WebSocket from 'ws'
import {genId} from '../packages/core/src/utils.ts'
import {
  createPacketDecoder,
  disconnectPacket,
  encodeConnect,
  parseBrokerUrl
} from '../packages/mqtt/src/protocol.ts'
import {
  createEvent,
  createSigner,
  subscribeSince,
  tag,
  topicToKind
} from '../packages/nostr/src/protocol.ts'
import {defaultRelayUrls as mqttRelays} from '@trystero-p2p/mqtt'
import {defaultRelayUrls as nostrRelays} from '@trystero-p2p/nostr'
import {defaultRelayUrls as torrentRelays} from '@trystero-p2p/torrent'

const nostrSigner = createSigner()
const subscribeNostr = (subId: string, topic: string): string =>
  JSON.stringify([
    'REQ',
    subId,
    {
      kinds: [topicToKind(topic)],
      since: subscribeSince(),
      ['#' + tag]: [topic]
    }
  ])

const timeLimitMs = 5_000
const maxConcurrency = 10

type RelayStrategy = 'mqtt' | 'nostr' | 'torrent'

const pool = <T>(
  tasks: (() => Promise<T>)[],
  limit: number,
  onProgress: (done: number, total: number) => void
): Promise<T[]> => {
  const results: T[] = new Array(tasks.length)
  let next = 0
  let done = 0

  const run = async (): Promise<void> => {
    while (next < tasks.length) {
      const i = next++
      results[i] = await tasks[i]!()
      onProgress(++done, tasks.length)
    }
  }

  return Promise.all(
    Array.from({length: Math.min(limit, tasks.length)}, () => run())
  ).then(() => results)
}

const asString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback

const rawDataToString = (rawData: WebSocket.RawData): string => {
  if (typeof rawData === 'string') {
    return rawData
  }

  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString()
  }

  if (Array.isArray(rawData)) {
    const chunks = rawData.map(chunk =>
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    )
    return Buffer.concat(chunks).toString()
  }

  return rawData.toString()
}

const toErrMsg = (error: unknown): string => {
  if (typeof error === 'string') {
    return error
  }

  if (error instanceof Error) {
    return error.message
  }

  return 'unknown error'
}

const formatRelayOutput = (
  url: string,
  startMs: number,
  error?: unknown
): string => {
  const prefix = error ? '❌' : '✅'
  const elapsed = String(Date.now() - startMs).padStart(4)
  const relay = url.replace(/^wss:\/\//, '')

  return error
    ? `${prefix} ${elapsed}ms ${relay} - (${chalk.red(toErrMsg(error))})`
    : `${prefix} ${elapsed}ms ${relay}`
}

const testMqttRelay = async (url: string): Promise<string> => {
  const startMs = Date.now()
  let socket: WebSocket | null = null
  let timeout: ReturnType<typeof setTimeout> | null = null

  try {
    const endpoint = parseBrokerUrl(url)
    socket = new WebSocket(endpoint.url, ['mqtt'])
    const active = socket
    const decode = createPacketDecoder(5)

    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('timeout')), timeLimitMs)

      active.on('open', () => {
        active.send(
          encodeConnect({
            version: 5,
            clientId: genId(16),
            keepalive: 60,
            ...(endpoint.username !== undefined
              ? {username: endpoint.username}
              : {}),
            ...(endpoint.password !== undefined
              ? {password: endpoint.password}
              : {})
          })
        )
      })
      active.on('message', (raw: WebSocket.RawData) => {
        try {
          const chunk = Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.isBuffer(raw)
              ? raw
              : Buffer.from(raw)
          decode(chunk, pkt => {
            if (pkt.type !== 'connack') {
              reject(new Error(`unexpected packet: ${pkt.type}`))
              return false
            }
            if (pkt.code === 0) {
              active.send(disconnectPacket)
              resolve()
            } else {
              reject(new Error(`CONNACK ${pkt.code}`))
            }
            return false
          })
        } catch (error) {
          reject(error instanceof Error ? error : new Error(toErrMsg(error)))
        }
      })
      active.on('error', error => reject(error))
      active.on('close', () => reject(new Error('connection closed')))
    })

    return formatRelayOutput(url, startMs)
  } catch (error) {
    return formatRelayOutput(url, startMs, error)
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }

    socket?.close()
  }
}

const testSocketRelay = async (
  url: string,
  strategy: Exclude<RelayStrategy, 'mqtt'>
): Promise<string> => {
  const startMs = Date.now()
  const socket = new WebSocket(url)
  let timeout: ReturnType<typeof setTimeout> | null = null

  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('timeout')), timeLimitMs)

      socket.on('open', async () => {
        if (strategy !== 'nostr') {
          resolve()
          return
        }

        const topic = genId(64)
        const content = Math.random().toString(36)
        const subId = genId(64)

        socket.on('message', (rawMsg: WebSocket.RawData) => {
          try {
            const msg = JSON.parse(rawDataToString(rawMsg)) as unknown[]
            const event = asString(msg[0])

            if (event === 'CLOSED') {
              reject(new Error(asString(msg[2], 'closed')))
              return
            }

            if (event === 'OK') {
              const isOk = Boolean(msg[2])

              if (!isOk) {
                reject(new Error(asString(msg[3], 'unknown error')))
                return
              }

              socket.send(subscribeNostr(subId, topic))
              return
            }

            if (event === 'EOSE') {
              resolve()
            }
          } catch {
            reject(new Error('failed to parse nostr response'))
          }
        })

        socket.send(await createEvent(topic, content, nostrSigner))
      })

      socket.on('error', (error: Error) =>
        reject(new Error(`connection error: ${toErrMsg(error)}`))
      )
    })

    return formatRelayOutput(url, startMs)
  } catch (error) {
    return formatRelayOutput(url, startMs, error)
  } finally {
    if (timeout) {
      clearTimeout(timeout)
    }

    socket.close()
  }
}

const testRelay = (url: string, strategy: RelayStrategy): Promise<string> =>
  strategy === 'mqtt' ? testMqttRelay(url) : testSocketRelay(url, strategy)

const testRelays = async (
  strategy: RelayStrategy,
  relays: string[]
): Promise<[RelayStrategy, string[]]> => {
  const label = strategy

  const results = await pool(
    relays.map(url => () => testRelay(url, strategy)),
    maxConcurrency,
    (done, total) =>
      process.stdout.write(`\r${chalk.dim(`${done}/${total} ${label}...`)}`)
  )

  process.stdout.write('\r')

  console.log(`${label}:                                            `)
  console.log(results.join('\n'))
  console.log('')

  return [strategy, results]
}

const relayGroups: Record<RelayStrategy, string[]> = {
  nostr: nostrRelays,
  mqtt: mqttRelays,
  torrent: torrentRelays
}

for (const [strategy, relays] of Object.entries(relayGroups)) {
  await testRelays(strategy as RelayStrategy, relays)
}

process.exit(0)
