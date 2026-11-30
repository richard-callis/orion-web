import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/rate-limit-redis', () => ({ getRedisClient: async () => null }))
vi.mock('@/lib/audit', () => ({ logAudit: vi.fn(async () => undefined) }))

import { setConfigJson } from './dco-config'
import { syncWorkloads, workloadOf } from './dco-workloads'

const T0 = new Date('2026-11-30T00:00:00Z').getTime(), MIN = 60_000, ENV = 'env-1'
const at = (min: number) => new Date(T0 + min * MIN)
type P = { uid: string; name: string; ownerKind?: string | null; ownerName?: string | null; phase?: string; ready?: boolean; restarts?: number; waiting?: string | null; since?: string | null }
const pod = (p: P) => ({ namespace: 'apps', ownerKind: 'ReplicaSet', ownerName: 'web-5d8f9c', node: 'n1', podIPs: [], hostNetwork: false, phase: 'Running', ready: true, restarts: 0, waiting: null, ...p })
const node = (name: string, unschedulable: boolean) => ({ name, internalIPs: [], ready: 'True', unschedulable })
const run = (min: number, pods: ReturnType<typeof pod>[], nodes = [node('n1', false)]) => syncWorkloads(ENV, { pods, nodes }, at(min))
const events = () => h.db.t.securityEvent as any[]
const setting = (key: string, v: number) => setConfigJson(key, v)

beforeEach(() => { h.db = fakeDb() })

describe('workloadOf', () => {
  it('maps ReplicaSets to their Deployment, keeps StatefulSets and DaemonSets, ignores Jobs', () => {
    expect(workloadOf({ ownerKind: 'ReplicaSet', ownerName: 'web-5d8f9c', name: 'x' })).toEqual({ kind: 'Deployment', name: 'web' })
    expect(workloadOf({ ownerKind: 'StatefulSet', ownerName: 'db', name: 'db-0' })).toEqual({ kind: 'StatefulSet', name: 'db' })
    expect(workloadOf({ ownerKind: 'DaemonSet', ownerName: 'agent', name: 'a' })).toEqual({ kind: 'DaemonSet', name: 'agent' })
    expect(workloadOf({ ownerKind: 'Job', ownerName: 'migrate', name: 'm' })).toBeNull()
    expect(workloadOf({ ownerKind: null, ownerName: null, name: 'solo' })).toEqual({ kind: 'Pod', name: 'solo' })
  })
})

describe('crash loop', () => {
  it('raises once restarts rise by the threshold inside the window, and not below it', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-1', restarts: 5 })]) // baseline: old restarts do not count
    await run(1, [pod({ uid: 'a', name: 'web-1', restarts: 7 })])
    expect(events()).toHaveLength(0)
    await run(2, [pod({ uid: 'a', name: 'web-1', restarts: 8 })])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.workload.crashloop', source: 'k8s_inventory', severity: 60, title: 'Workload is crash-looping', environmentId: ENV })
    expect(events()[0].rawEvent).toMatchObject({ workload: 'Deployment/web', restartsInWindow: 3 })
  })
  it('forgets restarts older than the window', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-1', restarts: 0 })])
    await run(1, [pod({ uid: 'a', name: 'web-1', restarts: 2 })])
    await run(20, [pod({ uid: 'a', name: 'web-1', restarts: 3 })]) // 15 min window: the first two are gone
    expect(events()).toHaveLength(0)
  })
  it('raises on CrashLoopBackOff alone, per workload across pods and ReplicaSets, then retitles on recovery', async () => {
    const bad = (uid: string, rs: string) => pod({ uid, name: `web-${uid}`, ownerName: rs, waiting: 'CrashLoopBackOff', ready: false })
    await run(0, [bad('a', 'web-1111'), bad('b', 'web-2222')]) // a rollout: two ReplicaSets, one Deployment
    await run(1, [bad('a', 'web-1111'), bad('c', 'web-2222')])
    expect(events()).toHaveLength(1)
    await run(2, [pod({ uid: 'c', name: 'web-c', ownerName: 'web-2222' })])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is crash-looping (recovered)')
    expect(events()[0].rawEvent.recoveredAt).toBeTruthy()
  })
  it('takes the thresholds from the settings at run time', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-1', restarts: 0 })])
    await run(1, [pod({ uid: 'a', name: 'web-1', restarts: 2 })])
    expect(events()).toHaveLength(0)
    await setting('dco.f.crashLoop.restarts', 2)
    await run(2, [pod({ uid: 'a', name: 'web-1', restarts: 2 })])
    expect(events()).toHaveLength(1)
  })
})

