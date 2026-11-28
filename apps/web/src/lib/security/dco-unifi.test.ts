import { describe, it, expect } from 'vitest'
import { X509Certificate } from 'node:crypto'
import { backoffMs, fetchUnifi, tlsOptions, UnifiBackoffError, type Http } from './dco-unifi'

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

// A throwaway self-signed certificate (CN=controller.example.com, no private key).
const PINNED_PEM = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUFVPmfOgNk83mFNA6YTn35xAhgNowDQYJKoZIhvcNAQEL
BQAwITEfMB0GA1UEAwwWY29udHJvbGxlci5leGFtcGxlLmNvbTAgFw0yNjExMjgy
MjIwMDlaGA8yMTI2MTEwNDIyMjAwOVowITEfMB0GA1UEAwwWY29udHJvbGxlci5l
eGFtcGxlLmNvbTCCASIwDQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAPFT3GpT
qJGGUvJFWQliRjfNZcuz2HbtlfAtSmZlMUF2rHzVgQ/Vch0746LItWhUOqaLiajx
qNeU+qIMURIlPQK+aUimIPOeF3E6gUoh64yyhkHys0QpkGl8rlZeryskCdvsWAcE
p7BxGPkuaHwa45IPevE0G6jQM1QUb84sheGY9TDpx5fBMqrJ+IauS5NqXPKMpHei
/fF3ZkBjqeISVAZdJtAPKvjJozC13zaoU1hXLq/EF9xOwCmGRlP8dNo7s6DzKH79
6d3N0gqMOUkh05ofP4q8+3xKgdxFYbsu+zUXSLeSOl+E/3rw08OoM520CT6fNlxH
q2yKT2X7Dcro8OMCAwEAAaNTMFEwHQYDVR0OBBYEFNfe32v3yIbER01xfNXTBQpq
SGJ9MB8GA1UdIwQYMBaAFNfe32v3yIbER01xfNXTBQpqSGJ9MA8GA1UdEwEB/wQF
MAMBAf8wDQYJKoZIhvcNAQELBQADggEBAFov4mwwCkilTPdXVMuToijWq6CaCBZ4
ByZCq8ZYPsov6eC7+cxs8iVL9icEGJP5cqdSqsVhQqOUGAOFwl2VtCUJU/ntJhYm
2gs8DDLEi8dpODVfyx2LkYvMd+m50hrpGpLyBJOCykxZ/4vOXaRa7jRmQ8aoDNND
JfW6dvydkodIylsJw44luoiPWvaGHdXyulOhTNTMk0IVX9cwc3+tQEm5+4qFbWNm
DfZuiCbm0Ntgf5SiLgMjgNOKz/LQtgi+sUAILhnOC6flFXGSik2XHVtQpRY3LRIY
BoZ1rHXMegrdzyNCetbS9qBtExMWfetq7eTrfsKNi0xNVHVACn1pOog=
-----END CERTIFICATE-----
`

describe('tlsOptions', () => {
  it('without a pinned certificate only the verify flag is passed', () => {
    expect(tlsOptions({ host: '10.0.0.1', site: 'default', verifyTls: true })).toEqual({ rejectUnauthorized: true })
  })

  it('with a pinned certificate it is the CA and the exact cert is accepted without a name match', () => {
    const o = tlsOptions({ host: '10.0.0.1', site: 'default', verifyTls: true, caPem: PINNED_PEM })
    expect(o.ca).toBe(PINNED_PEM)
    const cert = new X509Certificate(PINNED_PEM)
    expect(o.checkServerIdentity!('10.0.0.1', { fingerprint256: cert.fingerprint256 } as any)).toBeUndefined()
  })

  it('a different certificate falls back to the normal name check and fails for an unlisted IP', () => {
    const o = tlsOptions({ host: '10.0.0.1', site: 'default', verifyTls: true, caPem: PINNED_PEM })
    const other = { fingerprint256: 'AA:BB', subject: { CN: 'other.example.com' }, subjectaltname: 'DNS:other.example.com' }
    expect(o.checkServerIdentity!('10.0.0.1', other as any)).toBeInstanceOf(Error)
  })
})
