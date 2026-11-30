import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { collectSnapshot, LISTINGS, CHUNK_SIZE } from './dco-snapshot.js'
import { kubernetesTools } from '../builtin-tools/kubernetes.js'
import { READ_ONLY_TOOLS, readOnlyBuiltins } from './read-only.js'
import { getToolSeverity, TOOL_SEVERITY } from '../gateway-audit.js'

// A fake `kubectl` on PATH, run through the real run.ts: it logs argv and prints fixtures, so
// truncation (maxOutput) and the buffer limit are exercised, not mocked.
let dir: string, oldPath: string | undefined
const fix = (name: string, body: string) => writeFileSync(path.join(dir, name), body)
const calls = () => readFileSync(path.join(dir, 'argv.log'), 'utf8').split('\n').filter(Boolean)

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'dco-kubectl-'))
  writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh
printf '%s\n' "$*" >> "$FIXDIR/argv.log"
[ -n "$BIG_PVC" ] && [ "$2" = persistentvolumeclaims ] && { yes 'ns pvc-1 Bound 10Gi sc vol-1' | head -c 17000000; exit 0; }
[ -n "$ES_FORBIDDEN" ] && [ "$2" = endpointslices.discovery.k8s.io ] && { echo 'Error from server (Forbidden): endpointslices.discovery.k8s.io is forbidden: User "system:serviceaccount:x:y" cannot list resource "endpointslices" in API group "discovery.k8s.io" at the cluster scope' >&2; exit 1; }
case "$2" in
  *cert-manager.io)
    [ -n "$NO_CERTMGR" ] && { echo "error: the server doesn't have a resource type \\"\${2%%.*}\\"" >&2; exit 1; }
    f="$2" ;;
  *longhorn.io)
    [ -n "$NO_LONGHORN" ] && { echo "error: the server doesn't have a resource type \\"$2\\"" >&2; exit 1; }
    [ -n "$FORBIDDEN" ] && { echo 'W1128 memcache.go:265] couldn'"'"'t get resource list for metrics.k8s.io/v1beta1' >&2; echo 'Error from server (Forbidden): backups.longhorn.io is forbidden: User "system:serviceaccount:x:y" cannot list resource "backups" in API group "longhorn.io" in the namespace "longhorn-system"' >&2; exit 1; }
    [ -n "$BACKUPS_FAIL" ] && [ "$2" = backups.longhorn.io ] && { echo 'Error from server (Forbidden): backups.longhorn.io is forbidden' >&2; exit 1; }
    f="$2" ;;
  *) f="$2" ;;