describe('pending and unready', () => {
  it('pending is raised only after its minutes, once per workload and episode, and retitled on recovery', async () => {
    const pend = (uid: string) => pod({ uid, name: `web-${uid}`, phase: 'Pending', ready: false })
    await run(0, [pend('a'), pend('b')])
    await run(9, [pend('a'), pend('b')])
    expect(events()).toHaveLength(0)
    await run(10, [pend('a'), pend('b')])
    await run(11, [pend('a'), pend('b')])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.workload.pending', severity: 40, title: 'Workload is pending' })
    expect(events()[0].rawEvent.pods).toEqual(['web-a', 'web-b'])
    await run(12, [pod({ uid: 'a', name: 'web-a' })])
    expect(events()[0].title).toBe('Workload is pending (recovered)')
  })
  it('a pod that clears before its minutes never raises, and a new episode is a new event', async () => {
    const pend = pod({ uid: 'a', name: 'web-a', phase: 'Pending', ready: false })
    await run(0, [pend]); await run(5, [pod({ uid: 'a', name: 'web-a' })]); await run(6, [pend]); await run(12, [pend])
    expect(events()).toHaveLength(0)
    await run(16, [pend])
    expect(events()).toHaveLength(1)
  })
  it('unready counts running pods that are not ready for the setting\'s minutes, and the setting is read at run time', async () => {
    const un = pod({ uid: 'a', name: 'web-a', ready: false })
    await run(0, [un]); await run(4, [un])
    expect(events()).toHaveLength(0)
    await setting('dco.f.unready.minutes', 3)
    await run(5, [un])
    expect(events()[0]).toMatchObject({ type: 'dco.workload.unready', title: 'Workload is not ready' })
  })
  it('uses the pod\'s own `since` when the gateway supplies it', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-a', phase: 'Pending', ready: false, since: at(-30).toISOString() })])
    expect(events()).toHaveLength(1)
  })
  it('ignores Job pods and finished pods', async () => {
    const job = pod({ uid: 'j', name: 'migrate-x', ownerKind: 'Job', ownerName: 'migrate', phase: 'Pending', ready: false, waiting: 'CrashLoopBackOff' })
    const done = pod({ uid: 'k', name: 'old', phase: 'Succeeded', ready: false })
    await run(0, [job, done]); await run(60, [job, done])
    expect(events()).toHaveLength(0)
  })
  it('does nothing for a gateway that sends no pod status', async () => {
    await syncWorkloads(ENV, { pods: [{ uid: 'a', namespace: 'apps', name: 'web-a', ownerKind: null, ownerName: null, node: null, podIPs: [], hostNetwork: false }], nodes: [] }, at(0))
    expect(h.db.t.securityConfig).toHaveLength(0)
  })
})

describe('cordoned node', () => {
  it('raises after the setting\'s minutes, retitles when uncordoned', async () => {
    await run(0, [], [node('n1', true)]); await run(29, [], [node('n1', true)])
    expect(events()).toHaveLength(0)
    await run(30, [], [node('n1', true)])
    expect(events()[0]).toMatchObject({ type: 'dco.node.cordoned', severity: 40, title: 'Node is cordoned' })
    await run(31, [], [node('n1', false)])
    expect(events()[0].title).toBe('Node is cordoned (recovered)')
  })
  it('is ignored while a planned power window is open for the node, and counts from its end', async () => {
    const { t } = h.db
    t.asset.push({ id: 'asset-n1', key: `k8s:${ENV}/n1`, muteUntil: null }); t.powerWindow.push({ id: 'w1', assetId: 'asset-n1' }); t.powerWindowRun.push({ id: 'r1', windowId: 'w1', closedAt: null })
    await run(0, [], [node('n1', true)]); await run(60, [], [node('n1', true)])
    expect(events()).toHaveLength(0)
    t.powerWindowRun[0].closedAt = at(61)
    await run(62, [], [node('n1', true)]); await run(91, [], [node('n1', true)])
    expect(events()).toHaveLength(0)
    await run(92, [], [node('n1', true)])
    expect(events()).toHaveLength(1)
  })
  it('honours a changed cordoned setting', async () => {
    await setting('dco.f.cordoned.minutes', 5)
    await run(0, [], [node('n1', true)]); await run(5, [], [node('n1', true)])
    expect(events()).toHaveLength(1)
  })
})
