import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/vault', () => ({ VAULT_ADDR: 'https://vault.example.com:8200', vaultFetch: vi.fn() }))

import { classify, observeContainers, runContainerHealth, runVaultHealth, type Obs } from './dco-health'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const events = () => h.db.t.securityEvent
const ok: Obs = { state: 'running', health: 'healthy', restartCount: 0, exitCode: null }

// A fake docker-read-proxy: containers by compose service; a service missing from the map has no container.
const proxy = (c: Record<string, Partial<Obs>>) => async (path: string) => {
  if (path.startsWith('/containers/json')) return Object.keys(c).map(s => ({ Id: `${'a'.repeat(11)}${s.length}`.padEnd(12, '0'), Labels: { 'com.docker.compose.project': 'deploy', 'com.docker.compose.service': s } }))
  const s = Object.keys(c).find(k => path.includes(`${'a'.repeat(11)}${k.length}`))!
  const o = { ...ok, ...c[s] }
  return { State: { Status: o.state, Health: o.health === 'none' ? undefined : { Status: o.health }, ExitCode: o.exitCode }, RestartCount: o.restartCount }
}
const poll = (min: number, c: Record<string, Partial<Obs>>) => runContainerHealth(at(min), proxy(c))

beforeEach(async () => {
  h.db = fakeDb()
  h.db.prisma.sourceHealth = { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 0 })) }
  const a = await h.db.prisma.asset.create({ data: { key: 'host:orion', kind: 'host', name: 'orion', tags: ['docker_read'] } })
  await h.db.prisma.expectedContainer.create({ data: { assetId: a.id, project: 'deploy', service: 'postgres' } })
})

describe('classify', () => {
  it('needs the grace for missing / not running / unhealthy; a crash loop needs 3 polls and no grace', () => {
    const fresh = at(-1), old = at(-3)
    expect(classify({ ...ok, state: 'missing' }, 0, fresh, T0)).toBeNull()
    expect(classify({ ...ok, state: 'missing' }, 0, old, T0)).toBe('missing')
    expect(classify({ ...ok, state: 'exited' }, 0, old, T0)).toBe('exited')
    expect(classify({ ...ok, state: 'dead' }, 0, old, T0)).toBe('exited')
    expect(classify({ ...ok, health: 'unhealthy' }, 0, old, T0)).toBe('unhealthy')
    expect(classify({ ...ok, health: 'starting' }, 0, old, T0)).toBeNull()
    expect(classify({ ...ok, state: 'restarting' }, 2, old, T0)).toBeNull()
    expect(classify({ ...ok, state: 'restarting' }, 3, fresh, T0)).toBe('restarting')
  })
})

