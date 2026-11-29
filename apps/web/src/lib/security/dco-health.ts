/**
 * DCO container and Vault health (docs/design/dco-visibility.md §7 "Container health", §9). Read-only: containers are read
 * through the sanitizing docker-read-proxy (never the Docker socket), Vault through the unauthenticated seal-status.
 * Titles are static per problem; only an operator-defined service slug may join one (titleSlug), never a container- or
 * device-chosen string. One event per object and outage; recovery retitles the same event. This cannot alert when Orion
 * or its database is down: deploy/dco/orion-heartbeat.sh covers that.
 */
import { prisma } from '@/lib/db'
import { VAULT_ADDR, vaultFetch } from '@/lib/vault'
import { getConfigJson, setConfigJson } from './dco-config'
import { DCO_GLOBAL_SOURCES } from './dco-sources'
import { emit } from './dco-inventory'
import { titleSlug } from './dco-power'

export interface Obs { state: string; health: string | null; restartCount: number; exitCode: number | null }
export type Problem = 'missing' | 'exited' | 'restarting' | 'unhealthy'
/** Missing, not-running and unhealthy must last this long (a compose recreate or a deploy passes through all three). */
export const GRACE_MS = 2 * 60_000
/** A crash loop is this many consecutive one-minute polls with the container restarting or its restart count rising. */
export const LOOP_POLLS = 3
// A service that should run and does not is what the unnoticed Postgres removal was; unhealthy is still serving.
const SEVERITY: Record<Problem, number> = { missing: 70, exited: 70, restarting: 70, unhealthy: 50 }
const WHAT: Record<Problem, string> = { missing: 'Expected container missing', exited: 'Expected container not running', restarting: 'Expected container crash-looping', unhealthy: 'Expected container unhealthy' }
const RECOVERED = ' (recovered)'
const loops = new Map<string, { n: number; since: Date; idle: number }>() // per expectation (worker memory; a restart re-counts)

/** The problem an observation amounts to, or null. `loopN`: consecutive loop polls; `since`: last state/health change. */
export function classify(o: Obs, loopN: number, since: Date, now: Date): Problem | null {
  if (loopN >= LOOP_POLLS) return 'restarting'
  if (now.getTime() - since.getTime() < GRACE_MS) return null
  if (o.state === 'missing') return 'missing'
  if (o.state !== 'running' && o.state !== 'restarting') return 'exited'
  return o.health === 'unhealthy' && o.state === 'running' ? 'unhealthy' : null
}

type Get = (path: string) => Promise<any>
export const proxyGet = (base: string): Get => async path => {
  const r = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`docker-read-proxy answered ${r.status}`)
  return r.json()
}

/** The state of each (project, service): the running container of that compose service, else any. Throws when the proxy cannot be read. */
export async function observeContainers(get: Get, want: Array<{ project: string; service: string }>): Promise<Map<string, Obs>> {
  const list: Array<{ Id: string; Created?: number; Labels?: Record<string, string> }> = await get('/containers/json?all=1')
  const out = new Map<string, Obs>()
  for (const { project, service } of want) {
    const found = list.filter(c => c.Labels?.['com.docker.compose.project'] === project && c.Labels['com.docker.compose.service'] === service && c.Labels['com.docker.compose.oneoff'] !== 'True')
    const states = await Promise.all(found.map(async c => {
      if (!/^[a-f0-9]{12,64}$/.test(c.Id)) return null
      const i = await get(`/containers/${c.Id}/json`)
      return { state: String(i.State?.Status ?? 'dead'), health: i.State?.Health?.Status ?? 'none', restartCount: Number(i.RestartCount ?? 0), exitCode: typeof i.State?.ExitCode === 'number' ? i.State.ExitCode : null } as Obs
    }))
    const best = states.filter((s): s is Obs => !!s).sort((a, b) => Number(b.state === 'running') - Number(a.state === 'running'))[0]
    out.set(`${project}/${service}`, best ?? { state: 'missing', health: null, restartCount: 0, exitCode: null })
  }
  return out
}

/** Retitle the row's open events once it is all clear. */
async function recover(rowId: string, now: Date) {
  const open = await prisma.securityEvent.findMany({ where: { source: 'containers', dedupKey: { startsWith: `dco.container:${rowId}:` }, NOT: { title: { endsWith: RECOVERED } } }, select: { type: true, severity: true, title: true, dedupKey: true, rawEvent: true, environmentId: true } })
  for (const e of open) await emit(e.type, 'containers', e.severity, e.title + RECOVERED, e.dedupKey!, { ...(e.rawEvent as object), recoveredAt: now }, now, e.environmentId)
}

