import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { kubernetesTools } from './kubernetes'

// A stand-in kubectl that prints a node list larger than the 256 KB output cap.
const NODES = 400
let dir: string
const oldPath = process.env.PATH

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kubectl-'))
  const file = join(dir, 'kubectl')
  writeFileSync(file, `#!${process.execPath}
const items = Array.from({ length: ${NODES} }, (_, i) => ({ metadata: { name: 'node-' + i, labels: { pad: 'x'.repeat(1000) } } }))
process.stdout.write(JSON.stringify({ items }))
`)
  chmodSync(file, 0o755)
  process.env.PATH = `${dir}${delimiter}${oldPath}`
})

afterAll(() => {
  process.env.PATH = oldPath
  rmSync(dir, { recursive: true, force: true })
})

type Execute = (args: Record<string, unknown>, ctx?: { agentId?: string }) => Promise<string>
const get = kubernetesTools.find(t => t.name === 'kubectl_get')!.execute as Execute

describe('kubectl_get output size', () => {
  it('gives ORION the complete JSON, however many nodes there are', async () => {
    const out = await get({ resource: 'nodes', output: 'json' }, { agentId: 'orion-system' })
    expect(out.length).toBeGreaterThan(256 * 1024)
    expect(JSON.parse(out).items).toHaveLength(NODES)
  })

  it.each([
    ['an agent', { agentId: 'agent-1' }],
    ['a caller that does not say who it is', undefined],
  ])('still caps the JSON for %s', async (_who, ctx) => {
    expect(await get({ resource: 'nodes', output: 'json' }, ctx)).toMatch(/\[truncated — \d+ more characters omitted\]$/)
  })

  it('still caps every other format, for ORION too', async () => {
    expect(await get({ resource: 'nodes', output: 'yaml' }, { agentId: 'orion-system' })).toContain('[truncated —')
  })
})
