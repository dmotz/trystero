import assert from 'node:assert/strict'
import test from './test.ts'
import {defaultRelayUrls} from '../../packages/mqtt/src/index.ts'

const blacklistedHosts = ['shiftr.io']

const isBlacklistedHost = (url: string): boolean => {
  const host = new URL(url).hostname.toLowerCase()
  return blacklistedHosts.some(
    blocked => host === blocked || host.endsWith(`.${blocked}`)
  )
}

void test('MQTT defaultRelayUrls excludes blacklisted brokers', () => {
  assert.ok(defaultRelayUrls.length > 0)
  for (const url of defaultRelayUrls) {
    assert.equal(
      isBlacklistedHost(url),
      false,
      `MQTT defaultRelayUrls must not include blacklisted relay: ${url}`
    )
  }
})