describe('container health', () => {
  it('a removed container (the Postgres incident) raises one sev-70 event after the grace, once, and recovery retitles that event', async () => {
    expect(await poll(0, { postgres: {} })).toBe('ok')
    await poll(1, {}); await poll(2, {})
    expect(events()).toEqual([])
    for (const m of [3, 4, 5]) await poll(m, {})
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.container.missing', source: 'containers', severity: 70, title: 'Expected container missing: postgres' })
    expect(events()[0].rawEvent).toMatchObject({ project: 'deploy', service: 'postgres', observedState: 'missing' })
    await poll(6, { postgres: {} })
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Expected container missing: postgres (recovered)')
    expect(events()[0].rawEvent.recoveredAt).toEqual(at(6))
    await poll(7, { postgres: {} })
    expect(events()[0].title).toBe('Expected container missing: postgres (recovered)') // not retitled again
  })

  it('exited and unhealthy: severities 70 and 50, titles static per problem', async () => {
    await poll(0, { postgres: {} })
    await poll(1, { postgres: { state: 'exited', exitCode: 137 } }); await poll(4, { postgres: { state: 'exited', exitCode: 137 } })
    expect(events()[0]).toMatchObject({ type: 'dco.container.exited', severity: 70, title: 'Expected container not running: postgres' })
    expect(events()[0].rawEvent.exitCode).toBe(137)
    await poll(5, { postgres: { health: 'unhealthy' } }); await poll(8, { postgres: { health: 'unhealthy' } })
    expect(events().find((e: any) => e.type === 'dco.container.unhealthy')).toMatchObject({ severity: 50, title: 'Expected container unhealthy: postgres' })
  })

  it('a crash loop is the restart count rising (or state restarting) on 3 polls in a row; one restart, or a skipped poll in a loop, behaves', async () => {
    await poll(0, { postgres: {} })
    await poll(1, { postgres: { restartCount: 1 } }); await poll(2, { postgres: { restartCount: 1 } }); await poll(3, { postgres: { restartCount: 1 } })
    expect(events()).toEqual([]) // a single restart (a deploy) is not a loop
    for (const [m, n] of [[4, 2], [5, 3], [6, 4]] as const) await poll(m, { postgres: { restartCount: n } })
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.container.restarting', severity: 70, title: 'Expected container crash-looping: postgres' })
    await poll(7, { postgres: { restartCount: 4 } }) // one quiet poll between backoffs: still the same loop
    await poll(8, { postgres: { restartCount: 5 } })
    expect(events()).toHaveLength(1)
    await poll(9, { postgres: { restartCount: 5 } }); await poll(10, { postgres: { restartCount: 5 } })
    expect(events()[0].title).toMatch(/\(recovered\)$/)
  })

  it('a problem still inside its grace does not retitle the open event: exited then removed stays open until the container runs', async () => {
    await poll(0, { postgres: {} })
    await poll(1, { postgres: { state: 'exited', exitCode: 1 } }); await poll(4, { postgres: { state: 'exited', exitCode: 1 } })
    expect(events()).toHaveLength(1)
    await poll(5, {}) // removed: 'missing' only fires after its own grace
    expect(events()[0].title).toBe('Expected container not running: postgres')
    await poll(6, { postgres: {} })
    expect(events()[0].title).toBe('Expected container not running: postgres (recovered)')
  })

  it('a crash loop that ends with the container exited is not retitled recovered', async () => {
    await poll(0, { postgres: {} })
    for (const [m, n] of [[1, 1], [2, 2], [3, 3]] as const) await poll(m, { postgres: { restartCount: n } })
    expect(events()[0].type).toBe('dco.container.restarting')
    await poll(4, { postgres: { state: 'exited', restartCount: 3 } }); await poll(5, { postgres: { state: 'exited', restartCount: 3 } })
    expect(events()[0].title).toBe('Expected container crash-looping: postgres')
  })

  it('a stopped expectation, a disabled row, a muted host and a service name with "scan" never leak into titles', async () => {
    const [row] = h.db.t.expectedContainer, [asset] = h.db.t.asset
    row.expectedState = 'stopped'
    await poll(0, {}); await poll(5, {})
    expect(events()).toEqual([])
    row.expectedState = 'running'; asset.muteUntil = at(60)
    await poll(6, {}); await poll(9, {})
    expect(events()).toEqual([])
    asset.muteUntil = null; row.service = 'port_scan'
    await poll(10, {}); await poll(13, {})
    expect(events()[0].title).toBe('Expected container missing') // titleSlug refuses a name that could trip a title rule
    row.enabled = false; h.db.t.securityEvent.length = 0
    expect(await poll(20, {})).toBe('skipped')
    expect(events()).toEqual([])
  })

  it('an unreadable proxy changes no row and does not refresh the health row; with no tagged host, no URL or no rows nothing is written', async () => {
    await poll(0, { postgres: {} })
    const before = JSON.stringify(h.db.t.expectedContainer)
    h.db.prisma.sourceHealth.upsert.mockClear()
    await expect(runContainerHealth(at(1), async () => { throw new Error('connection refused') })).rejects.toThrow('refused')
    expect(JSON.stringify(h.db.t.expectedContainer)).toBe(before)
    expect(h.db.prisma.sourceHealth.upsert).not.toHaveBeenCalled()
    expect(await runContainerHealth(at(2), null)).toBe('skipped')
    expect(h.db.prisma.sourceHealth.deleteMany).toHaveBeenCalledWith({ where: { source: 'containers' } })
    h.db.t.asset[0].tags = []
    expect(await poll(3, { postgres: {} })).toBe('skipped')
  })

  it('observeContainers picks the running container of a service and ignores one-off runs and unlisted Ids', async () => {
    const get = vi.fn(async (p: string) => p.startsWith('/containers/json')
      ? [{ Id: 'b'.repeat(12), Labels: { 'com.docker.compose.project': 'deploy', 'com.docker.compose.service': 'db', 'com.docker.compose.oneoff': 'True' } },
         { Id: 'c'.repeat(12), Labels: { 'com.docker.compose.project': 'deploy', 'com.docker.compose.service': 'db' } },
         { Id: '../x', Labels: { 'com.docker.compose.project': 'deploy', 'com.docker.compose.service': 'db' } }]
      : { State: { Status: 'running', Health: { Status: 'healthy' }, ExitCode: 0 }, RestartCount: 2 })
    const out = await observeContainers(get, [{ project: 'deploy', service: 'db' }, { project: 'deploy', service: 'nope' }])
    expect(out.get('deploy/db')).toEqual({ state: 'running', health: 'healthy', restartCount: 2, exitCode: 0 })
    expect(out.get('deploy/nope')!.state).toBe('missing')
    expect(get.mock.calls.map(c => c[0])).toEqual(['/containers/json?all=1', `/containers/${'c'.repeat(12)}/json`])
  })
})

