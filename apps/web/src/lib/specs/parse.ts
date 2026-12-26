/**
 * Pure parsers for a Spec Kit feature (docs/design/spec-driven-factory.md §3.1, §3.7).
 * No I/O. Input is untrusted repo text: its size is bounded, the regexes are linear, and
 * errors carry line numbers and validated ids only, never file text.
 */

// Security limits, deliberately not settings (constitution Article I).
export const LIMITS = { chars: 262_144, slices: 100, files: 100, path: 300, title: 200, errors: 20 } as const

export type Parsed<T> = ({ ok: true } & T) | { ok: false; errors: string[] }

export interface ParsedSlice {
  key: string
  title: string
  dependsOn: string[]
  parallel: boolean
  estimateAdded: number
  files: string[]
  generated: string[]
  tasksDone: number
  tasksTotal: number
}

const FEATURE_PATH = /^specs\/((\d{3,6})-[\p{L}\p{N}][\p{L}\p{N}-]{0,240})(?:\/|$)/u
const MARKER = /\[NEEDS\s{1,20}CLARIFICATION(?::((?:(?!\[NEEDS\s)[^\]]){0,500}))?/giu
const SLICE_HEADING = /^ {0,3}#{1,6}\s*slice\s+s?\d/i
const HEADER = /^## Slice (S[1-9]\d{0,2}):(.*)$/
const KEY = /^S[1-9]\d{0,2}$/
const TASK = /^- \[([ xX])\] (T\d{3,5}) (?!(?:(?:\[P\]|\[US\d{1,3}\]) *)*$)\S/ // tags alone are no description
const CHECKBOX = /^\s*[-*+]\s+\[[ xX]?\]/
const FENCE = /^ {0,3}(`{3,}|~{3,})/

const tooLarge = { ok: false as const, errors: [`file is over ${LIMITS.chars} characters`] }

/** Control and format (bidi, zero-width) characters become spaces; runs of space collapse. */
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
/** Capped by code points, so a surrogate pair is never split. */
const clean = (s: string) => Array.from(plain(s)).slice(0, LIMITS.title).join('')

/**
 * "specs/003-example" or any path below it gives { dir: "003-example", number: 3 }; other paths,
 * including timestamp-numbered directories and numbers over six digits, give null.
 */
export function parseFeatureDir(path: string): { dir: string; number: number } | null {
  const m = FEATURE_PATH.exec(path)
  return m ? { dir: m[1], number: Number(m[2]) } : null
}

/** The name in spec.md's first "# " heading, cleaned and capped; '' without one. */
export const parseTitle = (text: string) => clean(/^# (?:Feature Specification:)?(.*)$/m.exec(text.slice(0, LIMITS.chars))?.[1] ?? '')

/** Every [NEEDS CLARIFICATION] in spec.md, also in comments and code: a leftover blocks approval. */
export function parseClarifications(text: string): Parsed<{ markers: { line: number; question: string }[] }> {
  if (text.length > LIMITS.chars) return tooLarge
  let line = 1
  let at = 0
  const markers = Array.from(text.matchAll(MARKER), m => {
    line += text.slice(at, m.index).split('\n').length - 1
    at = m.index
    return { line, question: plain(m[1] ?? '') }
  })
  return { ok: true, markers }
}

function parseHeader(line: string): ParsedSlice | { error: string; key?: string } {
  const m = HEADER.exec(line)
  if (!m) {
    const n = /^ {0,3}#{1,6}\s*slice\s+s?([1-9]\d{0,2})\b/i.exec(line)?.[1]
    return { key: n ? `S${n}` : undefined, error: 'malformed slice header (expected "## Slice S1: <title> depends: ... est: +N lines")' }
  }
  const [, key, rest] = m
  const bad = (why: string) => ({ key, error: `${key}: ${why}` })
  const at = rest.lastIndexOf('depends:')
  if (at < 0) return bad('missing depends:')
  const title = clean(rest.slice(0, at))
  const tail = rest.slice(at + 'depends:'.length)
  const est = tail.lastIndexOf('est:')
  const added = est < 0 ? 0 : Number(/^\s*\+(\d{1,5})\s+lines?$/.exec(tail.slice(est + 4))?.[1] ?? 0)
  if (!added) return bad('missing or invalid estimate (expected depends: ... [P] est: +N lines, in this order)')
  let deps = tail.slice(0, est).trim()
  const parallel = deps.endsWith('[P]')
  if (parallel) deps = deps.slice(0, -3).trim()
  const dependsOn = /^none$/i.test(deps) ? [] : deps.split(',').map(d => d.trim())
  if (!title) return bad('empty title')
  if (!dependsOn.every(d => KEY.test(d))) return bad('depends: must be "none" or slice keys such as S1, S2')
  return { key, title, parallel, dependsOn: [...new Set(dependsOn)], estimateAdded: added, files: [], generated: [], tasksDone: 0, tasksTotal: 0 }
}

/** Comma-separated repo-relative paths in canonical form, or why the list is not that. */
function parsePaths(list: string): string[] | string {
  if (!list.trim() || /^none$/i.test(list.trim())) return []
  const paths = list.split(',').map(p => p.trim().replace(/^`|`$/g, ''))
  const valid = (p: string) =>
    p.length <= LIMITS.path && !/[\s\\*?{}`\p{Cc}\p{Cf}]/u.test(p) && p.split('/').every(s => s !== '' && s !== '.' && s !== '..')
  if (paths.length > LIMITS.files) return `more than ${LIMITS.files} paths`
  const bad = paths.findIndex(p => !valid(p))
  if (bad < 0) return [...new Set(paths)]
  return `entry ${bad + 1} is not a plain repo-relative file path (no spaces, globs, ./, .. or trailing /)`
}

