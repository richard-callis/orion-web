/**
 * DCO integration health (docs/design/dco-visibility.md §7, slice 1d-c). Every minute, read-only:
 *  - ORION → gateway of every connected environment (GET /health with the gateway token), recorded apart from the
 *    gateway → ORION heartbeat (Environment.lastSeen). Failing while that heartbeat is fresh is the asymmetric case;
 *    the environment's status then becomes `error` so "connected" cannot hide it (heartbeats keep it, see sync-status).
 *  - Vault, the dispatcher and the Git server, when configured.
 *  - ExternalSecret / ClusterSecretStore Ready conditions, read through the gateway's kubectl_get. A gateway that
 *    cannot be reached is reported as the cause instead of leaving the check silent.
 * Failures become events with a structured diagnosis (lib/security/dco-integrations.ts) that self-diagnosis files as a Bug.
 */
import { prisma } from '@/lib/db'
import { gatewayHeaders } from '@/lib/gateway-headers'
import { GatewayClient } from '@/lib/agent-runner/gateway-client'
import { dispatcherConfig } from '@/lib/dispatcher-requests'
import { VAULT_ADDR, vaultFetch } from '@/lib/vault'
import { diagnose, esoProblems, HEARTBEAT_FRESH_MS, probe, record, type Check, type ProbeResult } from '@/lib/security/dco-integrations'

type Env = { id: string; name: string; type: string; status: string; gatewayUrl: string | null; gatewayToken: string | null; lastSeen: Date | null }
const ESO_ABSENT = /doesn't have a resource type|server could not find the requested resource/

async function checkGateway(env: Env, now: Date): Promise<ProbeResult> {
  const url = `${env.gatewayUrl}/health`
  const r = await probe(url, gatewayHeaders(env.gatewayToken!))
  const age = env.lastSeen ? now.getTime() - env.lastSeen.getTime() : null
  const reverseOk = age !== null && age <= HEARTBEAT_FRESH_MS
  const asymmetric = !r.ok && reverseOk
  const c: Check = { key: `gateway:${env.id}`, source: 'gateway_inbound', environmentId: env.id, severity: 70, up: 'Gateway reachable from ORION again' }
  const raised = await record(c, r.ok, asymmetric ? 'Gateway unreachable from ORION while its heartbeats still arrive' : 'Gateway unreachable from ORION',
    diagnose('gateway', url, r, { environment: env.name, asymmetric, reverseDirection: { works: reverseOk, lastHeartbeatAt: env.lastSeen, ageMs: age } }), now)
  if (raised && env.status === 'connected') await prisma.environment.update({ where: { id: env.id }, data: { status: 'error' } })
  else if (r.ok && env.status === 'error') await prisma.environment.update({ where: { id: env.id }, data: { status: 'connected' } })
  return r
}

async function checkEso(env: Env, gw: ProbeResult, now: Date): Promise<void> {
  const c: Check = { key: `eso:${env.id}`, source: 'eso_sync', environmentId: env.id, severity: 60, up: 'ExternalSecret sync recovered' }
  if (!gw.ok) {
    await record({ ...c, severity: 50 }, false, 'ExternalSecret sync health unknown: gateway unreachable', { targetKind: 'eso', environment: env.name, cause: 'gateway_unreachable', failureClass: gw.failure }, now)
    return
  }
  const client = new GatewayClient(env.gatewayUrl!, env.gatewayToken!)
  const read = (resource: string) => client.executeTool('kubectl_get', { resource: `${resource}.external-secrets.io`, output: 'json' })
  const [es, stores] = await Promise.allSettled([read('externalsecrets'), read('clustersecretstores')])
  if (es.status === 'rejected') {
    const msg = es.reason instanceof Error ? es.reason.message : ''
    if (ESO_ABSENT.test(msg)) await prisma.environmentSourceHealth.deleteMany({ where: { environmentId: env.id, source: 'eso_sync' } }) // no ESO here: not configured
    else console.warn(`[dco-integrations] ExternalSecret read failed for an environment: ${msg.slice(0, 120)}`)
    return
  }
  const problems = [...esoProblems('ExternalSecret', es.value, now), ...(stores.status === 'fulfilled' ? esoProblems('ClusterSecretStore', stores.value, now) : [])]
  await record(c, problems.length === 0, 'ExternalSecret or ClusterSecretStore sync failing', { targetKind: 'eso', environment: env.name, problems, storesChecked: stores.status === 'fulfilled' }, now)
}

/** Vault, dispatcher and Git server: only when configured; a source that is no longer configured loses its health row. */
async function checkGlobal(now: Date): Promise<void> {
  const d = dispatcherConfig()
  const gitea = process.env.GITEA_URL?.trim().replace(/\/+$/, '')
  const targets = [
    { c: { key: 'vault', source: 'vault_reach', severity: 80, up: 'Vault reachable from ORION again' } as const, name: 'Vault', url: `${VAULT_ADDR}/v1/sys/health?standbyok=true&sealedcode=200&uninitcode=200`, headers: {} as Record<string, string>, fetchFn: vaultFetch as typeof fetch },
    { c: { key: 'dispatcher', source: 'dispatcher_reach', severity: 40, up: 'Dispatcher reachable from ORION again' } as const, name: 'Dispatcher', url: d && `${d.url}/api/v1/requests`, headers: (d ? { Authorization: `Bearer ${d.token}` } : {}) as Record<string, string>, fetchFn: fetch },
    { c: { key: 'gitea', source: 'gitea_reach', severity: 50, up: 'Git server reachable from ORION again' } as const, name: 'Git server', url: gitea && `${gitea}/api/v1/version`, headers: {}, fetchFn: fetch },
  ]
  await Promise.all(targets.map(async t => {
    if (!t.url) { await prisma.sourceHealth.deleteMany({ where: { source: t.c.source } }); return }
    const r = await probe(t.url, t.headers, t.fetchFn)
    await record({ ...t.c, environmentId: null }, r.ok, `${t.name} unreachable from ORION`, diagnose(t.name.toLowerCase(), t.url, r), now)
  }))
}

export async function runIntegrationHealth(now = new Date()): Promise<void> {
  const envs: Env[] = await prisma.environment.findMany({
    where: { status: { in: ['connected', 'error'] }, gatewayUrl: { not: null }, gatewayToken: { not: null } },
    select: { id: true, name: true, type: true, status: true, gatewayUrl: true, gatewayToken: true, lastSeen: true },
  })
  const jobs = [checkGlobal(now), ...envs.map(async env => {
    const gw = await checkGateway(env, now)
    if (env.type === 'cluster') await checkEso(env, gw, now)
  })]
  // One failing check must not stop the others; the error text is logged without the URL or any credential.
  for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') console.error('[dco-integrations] check failed:', r.reason instanceof Error ? r.reason.name : 'error')
}