type Row = NonNullable<Awaited<ReturnType<typeof prisma.expectedContainer.findFirst>>>
type AssetRow = NonNullable<Awaited<ReturnType<typeof prisma.asset.findFirst>>>
async function applyContainer(a: AssetRow, row: Row, o: Obs, now: Date) {
  const changed = o.state !== row.observedState || o.health !== row.health
  const since = changed || !row.stateSince ? now : row.stateSince
  const prev = loops.get(row.id)
  const tick = o.state === 'restarting' || (row.observedState !== null && o.restartCount > row.restartCount)
  // A restart backoff can skip a poll: the loop ends after two quiet polls in a row.
  const loop = tick ? { n: (prev?.n ?? 0) + 1, since: prev?.since ?? now, idle: 0 } : prev && prev.idle < 1 ? { ...prev, idle: prev.idle + 1 } : null
  if (loop) loops.set(row.id, loop); else loops.delete(row.id)
  await prisma.expectedContainer.update({ where: { id: row.id }, data: { observedState: o.state, health: o.health, restartCount: o.restartCount, exitCode: o.exitCode, lastSeenAt: now, stateSince: since } })
  const problem = row.expectedState === 'running' ? classify(o, loop?.n ?? 0, since, now) : null
  // Retitle only when the container is actually fine, not merely inside the grace of a new problem.
  const allClear = row.expectedState !== 'running' || (o.state === 'running' && o.health !== 'unhealthy' && !loop)
  if (!problem) { if (allClear && (changed || (prev && !loop))) await recover(row.id, now); return }
  if (a.muteUntil && a.muteUntil > now) return
  const key = `dco.container:${row.id}:${problem}:${(problem === 'restarting' ? loop!.since : since).toISOString()}`
  await emit(`dco.container.${problem}`, 'containers', SEVERITY[problem], WHAT[problem] + titleSlug(row.service), key,
    { assetId: a.id, src_ip: a.primaryIp, project: row.project, service: row.service, observedState: o.state, health: o.health, restartCount: o.restartCount, exitCode: o.exitCode, since }, now, a.environmentId)
}

/** Expected containers of the hosts tagged `docker_read` (the Orion host behind the proxy). Not configured (no URL, no tagged host or no rows) = no health row and no write. */
export async function runContainerHealth(now = new Date(), get: Get | null = process.env.DOCKER_READ_URL ? proxyGet(process.env.DOCKER_READ_URL) : null) {
  const assets = get ? await prisma.asset.findMany({ where: { tags: { has: 'docker_read' }, mergedIntoId: null } }) : []
  const rows = assets.length ? await prisma.expectedContainer.findMany({ where: { assetId: { in: assets.map(a => a.id) }, enabled: true } }) : []
  if (!get || rows.length === 0) { await prisma.sourceHealth.deleteMany({ where: { source: 'containers' } }); return 'skipped' }
  const seen = await observeContainers(get, rows) // a proxy failure throws: no row is touched and the health row goes stale
  for (const row of rows) {
    const o = seen.get(`${row.project}/${row.service}`)
    if (o) await applyContainer(assets.find(a => a.id === row.assetId)!, row, o, now)
  }
  await prisma.sourceHealth.upsert({ where: { source: 'containers' }, update: { lastSeenAt: now }, create: { source: 'containers', lastSeenAt: now, staleAfterMs: DCO_GLOBAL_SOURCES.containers } })
  return 'ok'
}

const SEALED_KEY = 'dco.vault.sealedSince'
/** A sealed Vault stops every secret read and every ExternalSecret sync: sev 90, one event per seal that outlasts the grace (a Vault restart starts sealed until the unsealer's next poll), retitled when unsealed. An unreachable Vault raises nothing here; the vault_seal source goes stale. */
export async function runVaultHealth(now = new Date(), fetcher: typeof vaultFetch = vaultFetch) {
  let b: { sealed?: unknown; initialized?: unknown }
  try { b = (await (await fetcher(`${VAULT_ADDR}/v1/sys/seal-status`, { signal: AbortSignal.timeout(8000) })).json()) as typeof b } catch { return 'unreachable' }
  const sealed = b.sealed
  if (typeof sealed !== 'boolean') return 'unreachable'
  await prisma.sourceHealth.upsert({ where: { source: 'vault_seal' }, update: { lastSeenAt: now }, create: { source: 'vault_seal', lastSeenAt: now, staleAfterMs: DCO_GLOBAL_SOURCES.vault_seal } })
  if (b.initialized === false) return 'not_initialized' // a fresh install reports sealed until the setup wizard has run
  const sinceIso = await getConfigJson<string>(SEALED_KEY)
  if (sealed) {
    const since = sinceIso ?? now.toISOString()
    if (!sinceIso) await setConfigJson(SEALED_KEY, since)
    if (now.getTime() - Date.parse(since) >= GRACE_MS) await emit('dco.vault.sealed', 'vault_seal', 90, 'Vault is sealed', `dco.vault.sealed:${since}`, { sealedSince: since }, now)
  } else if (sinceIso) {
    const key = `dco.vault.sealed:${sinceIso}`
    const mins = Math.max(1, Math.round((now.getTime() - Date.parse(sinceIso)) / 60_000))
    if (await prisma.securityEvent.findFirst({ where: { dedupKey: key, source: 'vault_seal' }, select: { id: true } })) {
      await emit('dco.vault.sealed', 'vault_seal', 90, `Vault is sealed (unsealed after ${mins} min)`, key, { sealedSince: sinceIso, unsealedAt: now }, now)
    }
    await setConfigJson(SEALED_KEY, null)
  }
  return sealed ? 'sealed' : 'unsealed'
}