/**
 * Slices of a tasks.md. All or nothing: on success keys are unique, every dependency exists
 * and there is no cycle, so the result is safe to hand to computeWaves (which hides both).
 */
export function parseTasks(text: string): Parsed<{ slices: ParsedSlice[] }> {
  if (text.length > LIMITS.chars) return tooLarge
  const errors: string[] = []
  const slices: ParsedSlice[] = []
  const taskIds = new Set<string>()
  let slice: ParsedSlice | null = null
  let fence = ''
  let comment = false
  let openedAt = 0 // line of the open fence or comment
  let headingSeen = false
  let badHeader = false // the lines of a slice with a bad header are not judged
  const badKeys = new Set<string>()
  const headerLine = new Map<ParsedSlice, number>()
  const labels = new Set<string>() // Files: and Generated: lines of the current slice
  const badFiles = new Set<ParsedSlice>()
  let listAbove = '' // label of a Files: or Generated: line, for the line right after it
  const outside = { line: 0, at: 0, count: 0 }

  text.split('\n').forEach((raw, i) => {
    const line = raw.trimEnd()
    const fail = (message: string) => void errors.push(`line ${i + 1}: ${message}`)
    const above = listAbove
    listAbove = ''
    // Fenced code and comment blocks hold examples, not slices or tasks.
    if (comment) { comment = !line.includes('-->'); return }
    const mark = FENCE.exec(line)?.[1]
    if (fence) { if (mark?.startsWith(fence) && line.trim() === mark) fence = ''; return }
    if (mark) { fence = mark; openedAt = i + 1; return }
    if (line.trimStart().startsWith('<!--')) { comment = !line.includes('-->'); openedAt = i + 1; return }
    if (SLICE_HEADING.test(line)) {
      headingSeen = true
      const header = parseHeader(line)
      badHeader = 'error' in header
      if ('error' in header) {
        slice = null
        if (header.key) badKeys.add(header.key)
        fail(header.error)
      } else {
        slices.push((slice = header))
        headerLine.set(header, i + 1)
        labels.clear()
      }
      return
    }
    if (/^#{1,2}\s/.test(line)) { slice = null; badHeader = false; return }
    if (badHeader) return
    if (above && slice && /^\s/.test(line) && !CHECKBOX.test(line)) {
      if (above === 'Files') badFiles.add(slice)
      return fail(`${above}: must be on one line`)
    }

    const list = /^(Files|Generated):(.*)$/.exec(line)
    if (list && slice) {
      const [, label, value] = list
      const current = slice
      const reject = (message: string) => {
        if (label === 'Files') badFiles.add(current)
        fail(message)
      }
      listAbove = label
      if (labels.has(label)) return reject(`repeated ${label}: line`)
      labels.add(label)
      const paths = parsePaths(value)
      if (typeof paths === 'string') return reject(`invalid ${label}: line, ${paths}`)
      const into = label === 'Files' ? current.files : current.generated
      into.push(...paths)
      return
    }
    if (!CHECKBOX.test(line)) return
    if (!slice) {
      if (!outside.count++) Object.assign(outside, { line: i + 1, at: errors.length })
      return
    }
    const task = TASK.exec(line)
    if (!task) return fail('malformed task line')
    if (taskIds.has(task[2])) fail(`duplicate task id ${task[2]}`)
    taskIds.add(task[2])
    slice.tasksTotal++
    if (task[1] !== ' ') slice.tasksDone++
  })

  if (fence || comment) errors.push(`line ${openedAt}: unclosed ${fence ? 'code fence' : 'comment'}`)
  if (outside.count) errors.splice(outside.at, 0, `line ${outside.line}: task line outside a slice (${outside.count} in total)`)
  if (!headingSeen) errors.unshift('no slices (expected "## Slice S1: <title> depends: none est: +N lines")')
  if (slices.length > LIMITS.slices) return { ok: false, errors: [`more than ${LIMITS.slices} slices`] }
  const keys = new Set<string>()
  const failSlice = (s: ParsedSlice, message: string) => void errors.push(`line ${headerLine.get(s)}: ${s.key}: ${message}`)
  for (const s of slices) {
    if (keys.has(s.key)) failSlice(s, 'duplicate slice key')
    keys.add(s.key)
    if (!s.files.length && !badFiles.has(s)) failSlice(s, 'no paths on a "Files:" line (one line, comma separated, at the start of the line)')
    if (!s.tasksTotal) failSlice(s, 'no task lines')
  }
  for (const s of slices) {
    for (const d of s.dependsOn) if (!keys.has(d) && !badKeys.has(d)) failSlice(s, `unknown dependency ${d}`)
  }
  if (!errors.length) {
    const ordered = new Set<string>()
    for (let size = -1; size < ordered.size; ) {
      size = ordered.size
      for (const s of slices) if (s.dependsOn.every(d => ordered.has(d))) ordered.add(s.key)
    }
    const stuck = slices.filter(s => !ordered.has(s.key)).map(s => s.key)
    if (stuck.length) errors.push(`dependency cycle blocks ${stuck.join(', ')}`)
  }
  if (errors.length > LIMITS.errors) {
    const more = errors.splice(LIMITS.errors - 1).length
    errors.push(`... and ${more} more errors`)
  }
  return errors.length ? { ok: false, errors } : { ok: true, slices }
}
