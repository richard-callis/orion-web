/**
 * DCO-F4 (docs/design/discord-integration.md §1.4): Services without a ready endpoint, and cert-manager Certificates that are about to
 * expire or are not Ready, read from the `cluster` listings of `dco_k8s_snapshot` (EndpointSlices summed per Service, Certificate status).
 * Read-only: no Secret is read, no address is probed. One event per Service or Certificate and episode; titles are static (names, counts
 * and dates reach rawEvent only); a recovered episode retitles its event. Thresholds come from the settings registry at every run.
 *
 * Service rule. The snapshot has no Services listing and no workload replica counts, so it judges from the endpoint counts alone:
 * - headless Services (any slice labelled headless) are excluded;
 * - a Service is taken to have a selector only when its slices are managed by the EndpointSlice controller (a selector-less Service has
 *   hand-made slices, and one without the managed-by label cannot be told apart, so it is excluded);
 * - a Service with 0 ready and 0 not-ready endpoints is excluded: a workload scaled to zero looks the same as one whose selector matches no
 *   pod, and the snapshot cannot tell them apart. A Service whose pods exist but none is ready (not-ready > 0) is the case raised;
 * - Services named `namespace/name` in `dco.f.serviceOptOut` are excluded (edited through the registry's validated writer).
 * A null listing (cert-manager absent, Forbidden, a failed listing) raises nothing and leaves the open episodes of that listing as they are.
 */
import { prisma } from '@/lib/db'
import { getSetting } from '@/lib/settings-registry'
import { emit } from './dco-inventory'
import { getConfigJson, setConfigJson } from './dco-config'
import { fSeverity, type FLevel } from './dco-f-levels'

export interface ClusterPart {
  items?: {
    endpointSlices?: Array<{ namespace: string; service: string; ready: number; notReady: number; headless: boolean; managedBy: string | null }> | null
    certificates?: Array<{ namespace: string; name: string; ready: 'True' | 'False' | 'Unknown' | null; notAfter: string | null; renewalTime: string | null }> | null
  }
}

type Rule = 'noEndpoints' | 'expiring' | 'notReady'
const RULES: Record<Rule, { type: string; title: string; prefix: string }> = {
  noEndpoints: { type: 'dco.service.no_endpoints', title: 'Service has no ready endpoints', prefix: 'service' },
  expiring: { type: 'dco.cert.expiring', title: 'Certificate is expiring', prefix: 'cert' },
  notReady: { type: 'dco.cert.not_ready', title: 'Certificate is not ready', prefix: 'cert' },
}
const RECOVERED = ' (recovered)', MIN = 60_000, DAY = 86_400_000, SLICE_MANAGER = 'endpointslice-controller.k8s.io'

interface Open { since: string; raised: boolean; na?: string; sev?: number }
interface Hit { level: FLevel; minutes?: number; na?: string; raw: Record<string, unknown> }

const dedupKeyOf = (envId: string, id: string, e: Open) => `${RULES[id.split('|')[0] as Rule].type}:${envId}:${id.split('|')[1]}:${e.since}`

/** Retitle the event of a raised episode that ended. */
async function recover(envId: string, id: string, e: Open, now: Date) {
  if (!e.raised) return
  const dk = dedupKeyOf(envId, id, e)
  const ev = await prisma.securityEvent.findFirst({ where: { dedupKey: dk, source: 'k8s_inventory' }, select: { type: true, severity: true, rawEvent: true } })
  if (ev) await emit(ev.type, 'k8s_inventory', ev.severity, RULES[id.split('|')[0] as Rule].title + RECOVERED, dk, { ...(ev.rawEvent as object), recoveredAt: now }, now, envId)
}

export async function syncCluster(envId: string, snap: { cluster?: ClusterPart | null }, now = new Date()) {
  const slices = snap.cluster?.items?.endpointSlices, certs = snap.cluster?.items?.certificates
  const key = `dco.k8s.cluster.${envId}`, t = now.getTime()
  const prev = await getConfigJson<{ open: Record<string, Open> }>(key)
  if (!slices && !certs && !Object.keys(prev?.open ?? {}).length) return
  const [noEpMin, warnD, highD, critD, notReadyMin, optOut] = await Promise.all(
    ['dco.f.noEndpoints.minutes', 'dco.f.cert.warnDays', 'dco.f.cert.highDays', 'dco.f.cert.criticalDays', 'dco.f.cert.notReadyMinutes', 'dco.f.serviceOptOut'].map(k => getSetting<any>(k, { cached: false })))
  const open = prev?.open ?? {}, hits = new Map<string, Hit>()
  for (const s of slices ?? []) {
    if (s.headless || s.managedBy !== SLICE_MANAGER || s.ready > 0 || s.notReady === 0 || (optOut as string[]).includes(`${s.namespace}/${s.service}`)) continue
    hits.set(`noEndpoints|${s.namespace}/${s.service}`, { level: 'high', minutes: noEpMin, raw: { environmentId: envId, namespace: s.namespace, service: s.service, ready: s.ready, notReady: s.notReady, minutes: noEpMin } })
  }
  for (const c of certs ?? []) {
    const name = `${c.namespace}/${c.name}`, raw = { environmentId: envId, namespace: c.namespace, certificate: c.name, notAfter: c.notAfter, renewalTime: c.renewalTime }
    const days = c.notAfter ? (Date.parse(c.notAfter) - t) / DAY : NaN
    const level: FLevel | null = Number.isNaN(days) ? null : days <= critD ? 'critical' : days <= highD ? 'high' : days <= warnD ? 'warn' : null
    if (level) hits.set(`expiring|${name}`, { level, na: c.notAfter!, raw: { ...raw, daysLeft: Math.floor(days * 10) / 10, warnD, highD, critD } })
    if (c.ready === 'False') hits.set(`notReady|${name}`, { level: 'warn', minutes: notReadyMin, raw: { ...raw, minutes: notReadyMin } })
  }
  // An episode of a listing that is null this run stays as it is: a failed listing is not a recovery.
  const frozen = (id: string) => (RULES[id.split('|')[0] as Rule].prefix === 'service' ? !slices : !certs)
  for (const [id, h] of hits) {
    let e: Open | undefined = open[id]
    if (e && h.na && e.na !== h.na) { await recover(envId, id, e, now); delete open[id]; e = undefined } // the certificate was renewed: a new episode
    e ??= open[id] = { since: now.toISOString(), raised: false, na: h.na }
    if (h.minutes && t - Date.parse(e.since) < h.minutes * MIN) continue
    const sev = await fSeverity(h.level), dk = dedupKeyOf(envId, id, e)
    await emit(RULES[id.split('|')[0] as Rule].type, 'k8s_inventory', sev, RULES[id.split('|')[0] as Rule].title, dk, { ...h.raw, since: e.since }, now, envId)
    if (e.raised && e.sev !== sev) await prisma.securityEvent.updateMany({ where: { dedupKey: dk, source: 'k8s_inventory' }, data: { severity: sev } }) // escalation or de-escalation within the episode
    e.raised = true; e.sev = sev
  }
  for (const [id, e] of Object.entries(open)) {
    if (hits.has(id) || frozen(id)) continue
    delete open[id]
    await recover(envId, id, e, now)
  }
  await setConfigJson(key, { open })
}
