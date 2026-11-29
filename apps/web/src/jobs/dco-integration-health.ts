/**
 * DCO integration health (docs/design/dco-visibility.md §7, slice 1d-c). Every minute, read-only:
 *  - ORION → gateway of every connected environment (GET /tools, which needs the gateway token, so a wrong token is an
 *    `auth` failure), recorded apart from the
 *    gateway → ORION heartbeat (Environment.lastSeen). Failing while that heartbeat is fresh is the asymmetric case (its own title).
 *    Any gateway outage past the grace sets the environment's status to `error`, so "connected" cannot hide it (heartbeats and
 *    re-joins keep it; the check clears it).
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
import { classifyError, diagnose, esoProblems, HEARTBEAT_FRESH_MS, INTEGRATION_SOURCES, probe, record, resolve, type Check, type ProbeResult } from '@/lib/security/dco-integrations'

type Env = { id: string; name: string; type: string; status: string; gatewayUrl: string | null; gatewayToken: string | null; lastSeen: Date | null }
const ESO_STOPPED_ABSENT = 'ExternalSecret check stopped: ExternalSecrets not installed'
const ESO_ABSENT = /doesn't have a resource type|server could not find the requested resource|no matches for kind/

const gatewayCheck = (id: string): Check => ({ key: `gateway:${id}`, source: 'gateway_inbound', environmentId: id, severity: 70, up: 'Gateway reachable from ORION again' })
const esoCheck = (id: string): Check => ({ key: `eso:${id}`, source: 'eso_sync', environmentId: id, severity: 60, up: 'ExternalSecret sync recovered' })
/** "Cannot tell" (gateway unreachable, read failed): its own event, so a real sync failure that follows is filed at its own severity. */
const esoUnknownCheck = (id: string): Check => ({ key: `eso-unknown:${id}`, source: 'eso_sync', environmentId: id, severity: 50, up: 'ExternalSecret sync health readable again' })

async function checkGateway(env: Env, now: Date): Promise<ProbeResult> {
  const url = `${env.gatewayUrl}/tools`
  const r = await probe(url, gatewayHeaders(env.gatewayToken!))
  const age = env.lastSeen ? now.getTime() - env.lastSeen.getTime() : null
  const reverseOk = age !== null && age >= -60_000 && age <= HEARTBEAT_FRESH_MS // the heartbeat's time is the gateway's clock
  const asymmetric = !r.ok && reverseOk
  const raised = await record(gatewayCheck(env.id), r.ok, asymmetric ? 'Gateway unreachable from ORION while its heartbeats still arrive' : 'Gateway unreachable from ORION',
    diagnose('gateway', url, r, { environment: env.name, asymmetric, reverseDirection: { works: reverseOk, lastHeartbeatAt: env.lastSeen, ageMs: age } }), now)
  if (raised && env.status === 'connected') await prisma.environment.update({ where: { id: env.id }, data: { status: 'error' } })
  else if (r.ok && env.status === 'error') await prisma.environment.update({ where: { id: env.id }, data: { status: 'connected' } })
  return r
}

async function checkEso(env: Env, gw: ProbeResult, now: Date): Promise<void> {
  const c = esoCheck(env.id), unknown = esoUnknownCheck(env.id)
  const cannotTell = (cause: string, text: string, f: { failure?: string; code?: string }) => record(unknown, false, `ExternalSecret sync health unknown: ${text}`, { targetKind: 'eso', environment: env.name, cause, failureClass: f.failure ?? null, errorCode: f.code ?? null }, now)
  if (!gw.ok) { await cannotTell('gateway_unreachable', 'gateway unreachable', gw); return }
  const client = new GatewayClient(env.gatewayUrl!, env.gatewayToken!)
  const read = (resource: string) => client.executeTool('kubectl_get', { resource: `${resource}.external-secrets.io`, output: 'json' })
  const [es, stores] = await Promise.allSettled([read('externalsecrets'), read('clustersecretstores')])
  if (es.status === 'rejected') {
    if (ESO_ABSENT.test(es.reason instanceof Error ? es.reason.message : '')) { // no ESO here: not configured
      await resolve(c, now, ESO_STOPPED_ABSENT); await resolve(unknown, now, ESO_STOPPED_ABSENT)
      await prisma.environmentSourceHealth.deleteMany({ where: { environmentId: env.id, source: 'eso_sync' } })
    } else await cannotTell('read_failed', 'read failed', classifyError(es.reason)) // the message is not kept: it can name API servers
    return
  }
  if (stores.status === 'rejected') { await cannotTell('read_failed', 'read failed', classifyError(stores.reason)); return }
  let problems
  try { problems = [...esoProblems('ExternalSecret', es.value, now), ...esoProblems('ClusterSecretStore', stores.value, now)] } catch (e) { await cannotTell('read_failed', 'read failed', classifyError(e)); return } // e.g. kubectl output cut at the gateway's size cap
  await resolve(unknown, now)
  await record(c, problems.length === 0, 'ExternalSecret or ClusterSecretStore sync failing', { targetKind: 'eso', environment: env.name, problems }, now)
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
    if (!t.url) { await resolve({ ...t.c, environmentId: null }, now, `${t.name} check stopped: no longer configured`); await prisma.sourceHealth.deleteMany({ where: { source: t.c.source } }); return }
    const r = await probe(t.url, t.headers, t.fetchFn)
    await record({ ...t.c, environmentId: null }, r.ok, `${t.name} unreachable from ORION`, diagnose(t.name.toLowerCase(), t.url, r), now)
  }))
}

/** An environment that is no longer checked (disconnected, gateway cleared): its open outage is retitled, its health rows go. */
async function dropUnchecked(checkedIds: string[], now: Date): Promise<void> {
  const rows = await prisma.environmentSourceHealth.findMany({ where: { source: { in: [...INTEGRATION_SOURCES] }, environmentId: { notIn: checkedIds } }, select: { environmentId: true, source: true } })
  for (const r of rows) {
    const gw = r.source === 'gateway_inbound'
    for (const c of gw ? [gatewayCheck(r.environmentId)] : [esoCheck(r.environmentId), esoUnknownCheck(r.environmentId)]) await resolve(c, now, `${gw ? 'Gateway' : 'ExternalSecret'} check stopped: environment no longer connected`)
    await prisma.environmentSourceHealth.deleteMany({ where: { environmentId: r.environmentId, source: r.source } })
  }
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
  jobs.push(dropUnchecked(envs.map(e => e.id), now))
  for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') console.error('[dco-integrations] check failed:', r.reason instanceof Error ? r.reason.name : 'error')
}
