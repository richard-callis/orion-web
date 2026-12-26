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
  return r.ok ? '' : r.errors.join('; ')
}

describe('parseTasks', () => {
  it('reads slices, dependencies, [P], paths, estimates and checkboxes', () => {
    const slices = slicesOf(tasks.replaceAll('\n', '\r\n'))
    expect(slices.map(s => [s.key, s.dependsOn, s.parallel, s.estimateAdded, s.tasksDone, s.tasksTotal])).toEqual([
      ['S1', [], false, 120, 1, 2],
      ['S2', ['S1'], true, 180, 0, 1],
      ['S3', ['S1', 'S2'], false, 90, 0, 1],
    ])
    expect(slices[0]).toMatchObject({ title: 'Foundation', generated: ['package-lock.json'] })
    expect(slices[1].files).toEqual(['apps/web/src/app/api/example/[id]/route.ts'])
    const waves = computeWaves(slices.map(s => ({ id: s.key, dependsOn: s.dependsOn })))
    expect([...waves.values()]).toEqual([0, 1, 2])
  })

  it('accepts the example in the factory preset (fails if the format drifts)', () => {
    const preset = read('../../../../../.specify/presets/factory/templates/tasks-template.md')
    const example = /```\n(## Slice[\s\S]*?)```/.exec(preset)![1]
    expect(slicesOf(example.replace('depends: S1', 'depends: none'))[0]).toMatchObject({ key: 'S2', tasksTotal: 2 })
  })

  it.each<[string, string, string, string]>([
    ['unknown dependency', 'depends: S1, S2', 'depends: S7', 'S3: unknown dependency S7'],
    ['cycle', 'depends: none', 'depends: S3', 'dependency cycle blocks S1, S2, S3'],
    ['self dependency', 'depends: S1, S2', 'depends: S3', 'dependency cycle blocks S3'],
    ['duplicate key', 'Slice S3', 'Slice S2', 'S2: duplicate slice key'],
    ['missing estimate', 'est: +90 lines', '', 'S3: missing or invalid estimate'],
    ['zero estimate', '+90 lines', '+0 lines', 'S3: missing or invalid estimate'],
    ['missing depends', 'depends: S1, S2', '', 'S3: missing depends:'],
    ['bad dependency list', 'depends: S1, S2', 'depends: S1 S2', 'S3: malformed slice header'],
    ['wrong heading level', '## Slice S3', '### Slice S3', 'malformed slice header'],
    ['phase heading', '## Slice S3:', '## Phase 3:', 'task line outside a slice'],
    ['missing Files', 'Files: apps/web/src/lib/example-remove.ts', '', 'S3: missing Files:'],
    ['wrapped Files', 'example.test.ts\n', 'example.test.ts,\n', 'invalid or repeated Files: line'],
    ['path escape', 'lib/example-remove.ts\n', '../../x.ts\n', 'invalid or repeated Files: line'],
    ['absolute path', 'Files: apps', 'Files: /apps', 'invalid or repeated Files: line'],
    ['no task lines', '- [ ] T004', 'T004', 'S3: no task lines'],
    ['malformed task', '- [ ] T004', '- [ ] TXXX', 'malformed task line'],
    ['duplicate task id', 'T004', 'T003', 'duplicate task id T003'],
    ['unclosed fence', 'ignored\n```', 'ignored', 'unclosed code fence'],
  ])('rejects: %s', (_name, from, to, error) => {
    expect(tasks).toContain(from)
    expect(errorsOf(tasks.replace(from, to))).toContain(error)
  })

  it('rejects zero slices, too many slices and oversized input', () => {
    expect(errorsOf('# Tasks: Example\n')).toBe('no slices')
    const many = Array.from({ length: LIMITS.slices + 1 }, (_, i) => `## Slice S${i + 1}: x depends: none est: +1 lines`)
    expect(errorsOf(many.join('\n'))).toContain('more than')
    expect(errorsOf('x'.repeat(LIMITS.chars + 1))).toContain('characters')
  })
})

describe('parseClarifications and parseFeatureDir', () => {
  it('finds markers left in spec.md, wrapped or bare', () => {
    const spec = '# Spec\n- **FR-006**: via [NEEDS CLARIFICATION: which\nmethod?]\n<!-- [NEEDS CLARIFICATION] -->\n'
    expect(parseClarifications(spec)).toEqual({ ok: true, markers: [{ line: 2, question: 'which method?' }, { line: 4, question: '' }] })
    expect(parseClarifications('# Spec\n')).toEqual({ ok: true, markers: [] })
    expect(parseClarifications('x'.repeat(LIMITS.chars + 1)).ok).toBe(false)
  })
  it('takes the feature directory from a specs/ path only', () => {
    expect(parseFeatureDir('specs/003-example/tasks.md')).toEqual({ dir: '003-example', number: 3 })
    for (const bad of ['specs/example', 'specs/../003-x', 'docs/specs/003-x', 'specs/003-a b', 'specs/20260101-120000-x']) {
      expect(parseFeatureDir(bad)).toBeNull()
    }
  })
})
