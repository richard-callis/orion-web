/**
 * DCO power and host state (docs/design/dco-visibility.md §5.3, §9): TCP and Redfish probes feed one
 * per-asset state machine; planned power windows (reported by a host-side timer) are checked for
 * overdue / orphaned runs; a `scheduled` asset that is up with no open window raises `unplanned_up`.
 * Titles carry nothing a device, the BMC or a window reporter sends; only the operator-defined window name, when it is a short slug without "scan" (titleSlug).
 */
import net from 'node:net'
import { prisma } from '@/lib/db'
import { nodeHttp, type Http } from './dco-unifi'
import { emit } from './dco-inventory'

export interface Probe { tcpPort?: number; bmcRef?: string }
type AssetRow = NonNullable<Awaited<ReturnType<typeof prisma.asset.findUnique>>>

/** Probes run every minute: a host is down after 3 consecutive failures. */
export const DOWN_AFTER_FAILS = 3
const DEFAULT_GRACE_MIN = 30
const fails = new Map<string, number>() // consecutive failed probes per asset (worker memory; a restart re-counts)
const MIN = 60_000

export const tcpProbe = (host: string, port: number, timeout = 3000) => new Promise<boolean>(resolve => {
  const s = net.connect({ host, port, timeout })
  s.once('connect', () => { s.destroy(); resolve(true) })
  s.once('timeout', () => { s.destroy(); resolve(false) })
  s.once('error', () => { s.destroy(); resolve(false) })
})

/** Redfish `PowerState` of the first system (GET only). null when the BMC is unreachable or answers something else. */
export async function redfishPower(http: Http, auth: { username: string; password: string }): Promise<'on' | 'off' | null> {
  const headers = { Authorization: `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`, Accept: 'application/json' }
  const get = async (path: string) => {
    const r = await http({ method: 'GET', path, headers })
    return r.status === 200 ? JSON.parse(r.body) as Record<string, unknown> : null
  }
  try {
    const first = ((await get('/redfish/v1/Systems'))?.Members as Array<{ '@odata.id'?: string }> | undefined)?.[0]?.['@odata.id']
    if (typeof first !== 'string' || !first.startsWith('/redfish/v1/Systems/')) return null
    const p = (await get(first))?.PowerState
    return p === 'On' ? 'on' : p === 'Off' ? 'off' : null
  } catch { return null }
}
export const bmcHttp = (bmcRef: string, verifyTls: boolean, caPem?: string): Http => nodeHttp({ host: bmcRef, site: '', verifyTls, caPem })

const muted = (a: AssetRow, now: Date) => !!a.muteUntil && a.muteUntil > now

/** Feed one observation (tcp reachable, BMC power; null = not probed or unknown) into the asset's state machine. */
export async function observe(a: AssetRow, o: { reachable: boolean | null; power: 'on' | 'off' | null }, now: Date, origin: 'power_probe' | 'k8s_inventory' = 'power_probe') {
  const up = o.reachable === true || o.power === 'on'
  const n = up ? 0 : (fails.get(a.id) ?? 0) + 1
  if (up) fails.delete(a.id); else fails.set(a.id, n)
  // A BMC that says "off" is definitive; otherwise 3 failed probes in a row.
  const state = up ? 'up' : o.power === 'off' || n >= DOWN_AFTER_FAILS ? 'down' : a.state
  const base = { src_ip: a.primaryIp, assetId: a.id }
  const was = { state: a.state, since: a.stateSince }
  if (state !== was.state) {
    await prisma.asset.update({ where: { id: a.id }, data: { state, stateSince: now, powerState: o.power ?? a.powerState, ...(up ? { lastSeen: now } : {}) } })
    await prisma.assetStateChange.create({ data: { assetId: a.id, from: was.state, to: state, at: now, source: origin, reason: origin === 'k8s_inventory' ? (up ? 'k8s Ready' : 'k8s NotReady') : o.power ? `bmc ${o.power}` : null } })
    const key = was.since ? `dco.host.down:${a.id}:${was.since.toISOString()}` : ''
    // Recovery retitles the outage's own event; an outage that raised none (muted, not always_on) gets no "recovered" event.
    if (was.state === 'down' && was.since && await prisma.securityEvent.findFirst({ where: { dedupKey: key, source: 'power_probe' }, select: { id: true } })) {
      await emit('dco.host.down', 'power_probe', 60, `Host down (recovered after ${Math.max(1, Math.round((now.getTime() - was.since.getTime()) / MIN))} min)`, key, { ...base, downSince: was.since, recoveredAt: now }, now, a.environmentId)
    }
    // A scheduled host that went down ends its unhealthy open runs (a rebooted timer host never closes them): they stop alerting and unplanned_up works again. Healthy runs stay open (checkWindows closes them if they turn unhealthy).
    if (state === 'down' && a.expectedPower === 'scheduled') {
      const ids = (await prisma.powerWindow.findMany({ where: { assetId: a.id } })).map(w => w.id)
      if (ids.length) await prisma.powerWindowRun.updateMany({ where: { windowId: { in: ids }, closedAt: null, status: { in: ['orphaned', 'overdue'] } }, data: { closedAt: now, status: 'closed', detail: { closeReason: 'asset went down' } } })
    }
    a = { ...a, state, stateSince: now }
  } else if (o.power && o.power !== a.powerState) await prisma.asset.update({ where: { id: a.id }, data: { powerState: o.power } })
  if (muted(a, now)) return
  if (state === 'down' && a.expectedPower === 'always_on' && a.stateSince) {
    await emit('dco.host.down', 'power_probe', 60, 'Host down', `dco.host.down:${a.id}:${a.stateSince.toISOString()}`, { ...base, downSince: a.stateSince }, now, a.environmentId)
  }
  if (state === 'up' && a.expectedPower === 'scheduled' && a.stateSince) await checkUnplanned(a, a.stateSince, now, base)
}