esac
[ -n "$BIG" ] && [ "$2" = pods ] && { yes 'u-1 default p ReplicaSet p node-01 10.244.0.5 <none> Running True 2026-01-01T00:00:00Z 2026-01-01T00:00:00Z 0 <none> <none> <none> <none>' | head -c 17000000; exit 0; }
cat "$FIXDIR/$f"
`)
  chmodSync(path.join(dir, 'kubectl'), 0o755)
  oldPath = process.env.PATH
  process.env.PATH = `${dir}:${oldPath}`
  process.env.FIXDIR = dir
})
afterAll(() => { process.env.PATH = oldPath; delete process.env.FIXDIR; rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => {
  delete process.env.NO_LONGHORN; delete process.env.BIG; delete process.env.FORBIDDEN; delete process.env.BACKUPS_FAIL; delete process.env.NO_CERTMGR; delete process.env.BIG_PVC; delete process.env.ES_FORBIDDEN
  writeFileSync(path.join(dir, 'argv.log'), '')
  fix('nodes', 'node-01 10.0.0.11 True <none> <none>\nnode-02 10.0.0.12 Unknown true 2026-01-08T00:00:00Z\nnode-03 10.0.0.13 <none> false <none>\n')
  // After hostNetwork: phase, the Ready condition, its transition time, creationTimestamp, restart counts (containers, init), waiting reasons (init, containers).
  fix('pods', [
    'u-1 kube-system coredns-abc ReplicaSet coredns-abc node-01 10.244.0.5 <none> Running True 2026-01-02T00:00:00Z 2026-01-01T00:00:00Z 0 <none> <none> <none> <none>',
    'u-2 kube-system kube-proxy-x DaemonSet kube-proxy node-02 10.0.0.12 true Running False 2026-01-03T00:00:00Z 2026-01-01T00:00:00Z 3,0,2 1 <none> CrashLoopBackOff <none>',
    'u-3 default job-1 <none> <none> <none> <none> <none> Pending <none> <none> 2026-01-04T00:00:00Z <none> <none> <none> <none> <none>',
    'u-4 default dual-1 StatefulSet dual node-01 10.244.0.9,fd00::9 <none> <none> <none> <none> <none> <none> <none> <none> <none> 2026-11-30T01:02:03Z',
    'u-5 default init-1 ReplicaSet init-1 node-01 10.244.0.10 <none> Pending False 2026-01-05T00:00:00Z 2026-01-01T00:00:00Z 0 4 ImagePullBackOff PodInitializing <none>',
    'u-6 default two-1 ReplicaSet two-1 node-01 10.244.0.11 <none> Running False 2026-01-06T00:00:00Z 2026-01-01T00:00:00Z 1,1 <none> <none> ImagePullBackOff,CrashLoopBackOff <none>',
    'u-7 default odd-1 ReplicaSet odd-1 node-01 10.244.0.12 <none> Running True 2026-01-07T00:00:00Z 2026-01-01T00:00:00Z 1,x <none> <none> <none> <none>',
  ].join('\n') + '\n')
  // Tab-separated jsonpath: a blank cell is a real value (empty storage class, no capacity, no volume).
  fix('persistentvolumeclaims', 'apps\tdata-0\tBound\t10Gi\tlonghorn\tpvc-1111\napps\tdata-1\tPending\t\t\t\nweb\tcache\tLost\t1Gi\t\tpvc-2222\napps\tstatic\tPending\t\t\t\n')
  // namespace, addressType, labels, one "e<ready>," token per endpoint. Slice 1: 2 ready, 1 not ready; slice 2 of the same Service: 1 ready (bare e = nil ready). Then a Service whose slice has `endpoints: null` (empty cell), a headless one, a dual-stack one (same endpoint in both families), and an unowned slice.
  const sl = (svc: string | null, extra: Record<string, string> = {}) => JSON.stringify({ ...(svc ? { 'kubernetes.io/service-name': svc } : {}), 'endpointslice.kubernetes.io/managed-by': 'endpointslice-controller.k8s.io', ...extra })
  fix('endpointslices.discovery.k8s.io', [
    ['apps', 'IPv4', sl('web'), 'etrue,etrue,efalse,'],
    ['apps', 'IPv4', sl('web'), 'e,'],
    ['apps', 'IPv4', sl('idle'), ''],
    ['apps', 'IPv4', sl('hl', { 'service.kubernetes.io/headless': '' }), 'etrue,'],
    ['apps', 'IPv4', sl('dual'), 'etrue,'],
    ['apps', 'IPv6', sl('dual'), 'etrue,'],
    ['kube-system', 'IPv4', '', 'etrue,'],
  ].map(c => c.join('\t') + '\n').join(''))
  fix('certificates.cert-manager.io', 'apps web-tls True 2027-01-01T00:00:00Z 2026-12-01T00:00:00Z\napps new-tls False <none> <none>\nweb odd-tls <none> <none> <none>\n')
  const tsv = (...r: string[][]) => r.map(c => c.join('\t') + '\n').join('')
  const labels = '{"other":"x","recurring-job-group.longhorn.io/default":"enabled","recurring-job.longhorn.io/nightly":"enabled"}'
  // kubectl jsonpath shape: an empty string is a blank cell, an absent field is blank, a map is one-line JSON.
  const st = (o: Record<string, unknown>) => JSON.stringify(o)
  fix('backups.longhorn.io', tsv(
    ['bk-1', st({ state: 'InProgress', progress: 61, volumeName: 'vol-a', size: '5000000000', backupCreatedAt: '2026-01-01T00:00:00Z', messages: { note: 'disk is slow' } })],
    ['bk-2', st({ state: 'Completed', progress: 100, volumeName: 'vol-b', size: '10', backupCreatedAt: '2026-01-02T00:00:00Z', messages: {} })],
    ['bk-3', st({ state: 'InProgress', progress: 37, volumeName: 'vol-a' })],
    ['bk-4', st({ progress: 0, messages: { error: 'engine is not ready for backup', detail: 'a b c d e f g h' } })],
    ['bk-5', st({ state: 'Error', progress: 0, volumeName: 'vol-a', error: 'proxyAddress is unreachable' })],
    ['bk-6', st({ state: 'Error', progress: 0, volumeName: 'vol-a', error: 'line one\nline two\tx', messages: { error: 'line one\nline two\ttabbed a b c d e f g h' } })],
    ['bk-7', ''],
  ))
  // name, size, actualSize, labels, state, robustness, numberOfReplicas, one "<podStatus>," per workload, lastPodRefAt.
  fix('volumes.longhorn.io', tsv(
    ['vol-a', '6000000000', '5000000000', labels, 'attached', 'degraded', '3', 'Running,', ''],
    ['vol-b', '1', '0', '', 'detached', 'unknown', '', '', ''],
    ['vol-c', '10', '1', '', 'attached', 'healthy', '1', 'Running,', ''], // a one-replica volume by design
    ['vol-d', '10', '1', '', 'detached', 'unknown', '2', 'Succeeded,', ''], // only a finished pod
    ['vol-e', '10', '1', '', 'detached', 'unknown', '2', 'Running,', '2026-11-29T00:00:00Z'], // a stale workloadsStatus entry, but lastPodRefAt says no workload any more
    ['vol-f', '10', '1', '', 'detached', 'unknown', '2', 'Pending,', ''], // a workload still wants it
  ))
  // volumeName, healthyAt, failedAt, deletionTimestamp, active: only a started, not failed, not deleting, not inactive replica counts.
  const H = '2026-11-29T00:00:00Z'
  fix('replicas.longhorn.io', tsv(
    ['vol-a', H, '', '', 'true'], ['vol-a', H, '', '', ''], ['vol-a', H, '2026-11-30T00:00:00Z', '', 'true'], // healthy; healthy (older Longhorn: no active); failed
    ['vol-a', '', '', '', 'true'], // rebuilding: no healthyAt yet
    ['vol-a', H, '', '2026-11-30T00:00:00Z', 'true'], ['vol-a', H, '', '', 'false'], // being deleted; inactive (live migration)
    ['vol-c', H, '', '', 'true'], ['vol-d', '', '2026-11-30T00:00:00Z', '', 'true'],
  ))
  fix('recurringjobs.longhorn.io', tsv(
    ['nightly', st({ task: 'backup', retain: 7, groups: ['default', 'extra'], cron: '0 2 * * *' })],
    ['tabbed', st({ task: 'snapshot', retain: 3, groups: [], cron: '0\t2 * * *' })],
  ))
})

describe('collectSnapshot', () => {
  it('projects nodes, pods and Longhorn objects', async () => {
    const s = await collectSnapshot()
    expect(s.nodes).toEqual([
      { name: 'node-01', internalIPs: ['10.0.0.11'], ready: 'True', unschedulable: false, unschedulableSince: null },
      { name: 'node-02', internalIPs: ['10.0.0.12'], ready: 'Unknown', unschedulable: true, unschedulableSince: '2026-01-08T00:00:00Z' },
      { name: 'node-03', internalIPs: ['10.0.0.13'], ready: null, unschedulable: false, unschedulableSince: null },
    ])
    expect(s.pods[0]).toEqual({
      uid: 'u-1', namespace: 'kube-system', name: 'coredns-abc', ownerKind: 'ReplicaSet', ownerName: 'coredns-abc', node: 'node-01', podIPs: ['10.244.0.5'], hostNetwork: false,
      phase: 'Running', ready: true, restarts: 0, waiting: null, since: '2026-01-02T00:00:00Z', deletionTimestamp: null,
    })
    expect(s.pods[1].hostNetwork).toBe(true)
    expect(s.pods[2]).toMatchObject({ ownerKind: null, ownerName: null, node: null, podIPs: [] })
    expect(s.pods[3].podIPs).toEqual(['10.244.0.9', 'fd00::9'])
    expect(s.pods[3].deletionTimestamp).toBe('2026-11-30T01:02:03Z')
    expect(s.longhorn.ok).toBe(true)
    const bk = s.longhorn.items.backups!
    expect(bk).toHaveLength(7)
    expect(bk[0]).toEqual({ name: 'bk-1', state: 'InProgress', progress: 61, volume: 'vol-a', size: 5000000000, createdAt: '2026-01-01T00:00:00Z', messages: { note: 'disk is slow' }, error: null })
    expect(bk[1]).toMatchObject({ size: 10, createdAt: '2026-01-02T00:00:00Z', messages: null })
    // in progress: blank size/createdAt cells stay in their columns
    expect(bk[2]).toEqual({ name: 'bk-3', state: 'InProgress', progress: 37, volume: 'vol-a', size: null, createdAt: null, messages: null, error: null })
    // pending: blank state/volume, a message with spaces
    expect(bk[3]).toMatchObject({ state: null, volume: null, messages: { error: 'engine is not ready for backup', detail: 'a b c d e f g h' } })
    expect(bk[4]).toMatchObject({ state: 'Error', error: 'proxyAddress is unreachable', messages: null })
    // newline and tab inside error/messages cannot split the row or merge cells: JSON-encoded in the status map
    expect(bk[5].name).toBe('bk-6')
    expect(bk[5].error).toBe('line one\nline two\tx')
    expect(bk[6]).toEqual({ name: 'bk-7', state: null, progress: null, volume: null, size: null, createdAt: null, messages: null, error: null })
    expect(bk[5].messages).toEqual({ error: 'line one\nline two\ttabbed a b c d e f g h' })
    const vols = s.longhorn.items.volumes!
    expect(vols[0]).toEqual({ name: 'vol-a', size: 6000000000, actualSize: 5000000000, recurringJobs: ['recurring-job-group.longhorn.io/default', 'recurring-job.longhorn.io/nightly'], state: 'attached', robustness: 'degraded', desiredReplicas: 3, healthyReplicas: 2, attachExpected: true })
    expect(vols[1]).toMatchObject({ recurringJobs: [], state: 'detached', robustness: 'unknown', desiredReplicas: null, healthyReplicas: 0, attachExpected: false })
    expect(vols[2]).toMatchObject({ robustness: 'healthy', desiredReplicas: 1, healthyReplicas: 1, attachExpected: true }) // replica-1 volume: healthy at 1 of 1
    expect(vols.slice(3).map(v => v.attachExpected)).toEqual([false, false, true]) // finished pod only; stale entry with lastPodRefAt; Pending, no lastPodRefAt
    expect(vols[3].healthyReplicas).toBe(0)
    expect(s.longhorn.items.recurringJobs).toEqual([
      { name: 'nightly', task: 'backup', retain: 7, groups: ['default', 'extra'], cron: '0 2 * * *' },
      { name: 'tabbed', task: 'snapshot', retain: 3, groups: [], cron: '0\t2 * * *' },
    ])
  })

  it('projects pod status: CrashLoopBackOff, restart sum over containers, since, nulls for absent fields', async () => {
    const s = await collectSnapshot()
    // 3 + 0 + 2 container restarts and 1 init restart; the regular container's waiting reason
    expect(s.pods[1]).toMatchObject({ phase: 'Running', ready: false, restarts: 6, waiting: 'CrashLoopBackOff', since: '2026-01-03T00:00:00Z' })
    // unscheduled Pending: no conditions or statuses yet, so since falls back to creationTimestamp
    expect(s.pods[2]).toMatchObject({ phase: 'Pending', ready: null, restarts: null, waiting: null, since: '2026-01-04T00:00:00Z' })
    // nothing reported at all
    expect(s.pods[3]).toMatchObject({ phase: null, ready: null, restarts: null, waiting: null, since: null })
    // an init container's reason comes before the regular containers'; a Pending pod's since is its creationTimestamp, not the readiness transition
    expect(s.pods[4]).toMatchObject({ phase: 'Pending', ready: false, restarts: 4, waiting: 'ImagePullBackOff', since: '2026-01-01T00:00:00Z' })
    // CrashLoopBackOff wins over an earlier waiting reason
    expect(s.pods[5]).toMatchObject({ restarts: 2, waiting: 'CrashLoopBackOff' })
    // a non-numeric restart count gives null, not a guess
    expect(s.pods[6]).toMatchObject({ restarts: null })
  })

  it('reads the pod and node status columns, never a Secret', () => {
    const cols = (l: { args: string[] }) => l.args.find(a => a.startsWith('custom-columns='))!
    expect(cols(LISTINGS.nodes)).toContain('.spec.unschedulable')
    expect(cols(LISTINGS.nodes)).toContain('.spec.taints[?(@.key=="node.kubernetes.io/unschedulable")].timeAdded')
    for (const f of ['.status.phase', '.status.conditions[?(@.type=="Ready")].status', '.status.containerStatuses[*].restartCount', '.status.initContainerStatuses[*].restartCount', 'state.waiting.reason', '.metadata.creationTimestamp', '.metadata.deletionTimestamp']) expect(cols(LISTINGS.pods)).toContain(f)
    expect(cols(LISTINGS.pods)).not.toContain('ContainersReady')
    for (const l of [LISTINGS.nodes, LISTINGS.pods]) expect(l.args.join(' ')).not.toMatch(/secret|\.data/i)
    const jp = (l: { args: string[] }) => l.args.find(a => a.startsWith('jsonpath='))!
    for (const f of ['{.status.state}', '{.status.robustness}', '{.spec.numberOfReplicas}', '{range .status.kubernetesStatus.workloadsStatus[*]}{.podStatus}{","}{end}', '{.status.kubernetesStatus.lastPodRefAt}']) expect(jp(LISTINGS.volumes)).toContain(f)
    for (const f of ['{.spec.volumeName}', '{.spec.healthyAt}', '{.spec.failedAt}', '{.metadata.deletionTimestamp}', '{.spec.active}']) expect(jp(LISTINGS.replicas)).toContain(f)
    expect(LISTINGS.replicas.args).toContain('longhorn-system')
  })

  it('returns a 3000-pod listing (>256 KB) untruncated', async () => {
    const line = (i: number) => `uid-${String(i).padStart(5, '0')} workloads app-${i}-6d9f7b8c5-abcde ReplicaSet app-${i}-6d9f7b8c5 node-0${i % 3} 10.244.${i % 250}.${i % 200} <none> Running True 2026-01-01T00:00:00Z 2026-01-01T00:00:00Z 0 <none> <none> <none> <none>`
    const text = Array.from({ length: 3000 }, (_, i) => line(i)).join('\n') + '\n'
    expect(text.length).toBeGreaterThan(256 * 1024)
    fix('pods', text)
    const s = await collectSnapshot()
    expect(s.pods).toHaveLength(3000)
    expect(s.pods[2999]).toMatchObject({ phase: 'Running', ready: true })
    expect(s.pods[2999].uid).toBe('uid-02999')
  })

  it('fails loudly when output exceeds the buffer, instead of truncating', async () => {
    process.env.BIG = '1'
    await expect(collectSnapshot()).rejects.toThrow(/maxBuffer/)
  })

  it('fails on an unparsable row instead of guessing', async () => {
    fix('nodes', 'node-01 10.0.0.11 True <none>\n')
    await expect(collectSnapshot()).rejects.toThrow(/nodes: unparsable kubectl row \(4 of 5 columns\)/)
    fix('nodes', 'node-01 10.0.0.11 True <none> <none>\n')
    fix('pods', 'u-1 default p ReplicaSet p node-01 10.244.0.5 <none>\n')
    await expect(collectSnapshot()).rejects.toThrow(/pods: unparsable kubectl row \(8 of 17 columns\)/)
    fix('pods', 'u-1 default p ReplicaSet p node-01 10.244.0.5 <none> Running True 2026-01-01T00:00:00Z 2026-01-01T00:00:00Z 0 <none> <none> <none> <none>\n')
    fix('backups.longhorn.io', 'bk-1\tInProgress\t37\tvol-a\n')
    const s = await collectSnapshot()
    expect(s.longhorn.ok).toBe(false)
    expect(s.longhorn.error).toMatch(/^backups: unparsable kubectl row \(4 of 2 columns\)/)
  })

  it('names a Longhorn map parse failure per listing and still returns nodes and pods', async () => {
    fix('volumes.longhorn.io', 'vol-a\t6000000000\t5000000000\tnot json\tattached\thealthy\t3\t\t\n')
    const s = await collectSnapshot()
    expect(s.nodes).toHaveLength(3)
    expect(s.pods).toHaveLength(7)
    expect(s.longhorn.ok).toBe(false)
    expect(s.longhorn.error).toMatch(/^volumes: unparsable kubectl map/)
    expect(s.longhorn.items.volumes).toBeNull()
    expect(s.longhorn.items.backups).toHaveLength(7)
  })

  it('still returns nodes and pods when the Longhorn CRDs are absent', async () => {
    process.env.NO_LONGHORN = '1'
    const s = await collectSnapshot()
    expect(s.nodes).toHaveLength(3)
    expect(s.pods).toHaveLength(7)
    expect(s.longhorn.ok).toBe(false)
    expect(s.longhorn.error).toMatch(/doesn't have a resource type/)
    expect(s.longhorn.items).toEqual({ backups: null, volumes: null, recurringJobs: null }) // no replica listing leaks into the items
  })

  it('keeps the volumes, with null healthyReplicas, when only the replicas listing fails', async () => {
    fix('replicas.longhorn.io', 'vol-a\n')
    const s = await collectSnapshot()
    expect(s.longhorn.ok).toBe(true) // backups and volumes were read: backup tracking goes on
    expect(s.longhorn.error).toMatch(/^replicas: unparsable kubectl row/)
    expect(s.longhorn.items.volumes).toHaveLength(6)
    expect(s.longhorn.items.volumes!.every(v => v.healthyReplicas === null)).toBe(true)
    expect(s.longhorn.items.volumes![0]).toMatchObject({ state: 'attached', desiredReplicas: 3 })
  })

  it('reports an RBAC failure from the Error line, not a leading warning', async () => {
    process.env.FORBIDDEN = '1'
    const s = await collectSnapshot()
    expect(s.longhorn.ok).toBe(false)
    expect(s.longhorn.error).toMatch(/^backups: Error from server \(Forbidden\)/)
    expect(s.nodes).toHaveLength(3)
  })

  it('returns the other Longhorn listings when only backups fails, and names the failure', async () => {
    process.env.BACKUPS_FAIL = '1'
    const s = await collectSnapshot()
    expect(s.longhorn.ok).toBe(false)
    expect(s.longhorn.error).toMatch(/^backups: .*Forbidden/)
    expect(s.longhorn.error).not.toMatch(/volumes|recurringJobs/)
    expect(s.longhorn.items.backups).toBeNull()
    expect(s.longhorn.items.volumes).toHaveLength(6)
    expect(s.longhorn.items.recurringJobs).toHaveLength(2)
    expect(s.nodes).toHaveLength(3)
    expect(s.pods).toHaveLength(7)
  })
})

describe('collectSnapshot: PVC, EndpointSlice and Certificate listings (DCO-F1)', () => {
  it('projects each listing', async () => {
    const { cluster } = await collectSnapshot()
    expect(cluster.ok).toBe(true)
    expect(cluster.items.pvcs).toEqual([
      { namespace: 'apps', name: 'data-0', phase: 'Bound', capacity: '10Gi', storageClass: 'longhorn', volume: 'pvc-1111' },
      { namespace: 'apps', name: 'data-1', phase: 'Pending', capacity: null, storageClass: null, volume: null },
      { namespace: 'web', name: 'cache', phase: 'Lost', capacity: '1Gi', storageClass: null, volume: 'pvc-2222' },
      { namespace: 'apps', name: 'static', phase: 'Pending', capacity: null, storageClass: null, volume: null },
    ])
    expect(cluster.items.endpointSlices).toEqual([
      { namespace: 'apps', service: 'web', ready: 3, notReady: 1, headless: false, managedBy: 'endpointslice-controller.k8s.io' },
      // no endpoints: counted as 0/0 but still listed (the listing is not null)
      { namespace: 'apps', service: 'idle', ready: 0, notReady: 0, headless: false, managedBy: 'endpointslice-controller.k8s.io' },
      { namespace: 'apps', service: 'hl', ready: 1, notReady: 0, headless: true, managedBy: 'endpointslice-controller.k8s.io' },
      // dual-stack: one slice per family with the same endpoint counts once
      { namespace: 'apps', service: 'dual', ready: 1, notReady: 0, headless: false, managedBy: 'endpointslice-controller.k8s.io' },
    ])
    expect(cluster.items.certificates).toEqual([
      { namespace: 'apps', name: 'web-tls', ready: 'True', notAfter: '2027-01-01T00:00:00Z', renewalTime: '2026-12-01T00:00:00Z' },
      { namespace: 'apps', name: 'new-tls', ready: 'False', notAfter: null, renewalTime: null },
      { namespace: 'web', name: 'odd-tls', ready: null, notAfter: null, renewalTime: null },
    ])
  })

  it('gives a null Certificate listing, not an error, when cert-manager is not installed', async () => {
    process.env.NO_CERTMGR = '1'
    const s = await collectSnapshot()
    expect(s.cluster.ok).toBe(false)
    expect(s.cluster.error).toMatch(/^certificates: error: the server doesn't have a resource type/)
    expect(s.cluster.items.certificates).toBeNull()
    expect(s.cluster.errors).toEqual({ certificates: expect.stringMatching(/^certificates: error: the server doesn't have a resource type "certificates"/) })
    expect(s.cluster.items.pvcs).toHaveLength(4)
    expect(s.cluster.items.endpointSlices).toHaveLength(4)
    expect(s.nodes).toHaveLength(3)
    expect(s.longhorn.ok).toBe(true)
  })

  it('returns empty listings as [] and ok, not null', async () => {
    fix('persistentvolumeclaims', '')
    fix('certificates.cert-manager.io', '')
    const { cluster } = await collectSnapshot()
    expect(cluster.items.pvcs).toEqual([])
    expect(cluster.items.certificates).toEqual([])
    expect(cluster.ok).toBe(true)
    expect(cluster.errors).toEqual({})
  })

  it('nulls only the EndpointSlice listing on a Forbidden, and names it', async () => {
    process.env.ES_FORBIDDEN = '1'
    const { cluster } = await collectSnapshot()
    expect(cluster.ok).toBe(false)
    expect(cluster.items.endpointSlices).toBeNull()
    expect(cluster.error).toMatch(/^endpointSlices: Error from server \(Forbidden\)/)
    expect(Object.keys(cluster.errors)).toEqual(['endpointSlices'])
    expect(cluster.items.pvcs).toHaveLength(4)
    expect(cluster.items.certificates).toHaveLength(3)
  })

  it('nulls an oversize listing (maxBuffer) without failing the snapshot', async () => {
    process.env.BIG_PVC = '1'
    const s = await collectSnapshot()
    expect(s.cluster.items.pvcs).toBeNull()
    expect(s.cluster.error).toMatch(/^pvcs: .*maxBuffer/)
    expect(Object.keys(s.cluster.errors)).toEqual(['pvcs'])
    expect(s.cluster.items.certificates).toHaveLength(3)
    expect(s.pods).toHaveLength(7)
  })

  it('nulls a listing whose row has the wrong column count', async () => {
    fix('certificates.cert-manager.io', 'apps web-tls True\n')
    const s = await collectSnapshot()
    expect(s.cluster.items.certificates).toBeNull()
    expect(s.cluster.error).toMatch(/^certificates: unparsable kubectl row \(3 of 5 columns\)/)
  })

  it('pages every new listing and never reads Secrets or secret data', () => {
    for (const l of [LISTINGS.pvcs, LISTINGS.endpointSlices, LISTINGS.certificates]) {
      expect(l.args.slice(0, 2)).toEqual(['get', expect.stringMatching(/^(persistentvolumeclaims|endpointslices\.discovery\.k8s\.io|certificates\.cert-manager\.io)$/)])
      expect(l.args).toContain(`--chunk-size=${CHUNK_SIZE}`)
      expect(l.args).toContain('-A')
      expect(l.args.join(' ')).toMatch(/-o (custom-columns|jsonpath)=/)
      expect(l.args.join(' ')).not.toMatch(/secret|\.data|tls\.|-o json(\s|$)|-o yaml/i)
    }
  })
})

describe('dco_k8s_snapshot argv and tool wiring', () => {
  const tool = kubernetesTools.find(t => t.name === 'dco_k8s_snapshot')!

  it('runs only the fixed, paged, projected listings, whatever the caller sends', async () => {
    await tool.execute({ namespace: '--server=https://attacker.example.com', args: ['--token=x'], resource: 'secrets' })
    const expected = Object.values(LISTINGS).map(l => l.args.join(' ')).sort()
    expect(calls().sort()).toEqual(expected)
    for (const l of Object.values(LISTINGS)) {
      expect(l.args).toContain(`--chunk-size=${CHUNK_SIZE}`)
      expect(l.args.join(' ')).toMatch(/-o (custom-columns|jsonpath)=/)
      expect(l.args[0]).toBe('get')
    }
    expect(calls().join(' ')).not.toMatch(/secret|attacker|token|-o json(\s|$)|-o yaml|--raw/i)
    expect(calls()).toHaveLength(Object.keys(LISTINGS).length)
    expect(tool.inputSchema).toEqual({ type: 'object', properties: {} })
  })

  it('returns parseable JSON', async () => {
    expect(JSON.parse(await tool.execute({}) as string).nodes).toHaveLength(3)
  })

  it('is on the read-only allowlist and survives read-only filtering', () => {
    expect(READ_ONLY_TOOLS.has('dco_k8s_snapshot')).toBe(true)
    expect(readOnlyBuiltins(kubernetesTools).map(t => t.name)).toContain('dco_k8s_snapshot')
  })

  it('is audited at severity 10 (no incident)', () => {
    expect(Object.prototype.hasOwnProperty.call(TOOL_SEVERITY, 'dco_k8s_snapshot')).toBe(true)
    expect(TOOL_SEVERITY.dco_k8s_snapshot).toBeLessThan(60)
    expect(getToolSeverity('dco_k8s_snapshot')).toBe(10)
  })
})
