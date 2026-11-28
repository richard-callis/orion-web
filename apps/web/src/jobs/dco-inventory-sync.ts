/**
 * DCO UniFi inventory sync (docs/design/dco-visibility.md §5.1, §11). Runs only when the
 * settings API enabled it and Vault holds the credentials; otherwise it returns before any
 * write. A 429/403 backs off (persisted, doubling) and is never retried early.
 */
import { prisma } from '@/lib/db'
import { readVaultSecret } from '@/lib/vault'
import { backoffMs, fetchUnifi, UnifiBackoffError } from '@/lib/security/dco-unifi'
import { syncUnifi } from '@/lib/security/dco-inventory'
import { getConfigJson, getVips, getVlans, setConfigJson, UNIFI_VAULT_PATH, type Backoff, type UnifiSettings, type UnifiStatus } from '@/lib/security/dco-config'

export type UnifiRun = 'skipped' | 'backoff' | 'ok' | 'error'

export async function runUnifiSync(): Promise<UnifiRun> {
  const cfg = await getConfigJson<UnifiSettings>('dco.unifi')
  if (!cfg?.enabled || !cfg.host) return 'skipped'
  const bo = await getConfigJson<Backoff>('dco.unifi.backoff')
  if (bo && Date.parse(bo.until) > Date.now()) return 'backoff'
  const prev = (await getConfigJson<UnifiStatus>('dco.unifi.status')) ?? { lastOkAt: null, lastError: null, lastErrorAt: null }
  const fail = async (msg: string) => { await setConfigJson('dco.unifi.status', { ...prev, lastError: msg, lastErrorAt: new Date().toISOString() }) }
  let creds: Record<string, string> | null
  try { creds = await readVaultSecret(UNIFI_VAULT_PATH) } catch (e) {
    const msg = `Vault read failed: ${e instanceof Error ? e.message : String(e)}`
    console.warn(`[dco] ${msg}`)
    await fail(msg)
    return 'error'
  }
  if (!creds?.username || !creds.password) return 'skipped'
  try {
    const data = await fetchUnifi({ host: cfg.host, site: cfg.site || 'default', verifyTls: cfg.verifyTls, caPem: cfg.caPem, username: creds.username, password: creds.password })
    await syncUnifi(data, await getVlans(), await getVips())
    if (bo) await setConfigJson('dco.unifi.backoff', { until: new Date(0).toISOString(), failures: 0 })
    // update-only: a source disabled mid-run must not get its health row back
    await prisma.sourceHealth.updateMany({ where: { source: 'unifi' }, data: { lastSeenAt: new Date() } })
    await setConfigJson('dco.unifi.status', { lastOkAt: new Date().toISOString(), lastError: null, lastErrorAt: null })
    return 'ok'
  } catch (e) {
    if (e instanceof UnifiBackoffError) {
      const failures = (bo?.failures ?? 0) + 1
      await setConfigJson('dco.unifi.backoff', { until: new Date(Date.now() + backoffMs(failures)).toISOString(), failures })
      const msg = `UniFi answered ${e.status}; backing off ${Math.round(backoffMs(failures) / 60_000)} min`
      console.warn(`[dco] ${msg}`)
      await fail(msg)
    } else {
      console.warn(`[dco] UniFi sync failed: ${e instanceof Error ? e.message : String(e)}`)
      await fail(e instanceof Error ? e.message : String(e))
    }
    return 'error'
  }
}
