/**
 * GET/PUT /api/monitoring/security/dco-sources: the Sources form for UniFi + VLANs
 * (docs/design/dco-visibility.md §7, §11). Credentials go to Vault only and are never returned.
 * Saving with enabled=true creates the `unifi` health row (lastSeenAt = now, one staleAfterMs
 * of grace); disabling deletes it, so an unconfigured source never alerts.
 */
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { readVaultSecret, updateVaultSecret } from '@/lib/vault'
import { DCO_GLOBAL_SOURCES } from '@/lib/security/dco-sources'
import { getConfigJson, getVlans, setConfigJson, UNIFI_VAULT_PATH, type UnifiSettings } from '@/lib/security/dco-config'
import type { Vlan } from '@/lib/security/dco-inventory'

export const dynamic = 'force-dynamic'

const HOST = /^[A-Za-z0-9.-]+(:\d{1,5})?$/
const SITE = /^[A-Za-z0-9_-]{1,64}$/
const validCidr = (c: unknown) => typeof c === 'string' && /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(c) && c.split(/[./]/).every((n, i) => Number(n) <= (i < 4 ? 255 : 32))

export async function GET() {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const unifi = (await getConfigJson<UnifiSettings>('dco.unifi')) ?? { enabled: false, host: '', site: 'default', verifyTls: true }
  const creds = await readVaultSecret(UNIFI_VAULT_PATH).catch(() => null)
  return NextResponse.json({ unifi: { ...unifi, hasCredentials: !!(creds?.username && creds.password) }, vlans: await getVlans() })
}

export async function PUT(request: Request) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const body = await request.json().catch(() => null) as { unifi?: Partial<UnifiSettings> & { username?: string; password?: string }; vlans?: Vlan[] } | null
  const bad = (error: string) => NextResponse.json({ error }, { status: 400 })
  if (!body) return bad('Invalid JSON')

  if (body.vlans) {
    if (!body.vlans.every(v => v.name && validCidr(v.cidr) && ['trusted', 'iot', 'guest'].includes(v.trust))) return bad('Each VLAN needs a name, an IPv4 CIDR and trust trusted|iot|guest')
    await setConfigJson('dco.vlans', body.vlans.map(v => ({ name: v.name, cidr: v.cidr, trust: v.trust, allow: v.allow ?? [] })))
  }
  if (body.unifi) {
    const { username, password, ...s } = body.unifi
    const prev = (await getConfigJson<UnifiSettings>('dco.unifi')) ?? { enabled: false, host: '', site: 'default', verifyTls: true }
    const next: UnifiSettings = { enabled: s.enabled ?? prev.enabled, host: s.host ?? prev.host, site: s.site ?? prev.site, verifyTls: s.verifyTls ?? prev.verifyTls }
    if (next.host && !HOST.test(next.host)) return bad('Invalid host')
    if (!SITE.test(next.site)) return bad('Invalid site')
    if ((username === undefined) !== (password === undefined)) return bad('Send username and password together')
    try {
      if (username !== undefined && password !== undefined) { await updateVaultSecret(UNIFI_VAULT_PATH, { username, password }); await setConfigJson('dco.unifi.backoff', { until: new Date(0).toISOString(), failures: 0 }) }
      const creds = await readVaultSecret(UNIFI_VAULT_PATH).catch(() => null)
      if (next.enabled && !(next.host && creds?.username && creds.password)) return bad('Enabling UniFi needs a host and credentials')
    } catch { return NextResponse.json({ error: 'Could not write credentials to Vault' }, { status: 502 }) }
    await setConfigJson('dco.unifi', next)
    if (next.enabled) {
      await prisma.sourceHealth.upsert({ where: { source: 'unifi' }, update: { lastSeenAt: new Date() }, create: { source: 'unifi', lastSeenAt: new Date(), staleAfterMs: DCO_GLOBAL_SOURCES.unifi } })
    } else await prisma.sourceHealth.deleteMany({ where: { source: 'unifi' } })
  }
  return GET()
}
