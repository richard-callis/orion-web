/**
 * DCO power probe (docs/design/dco-visibility.md §5.3): TCP and Redfish probes of the assets that have `probe` set,
 * then the power-window checks. Runs every minute; with no probed asset and no open window it writes nothing, and the
 * `power_probe` / `bmc` health rows are removed (not configured). BMC credentials come from Vault only.
 */
import { prisma } from '@/lib/db'
import { readVaultSecret } from '@/lib/vault'
import { BMC_VAULT_PATH, getConfigJson, type BmcSettings } from '@/lib/security/dco-config'
import { DCO_GLOBAL_SOURCES } from '@/lib/security/dco-sources'
import { bmcHttp, checkWindows, observe, redfishPower, tcpProbe, type Probe } from '@/lib/security/dco-power'

export async function runPowerProbe(now = new Date()): Promise<'skipped' | 'ok'> {
  const probed = (await prisma.asset.findMany({ where: { mergedIntoId: null } })).filter(a => a.probe && typeof a.probe === 'object')
  if (probed.length === 0 && (await prisma.powerWindowRun.count({ where: { closedAt: null } })) === 0) {
    await prisma.sourceHealth.deleteMany({ where: { source: { in: ['power_probe', 'bmc'] } } })
    return 'skipped'
  }
  const seen = (source: string, ok: boolean) => prisma.sourceHealth.upsert({
    where: { source }, update: ok ? { lastSeenAt: now } : {}, create: { source, lastSeenAt: now, staleAfterMs: DCO_GLOBAL_SOURCES[source] },
  })
  let creds: Record<string, string> | null = null
  const bmc = (await getConfigJson<BmcSettings>('dco.bmc')) ?? { verifyTls: true }
  if (probed.some(a => (a.probe as Probe).bmcRef)) creds = await readVaultSecret(BMC_VAULT_PATH).catch(() => null)
  let bmcSeen = false
  for (const a of probed) {
    const p = a.probe as Probe
    const reachable = p.tcpPort && a.primaryIp ? await tcpProbe(a.primaryIp, p.tcpPort) : null
    const power = p.bmcRef && creds?.username && creds.password ? await redfishPower(bmcHttp(p.bmcRef, bmc.verifyTls, bmc.caPem), { username: creds.username, password: creds.password }) : null
    if (power) bmcSeen = true
    if (reachable === null && power === null) continue // nothing answered a question: not a failed probe
    await observe(a, { reachable, power }, now)
  }
  if (probed.length) await seen('power_probe', true)
  if (probed.some(a => (a.probe as Probe).bmcRef)) await seen('bmc', bmcSeen)
  await checkWindows(now)
  return 'ok'
}
