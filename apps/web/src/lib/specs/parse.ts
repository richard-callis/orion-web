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
const MARKER = /\[NEEDS\s{1,20}CLARIFICATION(?::([^\]]{0,500}))?/gi
const SLICE_HEADING = /^ {0,3}#{1,6}\s*slice\s+s?\d/i
const HEADER = /^## Slice (S[1-9]\d{0,2}):(.*)$/
const KEY = /^S[1-9]\d{0,2}$/
const TASK = /^- \[([ xX])\] (T\d{3,5}) (?:\[P\] )?(?:\[US\d{1,3}\] )?\S/
const CHECKBOX = /^\s*[-*+]\s+\[[ xX]?\]/
const FENCE = /^ {0,3}(`{3,}|~{3,})/

const tooLarge = { ok: false as const, errors: [`file is over ${LIMITS.chars} characters`] }

/** "specs/003-example/..." gives { dir: "003-example", number: 3 }; anything else gives null. */
export function parseFeatureDir(path: string): { dir: string; number: number } | null {
  const m = FEATURE_PATH.exec(path)
  return m ? { dir: m[1], number: Number(m[2]) } : null
}

/** Every [NEEDS CLARIFICATION] in spec.md, also in comments and code: a leftover blocks approval. */
export function parseClarifications(text: string): Parsed<{ markers: { line: number; question: string }[] }> {
  if (text.length > LIMITS.chars) return tooLarge
  let line = 1
  let at = 0
  const markers = Array.from(text.matchAll(MARKER), m => {
    line += text.slice(at, m.index).split('\n').length - 1
    at = m.index
    return { line, question: (m[1] ?? '').replace(/\s+/g, ' ').trim() }
  })
  return { ok: true, markers }
}

function parseHeader(line: string): ParsedSlice | string {
  const m = HEADER.exec(line)
  if (!m) return 'malformed slice header'
  const [, key, rest] = m
  const at = rest.lastIndexOf('depends:')
  if (at < 0) return `${key}: missing depends:`
  const title = rest.slice(0, at).trim().slice(0, LIMITS.title)
  const tail = rest.slice(at + 'depends:'.length)
  const est = tail.lastIndexOf('est:')
  const added = est < 0 ? 0 : Number(/^\s*\+(\d{1,5})\s+lines?$/.exec(tail.slice(est + 4))?.[1] ?? 0)
  if (!added) return `${key}: missing or invalid estimate (est: +N lines)`
  let deps = tail.slice(0, est).trim()
  const parallel = deps.endsWith('[P]')
  if (parallel) deps = deps.slice(0, -3).trim()
  const dependsOn = deps === 'none' ? [] : deps.split(',').map(d => d.trim())
  if (!title || !dependsOn.every(d => KEY.test(d))) return `${key}: malformed slice header`
  return { key, title, parallel, dependsOn: [...new Set(dependsOn)], estimateAdded: added, files: [], generated: [], tasksDone: 0, tasksTotal: 0 }
}

/** Comma-separated repo-relative paths in canonical form; null if any entry is not one. */
function parsePaths(list: string): string[] | null {
  if (!list.trim() || list.trim() === 'none') return []
  const paths = list.split(',').map(p => p.trim().replace(/^`|`$/g, ''))
  const valid = (p: string) =>
    p.length <= LIMITS.path && !/[\s\\*`\p{Cc}]/u.test(p) && p.split('/').every(s => s !== '' && s !== '.' && s !== '..')
  return paths.length <= LIMITS.files && paths.every(valid) ? [...new Set(paths)] : null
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

  text.split('\n').forEach((raw, i) => {
    const line = raw.trimEnd()
    const fail = (message: string) => void errors.push(`line ${i + 1}: ${message}`)
    // Fenced code and comment blocks hold examples, not slices or tasks.
    if (comment) { comment = !line.includes('-->'); return }
    const mark = FENCE.exec(line)?.[1]
    if (fence) { if (mark?.startsWith(fence) && line.trim() === mark) fence = ''; return }
    if (mark) { fence = mark; return }
    if (line.trimStart().startsWith('<!--')) { comment = !line.includes('-->'); return }
    if (SLICE_HEADING.test(line)) {
      const header = parseHeader(line)
      if (typeof header === 'string') { slice = null; fail(header) }
      else slices.push((slice = header))
      return
    }
    if (/^#{1,2}\s/.test(line)) { slice = null; return }

    const list = /^(Files|Generated):(.*)$/.exec(line)
    if (list && slice) {
      const into = list[1] === 'Files' ? slice.files : slice.generated
      const paths = parsePaths(list[2])
      if (!paths || into.length) return fail(`invalid or repeated ${list[1]}: line`)
      into.push(...paths)
      return
    }
    if (!CHECKBOX.test(line)) return
    if (!slice) return fail('task line outside a slice')
    const task = TASK.exec(line)
    if (!task) return fail('malformed task line')
    if (taskIds.has(task[2])) fail(`duplicate task id ${task[2]}`)
    taskIds.add(task[2])
    slice.tasksTotal++
    if (task[1] !== ' ') slice.tasksDone++
  })

  if (fence || comment) errors.push('unclosed code fence or comment')
  if (!slices.length) errors.push('no slices')
  if (slices.length > LIMITS.slices) return { ok: false, errors: [`more than ${LIMITS.slices} slices`] }
  const keys = new Set<string>()
  for (const s of slices) {
    if (keys.has(s.key)) errors.push(`${s.key}: duplicate slice key`)
    keys.add(s.key)
    if (!s.files.length) errors.push(`${s.key}: missing Files:`)
    if (!s.tasksTotal) errors.push(`${s.key}: no task lines`)
  }
  for (const s of slices) {
    for (const d of s.dependsOn) if (!keys.has(d)) errors.push(`${s.key}: unknown dependency ${d}`)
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
  return errors.length ? { ok: false, errors: errors.slice(0, LIMITS.errors) } : { ok: true, slices }
}
