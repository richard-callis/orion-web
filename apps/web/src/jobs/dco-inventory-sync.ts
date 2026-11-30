/**
 * DCO UniFi inventory sync (docs/design/dco-visibility.md §5.1, §11). Runs only when the
 * settings API enabled it and Vault holds the credentials; otherwise it returns before any
 * write. A 429/403 backs off (persisted, doubling) and is never retried early.
 * Also the per-environment k8s inventory sync (§5.1-5.2): only environments in dco.k8s; a gateway
 * 403/404 for dco_k8s_snapshot backs off (persisted, doubling); other failures retry next tick.
 */
import { prisma } from '@/lib/db'
import { readVaultSecret } from '@/lib/vault'
import { backoffMs, fetchUnifi, UnifiBackoffError } from '@/lib/security/dco-unifi'
import { syncUnifi } from '@/lib/security/dco-inventory'
import { parseSnapshot, syncK8s } from '@/lib/security/dco-k8s'
import { syncBackups } from '@/lib/security/dco-backup'
import { syncWorkloads } from '@/lib/security/dco-workloads'
import { syncCluster } from '@/lib/security/dco-cluster'
import { syncStorage } from '@/lib/security/dco-storage'
import { GatewayClient } from '@/lib/agent-runner/gateway-client'
import { getConfigJson, getVips, getVlans, setConfigJson, UNIFI_VAULT_PATH, type Backoff, type K8sSettings, type UnifiSettings, type UnifiStatus } from '@/lib/security/dco-config'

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

/** The gateway answers 403 (tool not enabled) or 404 (gateway too old) with these messages (gateway lib/tool-policy.ts). */
const TOOL_UNAVAILABLE = /not enabled by ORION tool policy|Unknown tool|not available on this gateway/

/** One environment: same rules as UniFi. A tool the gateway refuses backs off (doubling, persisted); any other failure is recorded and retried next tick. */
async function runK8sEnv(env: { id: string; status: string; gatewayUrl: string | null; gatewayToken: string | null }): Promise<UnifiRun> {
  const boKey = `dco.k8s.backoff.${env.id}`, stKey = `dco.k8s.status.${env.id}`
  const bo = await getConfigJson<Backoff>(boKey)
  if (bo && Date.parse(bo.until) > Date.now()) return 'backoff'
  const prev = (await getConfigJson<UnifiStatus>(stKey)) ?? { lastOkAt: null, lastError: null, lastErrorAt: null }
  try {
    if (env.status !== 'connected') throw new Error(env.status === 'error' ? 'ORION cannot reach the environment\'s gateway (see the dco.integration.down event)' : 'environment is not connected')
    if (!env.gatewayUrl) throw new Error('environment has no gateway')
    const raw = await new GatewayClient(env.gatewayUrl, env.gatewayToken ?? '').executeTool('dco_k8s_snapshot', {})
    const snap = parseSnapshot(raw)
    // A listing without nodes is broken, not an empty cluster: record it instead of refreshing the health row.
    if (snap.nodes.length === 0) throw new Error('dco_k8s_snapshot returned no nodes')
    await syncK8s(env.id, snap)
    // Longhorn backups ride on the same snapshot; their failure must not mark the inventory sync failed.
    if (snap.longhorn) await syncBackups(env.id, snap.longhorn).catch(e => console.warn(`[dco] backup sync failed: ${e instanceof Error ? e.message : String(e)}`))
    // The F2 workload and node rules also ride on it, and fail alone.
    await syncWorkloads(env.id, snap).catch(e => console.warn(`[dco] workload rules failed: ${e instanceof Error ? e.message : String(e)}`))
    await syncCluster(env.id, snap).catch(e => console.warn(`[dco] service and certificate rules failed: ${e instanceof Error ? e.message : String(e)}`))
    // So do the F3 PVC and Longhorn volume rules.
    await syncStorage(env.id, snap).catch(e => console.warn(`[dco] storage rules failed: ${e instanceof Error ? e.message : String(e)}`))
    if (bo) await setConfigJson(boKey, { until: new Date(0).toISOString(), failures: 0 })
    // update-only: a source disabled mid-run must not get its health row back
    await prisma.environmentSourceHealth.updateMany({ where: { environmentId: env.id, source: 'k8s_inventory' }, data: { lastSeenAt: new Date() } })
    await setConfigJson(stKey, { lastOkAt: new Date().toISOString(), lastError: null, lastErrorAt: null })
    return 'ok'
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    let note = msg
    if (TOOL_UNAVAILABLE.test(msg)) {
      const failures = (bo?.failures ?? 0) + 1
      await setConfigJson(boKey, { until: new Date(Date.now() + backoffMs(failures)).toISOString(), failures })
      note = `${msg}; backing off ${Math.round(backoffMs(failures) / 60_000)} min`
    }
    console.warn(`[dco] k8s inventory sync failed: ${note}`)
    await setConfigJson(stKey, { ...prev, lastError: note.slice(0, 300), lastErrorAt: new Date().toISOString() })
    return 'error'
  }
}

/** DCO k8s inventory sync: only the environments the settings API enabled; returns before any write when none are. */
export async function runK8sInventorySync(): Promise<UnifiRun> {
  const ids = (await getConfigJson<K8sSettings>('dco.k8s'))?.environmentIds ?? []
  if (ids.length === 0) return 'skipped'
  const envs = await prisma.environment.findMany({ where: { id: { in: ids }, type: { in: ['cluster'] } }, select: { id: true, status: true, gatewayUrl: true, gatewayToken: true } })
  const out: UnifiRun[] = []
  for (const env of envs) out.push(await runK8sEnv(env))
  return out.includes('error') ? 'error' : out.includes('ok') ? 'ok' : 'skipped'
}