/** A scheduled asset up for longer than the grace with no open run: planned windows keep it on, closing one starts a new grace. */
async function checkUnplanned(a: AssetRow, upSince: Date, now: Date, base: object) {
  const windows = await prisma.powerWindow.findMany({ where: { assetId: a.id } })
  const ids = windows.map(w => w.id)
  if (ids.length && await prisma.powerWindowRun.count({ where: { windowId: { in: ids }, closedAt: null } })) return
  const lastClosed = ids.length ? (await prisma.powerWindowRun.findFirst({ where: { windowId: { in: ids }, closedAt: { not: null } }, orderBy: { closedAt: 'desc' } }))?.closedAt : null
  const since = Math.max(upSince.getTime(), lastClosed?.getTime() ?? 0)
  const grace = (windows.length ? Math.min(...windows.map(w => w.graceMin)) : DEFAULT_GRACE_MIN) * MIN
  if (now.getTime() - since <= grace) return
  // Keyed on the start of this unplanned period, so a repeat after a later window gets its own event (and incident).
  await emit('dco.power.unplanned_up', 'power_probe', 60, 'Host is on outside any planned power window', `dco.power.unplanned_up:${a.id}:${new Date(since).toISOString()}`, { ...base, upSince, lastWindowClosedAt: since > upSince.getTime() ? new Date(since) : null }, now, a.environmentId)
}

/** An operator-defined name (power window, container service) joins a title only when it is a short slug that cannot trip a title-matching rule (port_scan matches "scan"). */
export const titleSlug = (name: string) => /^[a-z0-9._-]{1,64}$/.test(name) && !/scan/.test(name) ? `: ${name}` : ''

type FlagWindow = { heartbeatEveryMin: number; maxDurationMin: number; graceMin: number }
type FlagRun = { openedAt: Date; lastHeartbeatAt: Date | null; expectedOffAt: Date | null }
/** Run flags from the window's timing alone (also used by the host page): the stored run status lags a tick behind. */
export function runFlags(w: FlagWindow, r: FlagRun, now: Date) {
  const orphaned = now.getTime() - (r.lastHeartbeatAt ?? r.openedAt).getTime() > 3 * w.heartbeatEveryMin * MIN
  const limit = Math.min(r.expectedOffAt?.getTime() ?? Infinity, r.openedAt.getTime() + w.maxDurationMin * MIN)
  return { orphaned, overdue: now.getTime() > limit + w.graceMin * MIN }
}

/** Open runs: orphaned = no owner heartbeat for 3 intervals, overdue = past min(expectedOffAt, maxDuration) + grace. One escalating event per run. */
export async function checkWindows(now: Date) {
  for (const r of await prisma.powerWindowRun.findMany({ where: { closedAt: null } })) {
    const w = await prisma.powerWindow.findUnique({ where: { id: r.windowId } })
    const a = w && await prisma.asset.findUnique({ where: { id: w.assetId } })
    if (!w || !a) continue
    const { orphaned, overdue } = runFlags(w, r, now)
    const status = orphaned ? 'orphaned' : overdue ? 'overdue' : 'open', prev = r.status
    if (status !== prev) await prisma.powerWindowRun.update({ where: { id: r.id }, data: { status } })
    if (status !== 'open' && a.expectedPower === 'scheduled' && a.state === 'down') {
      await prisma.powerWindowRun.update({ where: { id: r.id }, data: { closedAt: now, status: 'closed', detail: { closeReason: 'asset went down' } } })
      continue
    }
    if (muted(a, now)) continue
    const raw = { assetId: a.id, src_ip: a.primaryIp, runId: r.id, windowId: w.id, window: w.name, ownerRef: w.ownerRef, openedAt: r.openedAt, expectedOffAt: r.expectedOffAt, lastHeartbeatAt: r.lastHeartbeatAt, overdue, orphaned, backups: (r.detail as { backups?: unknown } | null)?.backups ?? null, backupsEtaAt: (r.detail as { backupsEtaAt?: unknown } | null)?.backupsEtaAt ?? null, backupRuns: (r.detail as { runs?: unknown } | null)?.runs ?? null }
    const key = `dco.power.window:${r.id}`
    if (status === 'open') {
      // Heartbeats resumed on a run that had alerted: retitle its event once, as host recovery does.
      if (prev !== 'open' && await prisma.securityEvent.findFirst({ where: { dedupKey: key, source: 'power_probe' }, select: { id: true } })) {
        await emit('dco.power.window', 'power_probe', 50, `Power window ${prev === 'orphaned' ? 'orphaned (heartbeat resumed)' : 'overdue (recovered)'}${titleSlug(w.name)}`, key, { ...raw, resumedAt: now }, now, a.environmentId)
      }
      continue
    }
    const title = overdue ? `Power window overdue${orphaned ? ' · owner heartbeat lost' : ''}` : 'Power window orphaned · owner heartbeat lost'
    await emit('dco.power.window', 'power_probe', 50, title + titleSlug(w.name), key, raw, now, a.environmentId)
  }
}
