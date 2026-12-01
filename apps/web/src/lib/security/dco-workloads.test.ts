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
type P = { uid: string; name: string; ownerKind?: string | null; ownerName?: string | null; phase?: string; ready?: boolean; restarts?: number; waiting?: string | null; since?: string | null; deletionTimestamp?: string | null }
const pod = (p: P) => ({ namespace: 'apps', ownerKind: 'ReplicaSet', ownerName: 'web-5d8f9c', node: 'n1', podIPs: [], hostNetwork: false, phase: 'Running', ready: true, restarts: 0, waiting: null, ...p })
const node = (name: string, unschedulable: boolean) => ({ name, internalIPs: [], ready: 'True', unschedulable })
const run = (min: number, pods: ReturnType<typeof pod>[], nodes = [node('n1', false)]) => syncWorkloads(ENV, { pods, nodes }, at(min))
const events = () => h.db.t.securityEvent as any[]
const setting = (key: string, v: number) => setConfigJson(key, v)

beforeEach(() => { h.db = fakeDb() })

describe('workloadOf', () => {
  it('maps ReplicaSets to their Deployment, keeps StatefulSets, DaemonSets and Jobs', () => {
    expect(workloadOf({ ownerKind: 'ReplicaSet', ownerName: 'web-5d8f9c', name: 'x' })).toEqual({ kind: 'Deployment', name: 'web' })
    expect(workloadOf({ ownerKind: 'StatefulSet', ownerName: 'db', name: 'db-0' })).toEqual({ kind: 'StatefulSet', name: 'db' })
    expect(workloadOf({ ownerKind: 'DaemonSet', ownerName: 'agent', name: 'a' })).toEqual({ kind: 'DaemonSet', name: 'agent' })
    expect(workloadOf({ ownerKind: 'Job', ownerName: 'migrate', name: 'm' })).toEqual({ kind: 'Job', name: 'migrate' })
    expect(workloadOf({ ownerKind: null, ownerName: null, name: 'solo' })).toEqual({ kind: 'Pod', name: 'solo' })
  })
  it('strips only a pod-template-hash from a ReplicaSet name', () => {
    expect(workloadOf({ ownerKind: 'ReplicaSet', ownerName: 'my-app', name: 'x' })).toEqual({ kind: 'ReplicaSet', name: 'my-app' })
    expect(workloadOf({ ownerKind: 'ReplicaSet', ownerName: 'app', name: 'x' })).toEqual({ kind: 'ReplicaSet', name: 'app' })
  })
  it('keeps each static pod its own workload', () => {
    expect(workloadOf({ ownerKind: 'Node', ownerName: 'n1', name: 'etcd-n1' })).toEqual({ kind: 'Pod', name: 'etcd-n1' })
    expect(workloadOf({ ownerKind: 'Node', ownerName: 'n1', name: 'kube-scheduler-n1' })).toEqual({ kind: 'Pod', name: 'kube-scheduler-n1' })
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
    await run(0, [bad('a', 'web-5d8f9c'), bad('b', 'web-7b6c4d')]) // a rollout: two ReplicaSets, one Deployment
    await run(1, [bad('a', 'web-5d8f9c'), bad('c', 'web-7b6c4d')])
    expect(events()).toHaveLength(1)
    await run(2, [pod({ uid: 'c', name: 'web-c', ownerName: 'web-7b6c4d' })])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is crash-looping (recovered)')
    expect(events()[0].rawEvent.recoveredAt).toBeTruthy()
  })
  it('one CrashLoopBackOff poll alone raises nothing; a second poll in a row does', async () => {
    const bo = pod({ uid: 'a', name: 'web-1', waiting: 'CrashLoopBackOff', ready: false })
    await run(0, [bo])
    expect(events()).toHaveLength(0)
    await run(1, [pod({ uid: 'a', name: 'web-1' })]); await run(2, [bo])
    expect(events()).toHaveLength(0)
    await run(3, [bo])
    expect(events()).toHaveLength(1)
  })
  it('a comma-joined waiting list counts when it names CrashLoopBackOff', async () => {
    const bo = pod({ uid: 'a', name: 'web-1', waiting: 'PodInitializing,CrashLoopBackOff', ready: false })
    await run(0, [bo]); await run(1, [bo])
    expect(events()).toHaveLength(1)
  })
  it('one continuous crash loop is one event, however the polls alternate between backoff and running', async () => {
    const bo = (r: number) => pod({ uid: 'a', name: 'web-1', waiting: 'CrashLoopBackOff', ready: false, restarts: r })
    const running = (r: number) => pod({ uid: 'a', name: 'web-1', ready: false, restarts: r })
    const seq = [bo(1), bo(1), running(2), bo(2), running(3), bo(3), running(4), bo(4), running(5), bo(5), running(6), bo(6)]
    for (const [i, p] of seq.entries()) await run(i * 1.5, [p])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is crash-looping')
    await run(40, [pod({ uid: 'a', name: 'web-1', restarts: 6 })]) // no restart for the window: it ends
    expect(events()[0].title).toBe('Workload is crash-looping (recovered)')
  })
  it('restarts are counted per pod: a DaemonSet whose pods each restart once is no crash loop', async () => {
    const ds = (r: number) => ['a', 'b', 'c'].map(u => pod({ uid: u, name: `agent-${u}`, ownerKind: 'DaemonSet', ownerName: 'agent', restarts: r }))
    await run(0, ds(0)); await run(5, ds(1))
    expect(events()).toHaveLength(0)
  })
  it('only the crash-looping pods reach rawEvent.pods', async () => {
    const mk = (r: number) => [pod({ uid: 'a', name: 'web-a', restarts: r }), pod({ uid: 'b', name: 'web-b' }), pod({ uid: 'c', name: 'web-c' })]
    await run(0, mk(0)); await run(1, mk(3))
    expect(events()[0].rawEvent.pods).toEqual(['web-a'])
  })
  it('restarts that built up during a polling gap longer than the window are a baseline, not a burst', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-1', restarts: 0 })])
    await run(180, [pod({ uid: 'a', name: 'web-1', restarts: 3 })])
    expect(events()).toHaveLength(0)
    await run(181, [pod({ uid: 'a', name: 'web-1', restarts: 6 })]) // counted from the new baseline
    expect(events()).toHaveLength(1)
  })
  it('a new crash loop of a pod that has been Running since long ago is a new event', async () => {
    const since = at(-3000).toISOString()
    const bad = (r: number) => pod({ uid: 'a', name: 'web-1', restarts: r, since })
    await run(0, [bad(0)]); await run(1, [bad(3)])
    await run(2, [pod({ uid: 'a', name: 'web-1', restarts: 3, since })]); await run(30, [pod({ uid: 'a', name: 'web-1', restarts: 3, since })])
    expect(events()[0].title).toBe('Workload is crash-looping (recovered)')
    await run(31, [bad(3)]); await run(32, [bad(6)])
    expect(events()).toHaveLength(2)
    expect(events()[1].title).toBe('Workload is crash-looping')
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
  it('skips a terminating pod: a draining pod is not an unready, pending or crash-looping workload', async () => {
    for (const m of [0, 10, 20]) {
      const gone = (p: P) => pod({ ...p, deletionTimestamp: at(m + 1).toISOString() }) // the deadline is still ahead of each run
      await run(m, [gone({ uid: 'a', name: 'web-a', ready: false }), gone({ uid: 'b', name: 'web-b', phase: 'Pending', ready: false }), gone({ uid: 'c', name: 'web-c', restarts: m, waiting: 'CrashLoopBackOff' })])
    }
    expect(events()).toHaveLength(0)
    await run(30, [pod({ uid: 'a', name: 'web-a', ready: false, deletionTimestamp: null })]); await run(40, [pod({ uid: 'a', name: 'web-a', ready: false })])
    expect(events()).toHaveLength(1) // the same pod without a deletionTimestamp is judged
  })
  it('judges a pod stuck terminating: its deletion deadline is more than the unready minutes past', async () => {
    const stuck = pod({ uid: 'a', name: 'web-a', ready: false, deletionTimestamp: at(-30).toISOString() }) // e.g. a lost node, or a finalizer
    await run(0, [stuck])
    expect(events()).toHaveLength(0) // the unready clock starts now
    await run(11, [stuck])
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.workload.unready', title: 'Workload is not ready' })
  })
  it('keeps a raised unready episode open while its pod drains, without judging the pod', async () => {
    await setting('dco.f.unready.minutes', 3)
    const un = pod({ uid: 'a', name: 'web-a', ready: false })
    await run(0, [un]); await run(4, [un])
    expect(events()[0]).toMatchObject({ title: 'Workload is not ready' })
    await run(5, [pod({ uid: 'a', name: 'web-a', ready: false, deletionTimestamp: at(6).toISOString() })])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is not ready')
  })
  it('keeps a raised crash-loop episode open while its pod drains, and past its deletion deadline', async () => {
    const bo = (d?: string) => pod({ uid: 'a', name: 'web-1', waiting: 'CrashLoopBackOff', ready: false, restarts: 4, deletionTimestamp: d ?? null })
    await run(0, [bo()]); await run(1, [bo()])
    await run(6, [bo(at(6.5).toISOString())])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is crash-looping')
    await run(17, [bo(at(6.5).toISOString())]); await run(18, [bo(at(6.5).toISOString())])
    expect(events()).toHaveLength(1)
    expect(events().map(e => e.title)).toEqual(['Workload is crash-looping'])
  })
  it('keeps a raised crash-loop episode open while its pod drains between backoffs, with a restart in the window', async () => {
    const cl = (restarts: number, waiting: string | null, d?: string) => pod({ uid: 'a', name: 'web-1', waiting, ready: false, restarts, deletionTimestamp: d ?? null })
    await run(0, [cl(4, 'CrashLoopBackOff')]); await run(1, [cl(4, 'CrashLoopBackOff')])
    await run(2, [cl(6, null)]) // just restarted: no backoff reported, two restarts in the window
    await run(3, [cl(6, null, at(4).toISOString())])
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Workload is crash-looping')
  })
  it('uses the pod\'s own `since` when the gateway supplies it', async () => {
    await run(0, [pod({ uid: 'a', name: 'web-a', phase: 'Pending', ready: false, since: at(-30).toISOString() })])
    expect(events()).toHaveLength(1)
  })
  it('ignores finished Job pods, but a Job pod stuck Pending raises', async () => {
    const job = (uid: string, phase: string) => pod({ uid, name: `migrate-${uid}`, ownerKind: 'Job', ownerName: 'migrate', phase, ready: false })
    await run(0, [job('a', 'Succeeded'), job('b', 'Failed')]); await run(60, [job('a', 'Succeeded'), job('b', 'Failed')])
    expect(events()).toHaveLength(0)
    await run(61, [job('c', 'Pending')]); await run(72, [job('c', 'Pending')])
    expect(events()).toHaveLength(1)
    expect(events()[0].rawEvent).toMatchObject({ workload: 'Job/migrate' })
  })
  it('one event per workload during a rollout, for pending and for unready', async () => {
    const mk = (phase: string, ready: boolean) => [pod({ uid: 'a', name: 'web-a', ownerName: 'web-5d8f9c', phase, ready }), pod({ uid: 'b', name: 'web-b', ownerName: 'web-7b6c4d', phase, ready })]
    for (const [phase, ready, type] of [['Pending', false, 'dco.workload.pending'], ['Running', false, 'dco.workload.unready']] as const) {
      h.db = fakeDb()
      await run(0, mk(phase, ready)); await run(11, mk(phase, ready)); await run(12, mk(phase, ready))
      expect(events().map(e => e.type)).toEqual([type])
    }
  })
  it('an unready workload that becomes ready is retitled; a ready one never raises', async () => {
    const un = pod({ uid: 'a', name: 'web-a', ready: false })
    await run(0, [pod({ uid: 'a', name: 'web-a' })]); await run(20, [pod({ uid: 'a', name: 'web-a' })])
    expect(events()).toHaveLength(0)
    await run(21, [un]); await run(32, [un])
    expect(events()).toHaveLength(1)
    await run(33, [pod({ uid: 'a', name: 'web-a' })])
    expect(events()[0].title).toBe('Workload is not ready (recovered)')
  })
  it('does nothing for a snapshot in the shape the gateway sends today (no status fields)', async () => {
    const real = { nodes: [{ name: 'n1', internalIPs: ['10.0.0.1'], ready: 'True' as const }], pods: [{ uid: 'a', namespace: 'apps', name: 'web-a', ownerKind: 'ReplicaSet', ownerName: 'web-5d8f9c', node: 'n1', podIPs: ['10.0.1.1'], hostNetwork: false }] }
    await syncWorkloads(ENV, real, at(0)); await syncWorkloads(ENV, real, at(120))
    expect(events()).toHaveLength(0)
    expect(h.db.t.securityConfig).toHaveLength(0)
  })
  it('closes open episodes when the gateway stops sending status', async () => {
    const un = pod({ uid: 'a', name: 'web-a', ready: false })
    await run(0, [un]); await run(11, [un])
    expect(events()[0].title).toBe('Workload is not ready')
    await syncWorkloads(ENV, { pods: [{ uid: 'a', namespace: 'apps', name: 'web-a', ownerKind: null, ownerName: null, node: null, podIPs: [], hostNetwork: false }], nodes: [] }, at(12))
    expect(events()[0].title).toBe('Workload is not ready (recovered)')
    expect(JSON.parse(h.db.t.securityConfig[0].value).open).toEqual({})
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
  it('an asset first seen by UniFi (mac key) bound by the k8s_node alias still gets its planned window', async () => {
    const { t } = h.db
    t.asset.push({ id: 'asset-n1', key: 'mac:aa:bb:cc:dd:ee:01', muteUntil: null }); t.assetAddress.push({ id: 'ad-1', assetId: 'asset-n1', kind: 'k8s_node', value: `${ENV}/n1`, validTo: null })
    t.powerWindow.push({ id: 'w1', assetId: 'asset-n1' }); t.powerWindowRun.push({ id: 'r1', windowId: 'w1', closedAt: null })
    await run(0, [], [node('n1', true)]); await run(60, [], [node('n1', true)])
    expect(events()).toHaveLength(0)
  })
  it('a muted node raises nothing until the mute ends, and rawEvent names the asset', async () => {
    const { t } = h.db
    t.asset.push({ id: 'asset-n1', key: `k8s:${ENV}/n1`, muteUntil: at(50) })
    await run(0, [], [node('n1', true)]); await run(40, [], [node('n1', true)])
    expect(events()).toHaveLength(0)
    await run(51, [], [node('n1', true)])
    expect(events()).toHaveLength(1)
    expect(events()[0].rawEvent).toMatchObject({ node: 'n1', assetId: 'asset-n1' })
  })
  it('a window opening while a raised cordon is open keeps the episode open, without a recovery title', async () => {
    const { t } = h.db
    t.asset.push({ id: 'asset-n1', key: `k8s:${ENV}/n1`, muteUntil: null }); t.powerWindow.push({ id: 'w1', assetId: 'asset-n1' })
    await run(0, [], [node('n1', true)]); await run(30, [], [node('n1', true)])
    expect(events()[0].title).toBe('Node is cordoned')
    t.powerWindowRun.push({ id: 'r1', windowId: 'w1', closedAt: null })
    await run(40, [], [node('n1', true)])
    expect(events()[0].title).toBe('Node is cordoned')
    await run(41, [], [node('n1', false)])
    expect(events()[0].title).toBe('Node is cordoned (recovered)')
  })
})
