/** The generic Security settings route must never read or write dco.* keys (owned by the dco-sources route and the sync job). */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ rows: [] as Array<{ key: string; value: string }>, upserts: [] as string[] }))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({})) }))
vi.mock('@/lib/db', () => ({
  prisma: {
    securityConfig: {
      findMany: vi.fn(async ({ where }: any) => {
        const ex = where.key?.not?.startsWith as string | undefined
        return h.rows.filter(r => !ex || !r.key.startsWith(ex))
      }),
      upsert: vi.fn(async ({ create }: any) => { h.upserts.push(create.key) }),
    },
  },
}))

import { GET, PUT } from './route'

beforeEach(() => { h.rows = [{ key: 'elk.url', value: 'x' }, { key: 'dco.unifi', value: '{}' }]; h.upserts = [] })

describe('security config route', () => {
  it('GET leaves out dco.* keys', async () => {
    const { config } = await (await GET()).json()
    expect(Object.keys(config)).toEqual(['elk.url'])
  })

  it('PUT ignores dco.* keys and writes the rest', async () => {
    const res = await PUT(new Request('http://x', { method: 'PUT', body: JSON.stringify({ 'elk.url': 'y', 'dco.unifi': '{"enabled":true}' }) }))
    expect(h.upserts).toEqual(['elk.url'])
    expect(Object.keys((await res.json()).config)).toEqual(['elk.url'])
  })
})
