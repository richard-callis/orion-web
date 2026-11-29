import { describe, it, expect, vi } from 'vitest'
import { deploymentStatusTool } from './deployment'
import { getToolDefinition } from '@/lib/tool-registry'

const type = 'cluster'
const metadata = { argocd: { reportedAt: new Date().toISOString(), applications: [{ name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy', revision: 'abc1234', images: ['ghcr.io/example/web:abc1234'] }] } }
const ctx = (links: string[] | null, extra: object = {}) => ({
  agentId: links ? 'ag1' : undefined, userId: links ? undefined : 'u1',
  prisma: {
    agentEnvironment: { findMany: vi.fn(async () => (links ?? []).map(environmentId => ({ environmentId }))) },
    environment: { findFirst: vi.fn(async ({ where }: any) => [{ id: 'e1', name: 'prod', type, metadata }, { id: 'e2', name: 'other', type, metadata }].find(e => where.OR.some((o: any) => o.id === e.id || o.name?.equals === e.name)) ?? null) },
  }, ...extra,
}) as any
const call = (args: object, c: unknown) => deploymentStatusTool.handler(args, c as any)

describe('deployment_status tool', () => {
  it('is a registered read-tier tool: no write path, no gateway call', () => {
    expect(getToolDefinition('deployment_status')).toMatchObject({ tier: 'read', parallelSafe: true })
    expect(Object.keys(deploymentStatusTool.inputSchema.properties as object)).toEqual(['app', 'environment_id', 'expectedRevision', 'expectedImage', 'since'])
  })

  it('a linked agent gets the verdict, defaulting to its single environment, with expectations matched', async () => {
    const out = JSON.parse(await call({ app: 'web', expectedImage: 'ghcr.io/example/web:abc1234' }, ctx(['e1'])))
    expect(out).toMatchObject({ verdict: 'healthy', environment: { id: 'e1' }, expected: { image: { matched: true } } })
  })

  it('an agent cannot read an environment it is not linked to, by id or by name', async () => {
    for (const ref of ['e2', 'OTHER']) expect(await call({ app: 'web', environment_id: ref }, ctx(['e1']))).toMatch(/not found or not linked/)
  })

  it('an agent with several links must name the environment; missing app is an error', async () => {
    expect(await call({ app: 'web' }, ctx(['e1', 'e2']))).toMatch(/environment_id is required/)
    expect(await call({}, ctx(['e1']))).toMatch(/app is required/)
  })

  it('rejects an expectedRevision that is not 7-40 hex chars, and an invalid since', async () => {
    expect(await call({ app: 'web', expectedRevision: 'abc' }, ctx(['e1']))).toBe('Error: expectedRevision must be 7-40 hex chars (the GitOps repo commit)')
    expect(await call({ app: 'web', expectedRevision: 'not-a-sha-at-all' }, ctx(['e1']))).toMatch(/expectedRevision must be/)
    expect(await call({ app: 'web', since: 'yesterday-ish' }, ctx(['e1']))).toMatch(/since must be/)
    expect(JSON.parse(await call({ app: 'web', expectedRevision: 'abc1234' }, ctx(['e1']))).verdict).toBe('healthy')
  })

  it('errors for a signed-in user do not mention agent links', async () => {
    expect(await call({ app: 'web', environment_id: 'nope' }, ctx(null))).toBe('Error: environment "nope" not found')
    expect(await call({ app: 'web' }, ctx(null))).toBe('Error: environment_id is required')
  })

  it('a signed-in user (chat) may name any environment', async () => {
    expect(JSON.parse(await call({ app: 'web', environment_id: 'prod' }, ctx(null))).verdict).toBe('healthy')
  })
})
