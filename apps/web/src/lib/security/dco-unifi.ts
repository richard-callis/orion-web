/**
 * UniFi OS (Network 11.x) read-only client for the DCO inventory sync
 * (docs/design/dco-visibility.md §5.1, §10). One session per run: login, four GETs, logout.
 * A 429 (login rate limit), 403 or 401 (bad credentials / no permission) throws UnifiBackoffError:
 * the caller backs off instead of retrying. Nothing here is ever retried.
 */
import https from 'node:https'
import tls from 'node:tls'
import { X509Certificate } from 'node:crypto'

export interface UnifiConn { host: string; site: string; verifyTls: boolean; caPem?: string }
export interface UnifiCreds extends UnifiConn { username: string; password: string }
export type Http = (req: { method: string; path: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>

export interface UnifiData {
  clients: Array<{ mac: string; ip?: string; hostname?: string; name?: string; oui?: string }>
  users: Array<{ mac: string; name?: string; use_fixedip?: boolean }>
  devices: Array<{ mac: string; ip?: string; name?: string; model?: string; ethernet_table?: Array<{ mac?: string }> }>
  networks: Array<{ name: string; ip_subnet?: string; purpose?: string }>
}

export class UnifiBackoffError extends Error {
  constructor(public status: number) { super(`UniFi responded ${status}`); this.name = 'UnifiBackoffError' }
}

/** 15 min after the first rate-limit/forbidden answer, doubling per consecutive failure, capped at 6 h. */
export const backoffMs = (failures: number): number => Math.min(15 * 60_000 * 2 ** Math.max(0, failures - 1), 6 * 3_600_000)

/** TLS options for the controller. With a pinned certificate the exact cert is the identity: the UDM's own certificate does not list its IP or LAN name. */
export function tlsOptions(c: UnifiConn): https.RequestOptions {
  if (!c.caPem) return { rejectUnauthorized: c.verifyTls }
  const pinned = new X509Certificate(c.caPem)
  return {
    rejectUnauthorized: c.verifyTls, ca: c.caPem,
    checkServerIdentity: (host, cert) => (cert.fingerprint256 === pinned.fingerprint256 ? undefined : tls.checkServerIdentity(host, cert)),
  }
}

export const nodeHttp = (c: UnifiConn): Http => req => new Promise((resolve, reject) => {
  const [hostname, port] = c.host.split(':')
  const r = https.request({ hostname, port: port || 443, path: req.path, method: req.method, headers: req.headers, ...tlsOptions(c), timeout: 15_000 }, res => {
    const chunks: Buffer[] = []
    res.on('data', (d: Buffer) => chunks.push(d))
    res.on('end', () => resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
  })
  r.on('error', reject)
  r.on('timeout', () => r.destroy(new Error('UniFi request timed out')))
  r.end(req.body)
})

export async function fetchUnifi(c: UnifiCreds, http: Http = nodeHttp(c)): Promise<UnifiData> {
  const check = (status: number, what: string) => {
    if (status === 429 || status === 403 || status === 401) throw new UnifiBackoffError(status)
    if (status !== 200) throw new Error(`UniFi ${what} responded ${status}`)
  }
  const login = await http({ method: 'POST', path: '/api/auth/login', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: c.username, password: c.password }) })
  check(login.status, 'login')
  const cookie = [login.headers['set-cookie'] ?? []].flat().map(s => s.split(';')[0]).join('; ')
  const headers = { Cookie: cookie, 'X-Csrf-Token': String(login.headers['x-csrf-token'] ?? '') }
  const get = async <T>(p: string): Promise<T[]> => {
    const r = await http({ method: 'GET', path: `/proxy/network/api/s/${encodeURIComponent(c.site)}/${p}`, headers })
    check(r.status, p)
    return (JSON.parse(r.body) as { data?: T[] }).data ?? []
  }
  try {
    const clients = await get<UnifiData['clients'][number]>('stat/sta')
    const users = await get<UnifiData['users'][number]>('rest/user')
    const devices = await get<UnifiData['devices'][number]>('stat/device')
    const networks = await get<UnifiData['networks'][number]>('rest/networkconf')
    return { clients, users, devices, networks }
  } finally {
    await http({ method: 'POST', path: '/api/auth/logout', headers }).catch(() => {})
  }
}
