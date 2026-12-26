import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { computeWaves } from '../plan-waves'
import { LIMITS, parseClarifications, parseFeatureDir, parseTasks } from './parse'

const read = (p: string) => readFileSync(join(__dirname, p), 'utf8')
const tasks = read('__fixtures__/tasks.md')

function slicesOf(text: string) {
  const r = parseTasks(text)
  if (!r.ok) throw new Error(r.errors.join('; '))
  return r.slices
}
const errorsOf = (text: string) => {
  const r = parseTasks(text)
  return r.ok ? [] : r.errors
}

const NO_SLICES = 'no slices (expected "## Slice S1: <title> depends: none est: +N lines")'
const NO_PATHS = 'no paths on a "Files:" line (one line, comma separated, at the start of the line)'
const BAD_ESTIMATE = 'missing or invalid estimate (expected depends: ... [P] est: +N lines, in this order)'
const BAD_HEADER = 'malformed slice header (expected "## Slice S1: <title> depends: ... est: +N lines")'
const badPath = (line: number, entry: number, label = 'Files') =>
  `line ${line}: invalid ${label}: line, entry ${entry} is not a plain repo-relative file path (no spaces, globs, ./, .. or trailing /)`
const slice = (header: string, files = 'a.ts', task = '- [ ] T001 x') => `## Slice ${header}\nFiles: ${files}\n${task}`

