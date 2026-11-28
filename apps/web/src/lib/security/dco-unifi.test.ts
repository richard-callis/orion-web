import { describe, it, expect } from 'vitest'
import { backoffMs, fetchUnifi, UnifiBackoffError, type Http } from './dco-unifi'

const creds = { host: '10.0.0.1', site: 'default', verifyTls: false, username: 'viewer', password: 'pw' }
const ok = (data: unknown[]) => ({ status: 200, headers: {}, body: JSON.stringify({ data }) })

function script(answers: Record<string, { status: number; headers?: Record<string, string | string[]>; body?: string }>) {
  const calls: string[] = []
  const http: Http = async req => {
    calls.push(`${req.method} ${req.path}`)
    const hit = Object.entries(answers).find(([p]) => req.path.endsWith(p))?.[1]
    return { status: hit?.status ?? 200, headers: hit?.headers ?? {}, body: hit?.body ?? JSON.stringify({ data: [] }) }
  }
  return { http, calls }
}

describe('fetchUnifi', () => {
  it('logs in once, reads the four endpoints with the session, then logs out', async () => {
    const seen: Array<Record<string, string>> = []
    const calls: string[] = []
    const http: Http = async req => {
      calls.push(`${req.method} ${req.path}`); seen.push(req.headers)
      if (req.path === '/api/auth/login') return { status: 200, headers: { 'set-cookie': ['TOKEN=abc; path=/; httponly'], 'x-csrf-token': 'csrf1' }, body: '{}' }
      return ok([{ mac: 'aa:bb:cc:00:00:01' }])
    }
    const d = await fetchUnifi(creds, http)
    expect(d.clients).toHaveLength(1)
    expect(calls).toEqual(['POST /api/auth/login', 'GET /proxy/network/api/s/default/stat/sta', 'GET /proxy/network/api/s/default/rest/user', 'GET /proxy/network/api/s/default/stat/device', 'GET /proxy/network/api/s/default/rest/networkconf', 'POST /api/auth/logout'])
    expect(seen[1]).toMatchObject({ Cookie: 'TOKEN=abc', 'X-Csrf-Token': 'csrf1' })
  })

  it.each([429, 403, 401])('login answered %i: back-off error, no data request, no retry', async status => {
    const { http, calls } = script({ '/api/auth/login': { status } })
    await expect(fetchUnifi(creds, http)).rejects.toBeInstanceOf(UnifiBackoffError)
    expect(calls).toEqual(['POST /api/auth/login'])
  })

  it('a rate limit on a data request still logs out and is not retried', async () => {
    const { http, calls } = script({ '/stat/device': { status: 429 } })
    await expect(fetchUnifi(creds, http)).rejects.toBeInstanceOf(UnifiBackoffError)
    expect(calls.filter(c => c.includes('stat/device'))).toHaveLength(1)
    expect(calls.at(-1)).toBe('POST /api/auth/logout')
  })

  it('other failures are plain errors (no back-off)', async () => {
    const { http } = script({ '/api/auth/login': { status: 500 } })
    await expect(fetchUnifi(creds, http)).rejects.not.toBeInstanceOf(UnifiBackoffError)
  })
})

describe('backoffMs', () => {
  it('starts at 15 min, doubles, and caps at 6 h', () => {
    expect([1, 2, 3].map(backoffMs)).toEqual([15, 30, 60].map(m => m * 60_000))
    expect(backoffMs(20)).toBe(6 * 3_600_000)
  })
})
