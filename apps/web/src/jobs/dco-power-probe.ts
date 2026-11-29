/**
 * DCO power probe (docs/design/dco-visibility.md §5.3): TCP and Redfish probes of the assets that have `probe` set,
 * then the power-window checks. Runs every minute; with no probed asset and no open window it writes nothing, and the
 * `power_probe` / `bmc` health rows are removed (not configured). BMC credentials come from Vault only.
 */
import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'
import { readVaultSecret } from '@/lib/vault'
import { BMC_VAULT_PATH, getConfigJson, type BmcSettings } from '@/lib/security/dco-config'
import { DCO_GLOBAL_SOURCES } from '@/lib/security/dco-sources'
import { bmcHttp, checkWindows, observe, redfishPower, tcpProbe, type Probe } from '@/lib/security/dco-power'

const warned = new Set<string>()
const warnOnce = (id: string, reason: string) => { if (!warned.has(`${id}:${reason}`)) { warned.add(`${id}:${reason}`); console.warn(`[dco-power] asset ${id}: ${reason}`) } }
/** `Asset.probe` is hand-entered: a bad port or BMC reference must not stop the other probes or the window checks. */
const validProbe = (p: Probe) => (p.tcpPort === undefined || (Number.isInteger(p.tcpPort) && p.tcpPort >= 1 && p.tcpPort <= 65535)) && (p.bmcRef === undefined || (typeof p.bmcRef === 'string' && p.bmcRef.length > 0))

export async function runPowerProbe(now = new Date()): Promise<'skipped' | 'ok'> {
  const probed = (await prisma.asset.findMany({ where: { mergedIntoId: null, NOT: { probe: { equals: Prisma.DbNull } } } })).filter(a => {
    if (!a.probe || typeof a.probe !== 'object' || Array.isArray(a.probe)) return false
    if (validProbe(a.probe as Probe)) return true
    warnOnce(a.id, 'invalid probe (tcpPort must be 1-65535, bmcRef a non-empty string): skipped')
    return false
  })
  if (probed.length === 0 && (await prisma.powerWindowRun.count({ where: { closedAt: null } })) === 0) {
    await prisma.sourceHealth.deleteMany({ where: { source: { in: ['power_probe', 'bmc'] } } })
    return 'skipped'
  }
  const seen = (source: string, ok: boolean) => prisma.sourceHealth.upsert({
    where: { source }, update: ok ? { lastSeenAt: now } : {}, create: { source, lastSeenAt: now, staleAfterMs: DCO_GLOBAL_SOURCES[source] },
  })
  try {
    let creds: Record<string, string> | null = null
    const bmc = (await getConfigJson<BmcSettings>('dco.bmc')) ?? { verifyTls: true }
    const hasBmc = probed.some(a => (a.probe as Probe).bmcRef)
    if (hasBmc) creds = await readVaultSecret(BMC_VAULT_PATH).catch(() => null)
    let bmcSeen = false
    for (const a of probed) {
      try {
        const p = a.probe as Probe
        if (p.tcpPort && !a.primaryIp) warnOnce(a.id, 'tcpPort is set but the asset has no primary IP: not probed')
        if (p.bmcRef && !(creds?.username && creds.password)) warnOnce(a.id, 'bmcRef is set but the Vault BMC secret has no username/password: not probed')
        const reachable = p.tcpPort && a.primaryIp ? await tcpProbe(a.primaryIp, p.tcpPort) : null
        const power = p.bmcRef && creds?.username && creds.password ? await redfishPower(bmcHttp(p.bmcRef, bmc.verifyTls, bmc.caPem), { username: creds.username, password: creds.password }) : null
        if (power) bmcSeen = true
        if (reachable === null && power === null) continue // nothing answered a question: not a failed probe
        await observe(a, { reachable, power }, now)
      } catch (e) { console.error(`[dco-power] asset ${a.id}: probe failed`, e instanceof Error ? e.message : e) }
    }
    if (probed.length) await seen('power_probe', true)
    else await prisma.sourceHealth.deleteMany({ where: { source: 'power_probe' } })
    if (hasBmc) await seen('bmc', bmcSeen)
    else await prisma.sourceHealth.deleteMany({ where: { source: 'bmc' } })
  } finally {
    await checkWindows(now) // always: an open run that nobody closes must keep alerting whatever the probes do
  }
  return 'ok'
}