describe('parseTasks', () => {
  it('reads slices, dependencies, [P], paths, estimates and checkboxes', () => {
    const slices = slicesOf(tasks.replaceAll('\n', '\r\n'))
    expect(slices.map(s => [s.key, s.dependsOn, s.parallel, s.estimateAdded, s.tasksDone, s.tasksTotal])).toEqual([
      ['S1', [], false, 120, 1, 2],
      ['S2', ['S1'], true, 180, 0, 2],
      ['S3', ['S1', 'S2'], false, 90, 0, 1],
    ])
    expect(slices[0]).toMatchObject({ title: 'Foundation', generated: ['package-lock.json'] })
    expect(slices[1].files).toEqual(['apps/web/src/app/api/example/[id]/route.ts', 'apps/web/src/app/api/example/[id]/route.test.ts'])
    const waves = computeWaves(slices.map(s => ({ id: s.key, dependsOn: s.dependsOn })))
    expect([...waves.values()]).toEqual([0, 1, 2])
  })

  it('accepts the example in the factory preset (fails if the format drifts)', () => {
    const preset = read('../../../../../.specify/presets/factory/templates/tasks-template.md')
    const example = /```\n(## Slice[\s\S]*?)```/.exec(preset)![1]
    expect(slicesOf(example.replace('depends: S1', 'depends: none'))[0]).toMatchObject({ key: 'S2', tasksTotal: 2 })
  })

  it.each<[string, string, string, string[]]>([
    ['unknown dependency', 'depends: S1, S2', 'depends: S7', ['line 41: S3: unknown dependency S7']],
    ['cycle', 'depends: none', 'depends: S3', ['dependency cycle blocks S1, S2, S3']],
    ['self dependency', 'depends: S1, S2', 'depends: S3', ['dependency cycle blocks S3']],
    ['duplicate key', 'Slice S3', 'Slice S2', ['line 41: S2: duplicate slice key']],
    ['missing estimate', 'est: +90 lines', '', [`line 41: S3: ${BAD_ESTIMATE}`]],
    ['zero estimate', '+90 lines', '+0 lines', [`line 41: S3: ${BAD_ESTIMATE}`]],
    ['missing depends', 'depends: S1, S2', '', ['line 41: S3: missing depends:']],
    ['bad dependency list', 'depends: S1, S2', 'depends: S1 S2', ['line 41: S3: depends: must be "none" or slice keys such as S1, S2']],
    ['empty title', 'Remove items (US2)', '', ['line 41: S3: empty title']],
    ['wrong heading level', '## Slice S3', '### Slice S3', [`line 41: ${BAD_HEADER}`]],
    ['phase heading', '## Slice S3:', '## Phase 3:', ['line 44: task line outside a slice (1 in total)']],
    ['missing Files', 'Files: apps/web/src/lib/example-remove.ts', '', [`line 41: S3: ${NO_PATHS}`]],
    ['Files: None', 'Files: apps/web/src/lib/example-remove.ts', 'Files: None', [`line 41: S3: ${NO_PATHS}`]],
    ['bold Files', 'Files: apps/web/src/lib/example-remove.ts', '**Files**: a.ts', [`line 41: S3: ${NO_PATHS}`]],
    ['Files as a list', 'Files: apps/web/src/lib/example-remove.ts', 'Files:\n- a.ts', [`line 41: S3: ${NO_PATHS}`]],
    ['Files as an indented list', 'Files: apps/web/src/lib/example-remove.ts', 'Files:\n  a.ts', ['line 43: Files: must be on one line']],
    ['wrapped Files, trailing comma', 'example.test.ts\n', 'example.test.ts,\n', [badPath(16, 3)]],
    ['wrapped Files, indented path', 'example.test.ts\n', 'example.test.ts\n  b.ts\n', ['line 17: Files: must be on one line']],
    ['wrapped Files, leading comma', 'example.test.ts\n', 'example.test.ts\n  , b.ts\n', ['line 17: Files: must be on one line']],
    ['wrapped Generated', 'package-lock.json\n', 'package-lock.json\n  b.json\n', ['line 18: Generated: must be on one line']],
    ['repeated Files', 'Generated: package-lock.json', 'Files: package.json', ['line 17: repeated Files: line']],
    ['Files after Files: none', 'Files: apps/web/src/lib/example-remove.ts', 'Files: none\nFiles: a.ts', ['line 43: repeated Files: line']],
    ['Files after empty Files', 'Files: apps/web/src/lib/example-remove.ts', 'Files:\nFiles: a.ts', ['line 43: repeated Files: line']],
    ['path escape', 'lib/example-remove.ts\n', '../../x.ts\n', [badPath(42, 1)]],
    ['absolute path', 'Files: apps', 'Files: /apps', [badPath(16, 1)]],
    ['dot segment', 'Files: apps', 'Files: ./apps', [badPath(16, 1)]],
    ['space in path', 'lib/example.ts,', 'lib/ex ample.ts,', [badPath(16, 1)]],
    ['glob', 'lib/example.ts,', 'lib/*.ts,', [badPath(16, 1)]],
    ['control character', 'lib/example.ts,', 'lib/ex\u0007ample.ts,', [badPath(16, 1)]],
    ['bidi character', 'lib/example.ts,', 'lib/ex\u202Eample.ts,', [badPath(16, 1)]],
    ['bad Generated path', 'package-lock.json', '../x', [badPath(17, 1, 'Generated')]],
    ['no task lines', '- [ ] T005', 'T005', ['line 41: S3: no task lines']],
    ['malformed task', '- [ ] T005', '- [ ] TXXX', ['line 44: malformed task line', 'line 41: S3: no task lines']],
    ['only [P]', '- [ ] T005', '- [ ] T006 [P]\n- [ ] T005', ['line 44: malformed task line']],
    ['only [US]', '- [ ] T005', '- [ ] T006 [US1]\n- [ ] T005', ['line 44: malformed task line']],
    ['only both tags', '- [ ] T005', '- [ ] T006 [P] [US1]\n- [ ] T005', ['line 44: malformed task line']],
    ['duplicate task id', 'T005', 'T003', ['line 44: duplicate task id T003']],
    ['unclosed fence', 'ignored\n```', 'ignored', ['line 50: unclosed code fence']],
    ['unclosed ~~~ fence', '## Notes', '~~~\n```\n## Notes', ['line 46: unclosed code fence']],
    ['unclosed comment', '-->\n', '\n', [NO_SLICES, 'line 11: unclosed comment']],
  ])('rejects: %s', (_name, from, to, errors) => {
    expect(tasks).toContain(from)
    expect(errorsOf(tasks.replace(from, to))).toEqual(errors)
  })

  it('accepts [X], ~~~ fences and a dependency on a later slice', () => {
    const text = [
      slice('S1: a depends: S2 est: +1 lines', 'a.ts', '- [X] T001 x\n~~~\n- [ ] T999 x\n~~~'),
      slice('S2: b depends: None est: +1 lines', 'b.ts', '- [ ] T002 x'),
    ].join('\n')
    expect(slicesOf(text).map(s => [s.dependsOn, s.tasksDone, s.tasksTotal])).toEqual([[['S2'], 1, 1], [[], 0, 1]])
  })

  it('reports a bad header once, without judging its lines or its dependants', () => {
    const bad = slice('S1: a depends: none est: 10 lines', 'a.ts', '- [ ] T001 x\n- [ ] T002 x')
    const next = slice('S2: b depends: S1 est: +1 lines', 'b.ts', '- [ ] T003 x')
    expect(errorsOf(`${bad}\n${next}`)).toEqual([`line 1: S1: ${BAD_ESTIMATE}`])
    expect(errorsOf(bad)).toEqual([`line 1: S1: ${BAD_ESTIMATE}`])
  })

  it.each(['### Slice S1: a', '## Slice 1: a', '## Slice s1 - a'])('knows the key of the unmatched header %s', header => {
    const next = slice('S2: b depends: S1 est: +1 lines', 'b.ts', '- [ ] T002 x')
    expect(errorsOf(`${header}\n${next}`)).toEqual([`line 1: ${BAD_HEADER}`])
  })

  it('judges lines again after the next heading, and skips blocks by their own end', () => {
    const bad = slice('S1: a depends: none est: 10 lines')
    expect(errorsOf(`${bad}\n## Phase 2: x\n- [ ] T002 x\n- [ ] T003 x\n### Slice S2 x`)).toEqual([
      `line 1: S1: ${BAD_ESTIMATE}`, 'line 5: task line outside a slice (2 in total)', `line 7: ${BAD_HEADER}`,
    ])
    const good = slice('S1: a depends: none est: +1 lines', 'a.ts\n\n  indented note', '- [ ] T001 x')
    expect(slicesOf(`<!-- one line -->\n${good}\n\`\`\`\`\n\`\`\`\n\`\`\`\`js\n- [ ] T999 x\n\`\`\`\`\n- [ ] T002 x`)[0].tasksTotal).toBe(2)
  })

  it('says the stock Spec Kit template has no slices', () => {
    const stock = read('../../../../../.specify/templates/tasks-template.md')
    expect(errorsOf(stock)).toEqual([NO_SLICES, expect.stringMatching(/^line \d+: task line outside a slice \(\d+ in total\)$/)])
  })

  it('says how many errors it cut', () => {
    const errors = errorsOf(slice('S1: a depends: none est: +1 lines', 'a.ts', Array(30).fill('- [ ] x').join('\n')))
    expect(errors).toHaveLength(LIMITS.errors)
    expect(errors.at(-1)).toBe('... and 12 more errors')
  })

  it('caps paths per line and path length', () => {
    const header = 'S1: a depends: none est: +1 lines'
    const list = (n: number) => Array.from({ length: n }, (_, i) => `f${i}.ts`).join(', ')
    expect(slicesOf(slice(header, list(LIMITS.files)))[0].files).toHaveLength(LIMITS.files)
    expect(errorsOf(slice(header, list(LIMITS.files + 1)))).toEqual([`line 2: invalid Files: line, more than ${LIMITS.files} paths`])
    expect(slicesOf(slice(header, 'x'.repeat(LIMITS.path)))[0].files).toHaveLength(1)
    expect(errorsOf(slice(header, 'x'.repeat(LIMITS.path + 1)))).toEqual([badPath(2, 1)])
  })

  it('rejects glob syntax in a path, but not route segments', () => {
    const header = 'S1: a depends: none est: +1 lines'
    for (const glob of ['src/{a,b}.ts', 'src/?.ts']) expect(errorsOf(slice(header, glob))).toEqual([badPath(2, 1)])
    expect(slicesOf(slice(header, 'app/(x)/[...slug]/@m/page.tsx'))[0].files).toEqual(['app/(x)/[...slug]/@m/page.tsx'])
  })

  it('cleans control and bidi characters from titles and caps them by code point', () => {
    const titleOf = (title: string) => slicesOf(slice(`S1: ${title} depends: none est: +1 lines`))[0].title
    expect(titleOf('a\u0000b\u202Ec')).toBe('a b c')
    const start = 'x'.repeat(LIMITS.title - 1)
    expect(titleOf(`${start}\u{1F600}tail`)).toBe(`${start}\u{1F600}`)
  })

  it('rejects zero slices, too many slices and oversized input', () => {
    expect(errorsOf('# Tasks: Example\n')).toEqual([NO_SLICES])
    const many = Array.from({ length: LIMITS.slices + 1 }, (_, i) => `## Slice S${i + 1}: x depends: none est: +1 lines`)
    expect(errorsOf(many.join('\n'))).toEqual([`more than ${LIMITS.slices} slices`])
    expect(errorsOf('x'.repeat(LIMITS.chars + 1))).toEqual([`file is over ${LIMITS.chars} characters`])
  })
})

