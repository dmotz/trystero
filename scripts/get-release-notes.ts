import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const defaultChangelogPath = resolve(
  fileURLToPath(import.meta.url),
  '../../CHANGELOG.md'
)

const h2Pattern = /^[ ]{0,3}##[ \t]+(.+)$/
const sectionBoundaryPattern = /^[ ]{0,3}#{1,2}(?:[ \t]+|$)/
const h3PrefixPattern = /^([ ]{0,3})###([ \t]+|$)/
const headingPattern = /^[ ]{0,3}#{1,6}(?:[ \t]+|$)/
const fenceOpenPattern = /^[ \t]*(`{3,}|~{3,})(.*)$/
const fenceClosePattern = /^[ \t]*(`{3,}|~{3,})[ \t]*$/
const thematicBreakPattern =
  /^[ ]{0,3}(?:(\*[ \t]*){3,}|(-[ \t]*){3,}|(_[ \t]*){3,})$/
const setextUnderlinePattern = /^[ ]{0,3}(?:=+|-+)[ \t]*$/
const listItemPattern = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/
const blockquotePattern = /^[ \t]*>/
const tableRowPattern = /^[ \t]*\|/
const linkRefDefPattern = /^[ ]{0,3}\[[^\]]+\]:[ \t]*/

interface Fence {
  char: '`' | '~'
  length: number
}

const normalizeVersion = (version: string): string =>
  version.trim().replace(/^v/, '')

const matchFenceOpen = (line: string): Fence | null => {
  const match = line.match(fenceOpenPattern)
  const marker = match?.[1]
  const info = match?.[2] ?? ''

  if (!marker) {
    return null
  }

  const char = marker[0] as '`' | '~'

  if (char === '`' && info.includes('`')) {
    return null
  }

  return {char, length: marker.length}
}

const isFenceClose = (line: string, fence: Fence): boolean => {
  const match = line.match(fenceClosePattern)
  const marker = match?.[1]

  return (
    marker !== undefined &&
    marker[0] === fence.char &&
    marker.length >= fence.length
  )
}

const extractHeadingVersion = (line: string): string | null => {
  const rest = line.match(h2Pattern)?.[1]?.trim()

  if (!rest) {
    return null
  }

  const closeBracket = rest.indexOf(']')
  const label =
    rest.startsWith('[') && closeBracket !== -1
      ? rest.slice(1, closeBracket)
      : rest
  const token = label.trim().split(/\s+/)[0]

  return token ? normalizeVersion(token) : null
}

const hasHardLineBreak = (line: string): boolean => {
  if (line.endsWith('  ')) {
    return true
  }

  let backslashes = 0

  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) {
    backslashes++
  }

  return backslashes % 2 === 1
}

export const formatReleaseNotes = (entry: string): string => {
  const lines = entry.replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let fence: Fence | null = null
  let pending: string | null = null

  const flush = (): void => {
    if (pending !== null) {
      output.push(pending)
      pending = null
    }
  }

  for (const line of lines) {
    if (fence) {
      output.push(line)

      if (isFenceClose(line, fence)) {
        fence = null
      }

      continue
    }

    const openedFence = matchFenceOpen(line)

    if (openedFence) {
      flush()
      fence = openedFence
      output.push(line)
      continue
    }

    if (/^\s*$/.test(line)) {
      flush()
      output.push('')
      continue
    }

    if (headingPattern.test(line)) {
      flush()
      output.push(line.replace(h3PrefixPattern, '$1#$2'))
      continue
    }

    if (
      thematicBreakPattern.test(line) ||
      blockquotePattern.test(line) ||
      tableRowPattern.test(line) ||
      (pending === null && linkRefDefPattern.test(line)) ||
      (pending !== null && setextUnderlinePattern.test(line))
    ) {
      flush()
      output.push(line)
      continue
    }

    if (listItemPattern.test(line)) {
      flush()
      pending = line
      continue
    }

    if (pending === null) {
      pending = line
    } else if (hasHardLineBreak(pending)) {
      output.push(pending)
      pending = line
    } else {
      pending = `${pending.trimEnd()} ${line.trimStart()}`
    }
  }

  flush()

  while (output[0] === '') {
    output.shift()
  }

  while (output.at(-1) === '') {
    output.pop()
  }

  return output.length > 0 ? `${output.join('\n')}\n` : ''
}

export const extractReleaseNotes = (
  changelog: string,
  version: string
): string => {
  const target = normalizeVersion(version)

  if (!target) {
    throw new Error('Version must not be empty')
  }

  const lines = changelog.replace(/\r\n?/g, '\n').split('\n')
  let fence: Fence | null = null
  let collecting = false
  let found = false
  const section: string[] = []

  for (const line of lines) {
    if (fence) {
      if (collecting) {
        section.push(line)
      }

      if (isFenceClose(line, fence)) {
        fence = null
      }

      continue
    }

    const openedFence = matchFenceOpen(line)

    if (openedFence) {
      fence = openedFence

      if (collecting) {
        section.push(line)
      }

      continue
    }

    if (collecting) {
      if (sectionBoundaryPattern.test(line)) {
        break
      }

      section.push(line)
      continue
    }

    if (extractHeadingVersion(line) === target) {
      collecting = true
      found = true
    }
  }

  if (!found) {
    throw new Error(`No changelog entry found for version ${target}`)
  }

  const formatted = formatReleaseNotes(section.join('\n'))

  if (!formatted) {
    throw new Error(`Changelog entry for version ${target} is empty`)
  }

  return formatted
}

export const getReleaseNotes = (
  version: string,
  changelogPath: string = defaultChangelogPath
): string => extractReleaseNotes(readFileSync(changelogPath, 'utf8'), version)

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const version = process.argv[2]

  if (!version) {
    console.error('Usage: node scripts/get-release-notes.ts <version>')
    process.exit(1)
  }

  try {
    process.stdout.write(getReleaseNotes(version))
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
