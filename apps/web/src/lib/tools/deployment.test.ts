import { describe, it, expect, vi } from 'vitest'
import { deploymentStatusTool } from './deployment'
import { getToolDefinition } from '@/lib/tool-registry'

const metadata = { argocd: { reportedAt: new Date().toISOString(), applications: [{ name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy', revision: 'abc1234', images: ['ghcr.io/example/web:abc1234'] }] } }
const ctx = (links: string[] | null, extra: object = {}) => ({
  agentId: links ? 'ag1' : undefined, userId: links ? undefined : 'u1',
  prisma: {
    agentEnvironment: { findMany: vi.fn(async () => (links ?? []).map(environmentId => ({ environmentId }))) },
    environment: { findFirst: vi.fn(async ({ where }: any) => [{ id: 'e1', name: 'prod', metadata }, { id: 'e2', name: 'other', metadata }].find(e => where.OR.some((o: any) => o.id === e.id || o.name?.equals === e.name)) ?? null) },
  }, ...extra,
}) as any
const call = (args: object, c: unknown) => deploymentStatusTool.handler(args, c as any)

describe('deployment_status tool', () => {
  it('is a registered read-tier tool: no write path, no gateway call', () => {
    expect(getToolDefinition('deployment_status')).toMatchObject({ tier: 'read', parallelSafe: true })
    expect(Object.keys(deploymentStatusTool.inputSchema.properties as object)).toEqual(['app', 'environment_id', 'expectedRevision', 'expectedImage'])
  })

  it('a linked agent gets the verdict, defaulting to its single environment, with expectations matched', async () => {
    const out = JSON.parse(await call({ app: 'web', expectedImage: 'ghcr.io/example/web:abc1234' }, ctx(['e1'])))
    expect(out).toMatchObject({ verdict: 'healthy', environment: { id: 'e1' }, expected: { matched: true } })
  })

  it('an agent cannot read an environment it is not linked to, by id or by name', async () => {
    for (const ref of ['e2', 'OTHER']) expect(await call({ app: 'web', environment_id: ref }, ctx(['e1']))).toMatch(/not found or not linked/)
  })

  it('an agent with several links must name the environment; missing app is an error', async () => {
    expect(await call({ app: 'web' }, ctx(['e1', 'e2']))).toMatch(/environment_id is required/)
    expect(await call({}, ctx(['e1']))).toMatch(/app is required/)
  })

  it('a signed-in user (chat) may name any environment', async () => {
    expect(JSON.parse(await call({ app: 'web', environment_id: 'prod' }, ctx(null))).verdict).toBe('healthy')
  })
})