describe('parseClarifications and parseFeatureDir', () => {
  it('finds markers left in spec.md, wrapped or bare', () => {
    const spec = '# Spec\n- **FR-006**: via [NEEDS CLARIFICATION: which\nmethod?]\n<!-- [NEEDS CLARIFICATION] -->\n'
    expect(parseClarifications(spec)).toEqual({ ok: true, markers: [{ line: 2, question: 'which method?' }, { line: 4, question: '' }] })
    expect(parseClarifications('# Spec\n')).toEqual({ ok: true, markers: [] })
    expect(parseClarifications('x'.repeat(LIMITS.chars + 1)).ok).toBe(false)
  })
  it('keeps an unclosed marker from swallowing the next, and cleans questions', () => {
    expect(parseClarifications('[NEEDS CLARIFICATION: q1\n- [NEEDS CLARIFICATION: q2]')).toEqual({
      ok: true,
      markers: [{ line: 1, question: 'q1 -' }, { line: 2, question: 'q2' }],
    })
    expect(parseClarifications('[NEEDS CLARIFICATION: a\u0000b\u202Ec]')).toEqual({ ok: true, markers: [{ line: 1, question: 'a b c' }] })
    const start = 'x'.repeat(498) // the space after the colon and these leave room for one code point
    expect(parseClarifications(`[NEEDS CLARIFICATION: ${start}\u{1F600}tail]`)).toEqual({
      ok: true,
      markers: [{ line: 1, question: `${start}\u{1F600}` }],
    })
  })
  it('takes the feature directory from a specs/ path only', () => {
    expect(parseFeatureDir('specs/003-example/tasks.md')).toEqual({ dir: '003-example', number: 3 })
    expect(parseFeatureDir('specs/003-example')).toEqual({ dir: '003-example', number: 3 })
    for (const bad of ['specs/example', 'specs/../003-x', 'docs/specs/003-x', 'specs/003-a b', 'specs/20260101-120000-x', 'specs/1234567-x']) {
      expect(parseFeatureDir(bad)).toBeNull()
    }
  })
})
