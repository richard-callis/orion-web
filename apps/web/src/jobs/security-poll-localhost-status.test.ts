/** ELK and ntopng are read directly, not through the gateway: an environment whose gateway ORION cannot reach (`error`) keeps being polled. */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.hoisted(() => { process.env.ELK_URL = 'http://elk.example.com:9200'; process.env.NTOPNG_URL = 'http://ntopng.example.com:3000' })
const h = vi.hoisted(() => ({ wheres: [] as any[] }))
vi.mock('@/lib/db', () => ({
  prisma: { environment: { findMany: async ({ where }: any) => { h.wheres.push(where); return [] } } },
}))

import { runElkPollerAll } from './security-poll-elk'
import { runNtopngPollerAll } from './security-poll-ntopng'

beforeEach(() => { h.wheres = [] })

describe('localhost pollers and the environment status', () => {
  it.each([['ELK', runElkPollerAll], ['ntopng', runNtopngPollerAll]])('%s polls connected and error environments', async (_n, run) => {
    await run()
    expect(h.wheres).toEqual([{ type: 'localhost', status: { in: ['connected', 'error'] } }])
  })
})
