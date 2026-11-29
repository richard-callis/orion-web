/**
 * GET/PUT /api/monitoring/security/dco-sources: the Sources form for UniFi + VLANs
 * (docs/design/dco-visibility.md §7, §11). Credentials go to Vault only and are never returned.
 * Saving with enabled=true creates the `unifi` health row (lastSeenAt = now, one staleAfterMs
 * of grace); disabling deletes it, so an unconfigured source never alerts. The same holds per
 * environment for the k8s inventory toggle (`k8s.environmentIds`, health source `k8s_inventory`).
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { readVaultSecret, updateVaultSecret } from '@/lib/vault'
import { DCO_ENV_SOURCES, DCO_GLOBAL_SOURCES } from '@/lib/security/dco-sources'
import { getConfigJson, getVips, getVlans, setConfigJson, UNIFI_VAULT_PATH, type Backoff, type K8sSettings, type UnifiSettings, type UnifiStatus } from '@/lib/security/dco-config'
import type { Vlan } from '@/lib/security/dco-inventory'

export const dynamic = 'force-dynamic'

const HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$/
const SITE = /^[A-Za-z0-9_-]{1,64}$/
const ALLOW = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}:\d{1,5}$/
const validCidr = (c: unknown) => typeof c === 'string' && /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c) && c.split(/[./]/).every((n, i) => Number(n) <= (i < 4 ? 255 : 32))
const validIp = (v: unknown) => typeof v === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(v) && v.split('.').every(n => Number(n) <= 255)
const validHost = (h: string) => HOST.test(h) && Number(h.split(':')[1] ?? 0) <= 65535
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// Same set as the Source Health route and the sync job: a localhost environment is never seeded with dco_k8s_snapshot.
const K8S_ENV_TYPES = ['cluster']

export async function GET() {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const unifi = (await getConfigJson<UnifiSettings>('dco.unifi')) ?? { enabled: false, host: '', site: 'default', verifyTls: true }
  let hasCredentials: boolean | null = null
  let vaultError = false
  try { const creds = await readVaultSecret(UNIFI_VAULT_PATH); hasCredentials = !!(creds?.username && creds.password) } catch { vaultError = true }
  const envs = await prisma.environment.findMany({ where: { type: { in: K8S_ENV_TYPES } }, select: { id: true, name: true }, orderBy: { name: 'asc' } })
  const k8s = {
    // Environments deleted since the toggle was saved leave a stale id in the config: never shown, never sent back.
    environmentIds: ((await getConfigJson<K8sSettings>('dco.k8s'))?.environmentIds ?? []).filter(id => envs.some(e => e.id === id)), environments: envs,
    status: Object.fromEntries(await Promise.all(envs.map(async e => [e.id, await getConfigJson<UnifiStatus>(`dco.k8s.status.${e.id}`)]))),
    backoff: Object.fromEntries(await Promise.all(envs.map(async e => [e.id, await getConfigJson<Backoff>(`dco.k8s.backoff.${e.id}`)]))),
  }
  return NextResponse.json({
    unifi: { ...unifi, hasCredentials, ...(vaultError ? { vaultError } : {}) }, k8s,
    vlans: await getVlans(), vips: [...await getVips()],
    backoff: await getConfigJson<Backoff>('dco.unifi.backoff'), status: await getConfigJson<UnifiStatus>('dco.unifi.status'),
  })
}

export async function PUT(request: Request) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const body = await request.json().catch(() => null) as { unifi?: unknown; vlans?: unknown; vips?: unknown; k8s?: unknown } | null
  const bad = (error: string) => NextResponse.json({ error }, { status: 400 })
  if (!isObj(body)) return bad('Invalid JSON')

  // Validate everything first: a request rejected with 400 changes nothing.
  let vlans: Vlan[] | undefined
  if (body.vlans !== undefined) {
    const ok = Array.isArray(body.vlans) && body.vlans.every(v => isObj(v) && typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 64 && validCidr(v.cidr) &&
      ['trusted', 'iot', 'guest'].includes(v.trust as string) && (v.allow === undefined || (Array.isArray(v.allow) && v.allow.every(a => typeof a === 'string' && ALLOW.test(a)))))
    if (!ok) return bad('Each VLAN needs a name, an IPv4 CIDR, trust trusted|iot|guest and allow entries like 10.0.0.0/24:443')
    vlans = (body.vlans as Vlan[]).map(v => ({ name: v.name, cidr: v.cidr, trust: v.trust, allow: v.allow ?? [] }))
  }
  if (body.vips !== undefined && !(Array.isArray(body.vips) && body.vips.every(validIp))) return bad('vips must be a list of IPv4 addresses')

  let k8sIds: string[] | undefined
  if (body.k8s !== undefined) {
    const ids = isObj(body.k8s) ? body.k8s.environmentIds : undefined
    if (!(Array.isArray(ids) && ids.every(i => typeof i === 'string'))) return bad('k8s.environmentIds must be a list of environment ids')
    // Ids of environments that no longer exist (or are not clusters) are dropped, so a stale id cannot block every save.
    k8sIds = (await prisma.environment.findMany({ where: { id: { in: [...new Set(ids as string[])] }, type: { in: K8S_ENV_TYPES } }, select: { id: true } })).map(e => e.id)
  }

  let next: UnifiSettings | undefined
  let prev: UnifiSettings | undefined
  let creds: { username: string; password: string } | undefined
  if (body.unifi !== undefined) {
    if (!isObj(body.unifi)) return bad('unifi must be an object')
    const { username, password, enabled, host, site, verifyTls, caPem } = body.unifi
    if (enabled !== undefined && typeof enabled !== 'boolean') return bad('enabled must be true or false')
    if (verifyTls !== undefined && typeof verifyTls !== 'boolean') return bad('verifyTls must be true or false')
    if ((host !== undefined && typeof host !== 'string') || (site !== undefined && typeof site !== 'string')) return bad('host and site must be strings')
    if ((username !== undefined && typeof username !== 'string') || (password !== undefined && typeof password !== 'string')) return bad('username and password must be strings')
    if (caPem !== undefined && (typeof caPem !== 'string' || caPem.length > 16384 || (caPem !== '' && !caPem.includes('-----BEGIN CERTIFICATE-----')))) return bad('caPem must be a PEM certificate')
    prev = (await getConfigJson<UnifiSettings>('dco.unifi')) ?? { enabled: false, host: '', site: 'default', verifyTls: true }
    next = { enabled: enabled ?? prev.enabled, host: (host as string | undefined) ?? prev.host, site: (site as string | undefined) ?? prev.site, verifyTls: verifyTls ?? prev.verifyTls, caPem: (caPem as string | undefined) ?? prev.caPem }
    if (next.host && !validHost(next.host)) return bad('Invalid host')
    if (!SITE.test(next.site)) return bad('Invalid site')
    if ((username === undefined) !== (password === undefined)) return bad('Send username and password together')
    if (username !== undefined && (!(username as string).trim() || !(password as string))) return bad('username and password must not be empty')
    if (username !== undefined && password !== undefined) creds = { username: username as string, password: password as string }
  }

  try {
    if (next && next.enabled) {
      const have = creds ?? await readVaultSecret(UNIFI_VAULT_PATH)
      if (!(next.host && have?.username && have.password)) return bad('Enabling UniFi needs a host and credentials')
    }
    if (creds) await updateVaultSecret(UNIFI_VAULT_PATH, creds)
  } catch { return NextResponse.json({ error: 'Could not reach Vault' }, { status: 502 }) }

  if (vlans) await setConfigJson('dco.vlans', vlans)
  if (body.vips !== undefined) await setConfigJson('dco.vips', body.vips)
  if (next && prev) {
    // New credentials, or a corrected host/site, end any back-off.
    if (creds || next.host !== prev.host || next.site !== prev.site) await setConfigJson('dco.unifi.backoff', { until: new Date(0).toISOString(), failures: 0 })
    await setConfigJson('dco.unifi', next)
    if (next.enabled) {
      // update: {} - only creation sets lastSeenAt; re-saving must not make a stale source look healthy
      await prisma.sourceHealth.upsert({ where: { source: 'unifi' }, update: {}, create: { source: 'unifi', lastSeenAt: new Date(), staleAfterMs: DCO_GLOBAL_SOURCES.unifi } })
    } else await prisma.sourceHealth.deleteMany({ where: { source: 'unifi' } })
  }
  if (k8sIds) {
    const was = (await getConfigJson<K8sSettings>('dco.k8s'))?.environmentIds ?? []
    await setConfigJson('dco.k8s', { environmentIds: k8sIds })
    for (const id of k8sIds.filter(i => !was.includes(i))) {
      // A newly enabled environment starts without back-off; as for UniFi, only creation sets lastSeenAt.
      await setConfigJson(`dco.k8s.backoff.${id}`, { until: new Date(0).toISOString(), failures: 0 })
      await setConfigJson(`dco.k8s.status.${id}`, { lastOkAt: null, lastError: null, lastErrorAt: null })
      await setConfigJson(`dco.backup.baselined.${id}`, false) // its backup rows are gone: the first sync is a fresh baseline
      await prisma.environmentSourceHealth.upsert({ where: { environmentId_source: { environmentId: id, source: 'k8s_inventory' } }, update: {}, create: { environmentId: id, source: 'k8s_inventory', lastSeenAt: new Date(), staleAfterMs: DCO_ENV_SOURCES.k8s_inventory } })
    }
    await prisma.environmentSourceHealth.deleteMany({ where: { source: { in: ['k8s_inventory', 'longhorn_backups'] }, environmentId: { notIn: k8sIds } } })
    await prisma.backupJob.deleteMany({ where: { environmentId: { notIn: k8sIds } } })
  }
  return GET()
}
