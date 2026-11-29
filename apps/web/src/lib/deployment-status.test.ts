import { describe, it, expect } from 'vitest'
import { deploymentStatus, verdictOf, type Verdict } from './deployment-status'
import type { ArgoApp } from './security/argocd-alerts'

const NOW = new Date('2026-11-28T10:00:00Z')
const SHA = 'abc1234def5678'
const base: ArgoApp = { name: 'web', syncStatus: 'Synced', healthStatus: 'Healthy', revision: SHA, images: ['ghcr.io/example/web:abc1234'], operation: { phase: 'Succeeded', revision: SHA } }
const env = (apps: ArgoApp[], ageSec = 30) => ({ id: 'e1', name: 'prod', metadata: { argocd: { reportedAt: new Date(NOW.getTime() - ageSec * 1000).toISOString(), applications: apps } } })
const v = (a: Partial<ArgoApp>, want = {}, ageSec = 30): Verdict => deploymentStatus(env([{ ...base, ...a }], ageSec), 'web', want, NOW).verdict

describe('deployment_status verdict matrix', () => {
  it.each<[string, Partial<ArgoApp>, object, Verdict]>([
    ['synced and healthy', {}, {}, 'healthy'],
    ['progressing rollout', { healthStatus: 'Progressing' }, {}, 'progressing'],
    ['degraded', { healthStatus: 'Degraded' }, {}, 'degraded'],
    ['missing resources', { healthStatus: 'Missing' }, {}, 'degraded'],
    ['sync running', { syncStatus: 'OutOfSync', operation: { phase: 'Running' } }, {}, 'syncing'],
    ['sync failed', { syncStatus: 'OutOfSync', operation: { phase: 'Failed', revision: SHA } }, {}, 'failed'],
    ['sync errored', { operation: { phase: 'Error' } }, {}, 'failed'],
    ['out of sync, nothing running', { syncStatus: 'OutOfSync', operation: { phase: 'Succeeded', revision: 'old1234' } }, {}, 'pending'],
    ['suspended', { healthStatus: 'Suspended' }, {}, 'progressing'],
    ['expected revision synced', {}, { revision: 'abc1234' }, 'healthy'],
    ['expected revision not seen yet', {}, { revision: 'fff9999' }, 'pending'],
    ['expected revision seen, not applied', { syncStatus: 'OutOfSync', revision: 'fff9999aaa', operation: { phase: 'Succeeded', revision: SHA } }, { revision: 'fff9999' }, 'syncing'],
    ['expected image running', {}, { image: 'ghcr.io/example/web:abc1234' }, 'healthy'],
    ['expected image by repo:tag tail', {}, { image: 'example/web:abc1234' }, 'healthy'],
    ['expected image not yet in the app', {}, { image: 'ghcr.io/example/web:new' }, 'pending'],
    ['expected image rolled out but degraded', { healthStatus: 'Degraded' }, { image: 'ghcr.io/example/web:abc1234' }, 'degraded'],
    ['an older failed sync is not the awaited revision', { syncStatus: 'OutOfSync', operation: { phase: 'Failed', revision: 'old1234' } }, { revision: 'fff9999' }, 'pending'],
    ['short expected revision is refused', {}, { revision: 'abc' }, 'pending'],
  ])('%s', (_n, app, want, expected) => { expect(v(app, want)).toBe(expected) })

  it('old data is stale whatever the app says', () => {
    expect(v({}, {}, 11 * 60)).toBe('stale')
    expect(deploymentStatus({ id: 'e', name: 'n', metadata: {} }, 'web', {}, NOW)).toMatchObject({ verdict: 'stale', reportedAt: null })
  })

  it('an unknown app is pending and lists the known apps', () => {
    const r = deploymentStatus(env([base]), 'wbe', {}, NOW)
    expect(r).toMatchObject({ verdict: 'pending', knownApps: ['web'] })
    expect(verdictOf(undefined, 0, {}).verdict).toBe('pending')
  })

  it('reports desired vs synced revision, expectations and resources', () => {
    const r = deploymentStatus(env([{ ...base, syncStatus: 'OutOfSync', revision: 'new5678', resources: [{ kind: 'Deployment', name: 'web', status: 'OutOfSync', health: 'Progressing' }] }]), 'web', { image: 'ghcr.io/example/web:abc1234', revision: 'new5678' }, NOW)
    expect(r).toMatchObject({
      sync: { status: 'OutOfSync', desiredRevision: 'new5678', syncedRevision: SHA }, ageSec: 30,
      expected: { image: 'ghcr.io/example/web:abc1234', matched: true, revision: 'new5678' },
      resources: [{ kind: 'Deployment', name: 'web', sync: 'OutOfSync', health: 'Progressing', workload: true }],
    })
  })

  it('output stays far below the agent tool cap even for a hostile watcher payload', () => {
    const big = 'x'.repeat(100_000)
    const a = { ...base, message: big, operation: { phase: 'Succeeded', message: big }, images: Array.from({ length: 500 }, () => big), resources: Array.from({ length: 500 }, (_, i) => ({ kind: 'Pod', name: `${i}`, message: big })) }
    const out = JSON.stringify(deploymentStatus(env([a, ...Array.from({ length: 200 }, (_, i) => ({ ...base, name: `a${i}` }))]), 'zzz', {}, NOW))
    expect(out.length).toBeLessThan(10_000)
    expect(JSON.stringify(deploymentStatus(env([a]), 'web', {}, NOW)).length).toBeLessThan(20_000)
  })
})
