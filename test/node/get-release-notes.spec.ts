import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {
  extractReleaseNotes,
  formatReleaseNotes,
  getReleaseNotes
} from '../../scripts/get-release-notes.ts'
import test from './test.ts'

const repoRoot = resolve(fileURLToPath(import.meta.url), '../../..')

void test('extractReleaseNotes unwraps paragraphs and bullets and upgrades h3s to h1s', () => {
  const changelog = [
    '# Changelog',
    '',
    '## [1.2.0](https://example.com/releases/tag/1.2.0) - 2026-12-31',
    '',
    'Intro paragraph wrapped across',
    'two lines.',
    '',
    '### Improvements',
    '',
    '- **Feature** - wrapped across',
    '  multiple lines with `inline code`',
    '  and a trailing line.',
    '  - Nested item that also wraps',
    '    onto a second line.',
    '',
    '### ⚠️ Breaking changes',
    '',
    '- Breaking change description',
    '  spanning lines.',
    '',
    '#### Subheading stays h4',
    '',
    '## [1.1.0](https://example.com/releases/tag/1.1.0) - 2026-12-01',
    '',
    '- Older entry'
  ].join('\n')

  const expected = [
    'Intro paragraph wrapped across two lines.',
    '',
    '# Improvements',
    '',
    '- **Feature** - wrapped across multiple lines with `inline code` and a trailing line.',
    '  - Nested item that also wraps onto a second line.',
    '',
    '# ⚠️ Breaking changes',
    '',
    '- Breaking change description spanning lines.',
    '',
    '#### Subheading stays h4',
    ''
  ].join('\n')

  assert.equal(extractReleaseNotes(changelog, '1.2.0'), expected)
  assert.equal(extractReleaseNotes(changelog, 'v1.2.0'), expected)
})

void test('formatReleaseNotes preserves fenced code blocks, indentation, and headings inside them', () => {
  const entry = [
    '### ⚠️ Breaking changes',
    '',
    '- Example right before fence:',
    '  ```js',
    '  const x = [',
    '    1,',
    '    2',
    '  ]',
    '  ```',
    '',
    '```markdown',
    '## Not a new release',
    '### Not upgraded',
    'Do not unwrap',
    'this line',
    '```',
    '',
    '~~~sh',
    'echo one \\',
    '  two',
    '~~~',
    '',
    'Paragraph containing ```inline``` code and',
    'a second wrapped line.'
  ].join('\n')

  const expected = [
    '# ⚠️ Breaking changes',
    '',
    '- Example right before fence:',
    '  ```js',
    '  const x = [',
    '    1,',
    '    2',
    '  ]',
    '  ```',
    '',
    '```markdown',
    '## Not a new release',
    '### Not upgraded',
    'Do not unwrap',
    'this line',
    '```',
    '',
    '~~~sh',
    'echo one \\',
    '  two',
    '~~~',
    '',
    'Paragraph containing ```inline``` code and a second wrapped line.',
    ''
  ].join('\n')

  assert.equal(formatReleaseNotes(entry), expected)
})

void test('formatReleaseNotes preserves hard line breaks and CRLF normalization', () => {
  const entry = [
    'Line with two trailing spaces  ',
    'stays on its own line.',
    '',
    'Line with trailing backslash\\',
    'also stays on its own line.',
    '',
    'Line with escaped backslash\\\\',
    'joins with the next line.'
  ].join('\r\n')

  const expected = [
    'Line with two trailing spaces  ',
    'stays on its own line.',
    '',
    'Line with trailing backslash\\',
    'also stays on its own line.',
    '',
    'Line with escaped backslash\\\\ joins with the next line.',
    ''
  ].join('\n')

  assert.equal(formatReleaseNotes(entry), expected)
})

void test('extractReleaseNotes matches exact version and ignores fenced h2s', () => {
  const changelog = [
    '## [0.27.10](https://example.com) - 2026-12-31',
    '',
    '```md',
    '## [0.27.1] - fake',
    '```',
    '',
    '## [0.27.1-beta.1 (prerelease)](https://example.com) - 2026-12-30',
    '',
    '- Beta item',
    '',
    '## [0.27.1](https://example.com) - 2026-12-29',
    '',
    '- Exact item'
  ].join('\n')

  assert.equal(extractReleaseNotes(changelog, '0.27.1'), '- Exact item\n')
  assert.equal(extractReleaseNotes(changelog, '0.27.1-beta.1'), '- Beta item\n')
  assert.throws(
    () => extractReleaseNotes(changelog, '0.27.0'),
    /No changelog entry found for version 0\.27\.0/
  )
  assert.throws(
    () => extractReleaseNotes('## [0.1.0]\n\n## [0.0.9]\n- old\n', '0.1.0'),
    /Changelog entry for version 0\.1\.0 is empty/
  )
})

void test('getReleaseNotes reads real CHANGELOG.md entries and works via CLI', () => {
  const notes0271 = getReleaseNotes('0.27.1')

  assert.ok(notes0271.startsWith('# Improvements\n\n- 📡 **MQTT**'))
  assert.ok(notes0271.includes('\n\n# Fixes\n\n- 🕸️ **`scale()`**'))
  assert.ok(!notes0271.includes('\n### '))

  const notes0270 = getReleaseNotes('0.27.0')

  assert.ok(notes0270.includes('\n  - `room.makeUserState('))
  assert.ok(notes0270.includes('\n  - `room.makeState('))
  assert.ok(notes0270.includes('\n  ```js\n  const room = joinRoom('))
  assert.ok(notes0270.includes('\n# ⚠️ Breaking changes\n'))

  const notesBeta = getReleaseNotes('0.21.0-beta.1')

  assert.ok(
    notesBeta.startsWith(
      'This beta release introduces a new, homegrown way of handling `RTCPeerConnection` instances behind the scenes.'
    )
  )

  const cliOut = execFileSync(
    process.execPath,
    [resolve(repoRoot, 'scripts/get-release-notes.ts'), '0.27.1'],
    {encoding: 'utf8'}
  )

  assert.equal(cliOut, notes0271)
})