describe('Vault seal state', () => {
  const fetcher = (body: unknown) => (async () => ({ json: async () => body })) as any
  const sealedAt = () => h.db.t.securityConfig.find((c: any) => c.key === 'dco.vault.sealedSince')

  it('sealed = one sev-90 event, kept across polls; unsealed retitles the same event with the duration', async () => {
    expect(await runVaultHealth(at(0), fetcher({ sealed: true }))).toBe('sealed')
    expect(events()).toEqual([]) // inside the grace: a Vault restart is sealed until the unsealer's next poll
    await runVaultHealth(at(5), fetcher({ sealed: true }))
    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({ type: 'dco.vault.sealed', source: 'vault_seal', severity: 90, title: 'Vault is sealed' })
    expect(await runVaultHealth(at(17), fetcher({ sealed: false }))).toBe('unsealed')
    expect(events()).toHaveLength(1)
    expect(events()[0].title).toBe('Vault is sealed (unsealed after 17 min)')
    expect(JSON.parse(sealedAt().value)).toBeNull()
    await runVaultHealth(at(18), fetcher({ sealed: false }))
    expect(events()).toHaveLength(1)
  })

  it('a second seal is a new event; an unreachable or malformed answer raises nothing and keeps the state', async () => {
    await runVaultHealth(at(0), fetcher({ sealed: true })); await runVaultHealth(at(2), fetcher({ sealed: true }))
    expect(await runVaultHealth(at(1), async () => { throw new Error('refused') })).toBe('unreachable')
    expect(await runVaultHealth(at(2), fetcher({ errors: ['x'] }))).toBe('unreachable')
    expect(JSON.parse(sealedAt().value)).toBe(at(0).toISOString())
    await runVaultHealth(at(3), fetcher({ sealed: false })); await runVaultHealth(at(60), fetcher({ sealed: true })); await runVaultHealth(at(62), fetcher({ sealed: true }))
    expect(events().map((e: any) => e.dedupKey)).toEqual([`dco.vault.sealed:${at(0).toISOString()}`, `dco.vault.sealed:${at(60).toISOString()}`])
  })

  it('a seal that ends inside the grace raises no event and clears the state; an uninitialized Vault (fresh install) is not a seal', async () => {
    await runVaultHealth(at(0), fetcher({ sealed: true })); await runVaultHealth(at(1), fetcher({ sealed: false }))
    expect(events()).toEqual([])
    expect(JSON.parse(sealedAt().value)).toBeNull()
    expect(await runVaultHealth(at(10), fetcher({ sealed: true, initialized: false }))).toBe('not_initialized')
    await runVaultHealth(at(20), fetcher({ sealed: true, initialized: false }))
    expect(events()).toEqual([])
  })

  it('a readable answer refreshes the vault_seal health row; an unreachable Vault does not', async () => {
    h.db.prisma.sourceHealth.upsert.mockClear()
    await runVaultHealth(at(0), async () => { throw new Error('refused') })
    expect(h.db.prisma.sourceHealth.upsert).not.toHaveBeenCalled()
    await runVaultHealth(at(1), fetcher({ sealed: false }))
    expect(h.db.prisma.sourceHealth.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { source: 'vault_seal' } }))
  })
})
