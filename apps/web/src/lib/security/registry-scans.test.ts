import { beforeEach, describe, expect, it, vi } from 'vitest'

const vault = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@/lib/vault', () => ({ readVaultSecret: vault.read }))
import { parseImageRef, RegistryClient, registryScansConfig, runningImages } from './registry-scans'

const D = (c: string) => `sha256:${c.repeat(64)}`
const CFG = { url: 'https://registry.example.com', username: 'u', password: 'p', projects: { 'docker.io': 'hub' } }

describe('parseImageRef', () => {
  it.each([
    ['redis', 'docker.io', 'library/redis', 'latest', null],
    ['org/app:1.2', 'docker.io', 'org/app', '1.2', null],
    ['quay.io/a/b/c:v1', 'quay.io', 'a/b/c', 'v1', null],
    ['localhost:5000/x', 'localhost:5000', 'x', 'latest', null],
    [`ghcr.io/o/r@${D('a')}`, 'ghcr.io', 'o/r', null, D('a')],
    [`ghcr.io/o/r:v2@${D('a')}`, 'ghcr.io', 'o/r', 'v2', D('a')],
  ])('%s', (image, registry, repo, tag, digest) => expect(parseImageRef(image)).toEqual({ registry, repo, tag, digest }))
  it.each([D('a'), 'ghcr.io/a/../b', 'a b', '', 'x@sha256:short'])('refuses %s', image => expect(parseImageRef(image)).toBeNull())
})

describe('runningImages', () => {
  it('takes the digest that runs, once per image, and skips finished pods', () => {
    const pod = (image: string, imageID: string, phase = 'Running') => ({
      spec: { containers: [{ name: 'c', image }] }, status: { phase, containerStatuses: [{ name: 'c', imageID }] },
    })
    const got = runningImages({ items: [
      pod('redis:7', `docker.io/library/redis@${D('a')}`), pod('redis:7', `docker.io/library/redis@${D('a')}`),
      pod('redis:7', D('b')), pod('old:1', '', 'Succeeded'),
    ] })
    expect(got.map(r => [r.repo, r.digest])).toEqual([['library/redis', D('a')], ['library/redis', null]])
  })
  it('throws on anything but a pod list', () => expect(() => runningImages({ error: 'x' })).toThrow())
})

describe('RegistryClient', () => {
  const calls: Array<{ path: string; headers: Record<string, string> }> = []
  const client = (replies: Record<string, unknown>) => new RegistryClient(CFG, (async (url: string, init: RequestInit) => {
    const path = url.replace('https://registry.example.com/api/v2.0', '')
    calls.push({ path, headers: init.headers as Record<string, string> })
    const hit = replies[path]
    return typeof hit === 'number' ? new Response('', { status: hit }) : new Response(JSON.stringify(hit ?? {}), { status: hit ? 200 : 404 })
  }) as unknown as typeof fetch)
  const base = '/projects/hub/repositories/library%252Fredis/artifacts/'
  const enc = (d: string) => encodeURIComponent(d)
  const ref = parseImageRef(`redis@${D('a')}`)!
  const done = { r: { scan_status: 'Success' } }
  beforeEach(() => { calls.length = 0 })

  it('reads an image’s report, asking for both formats', async () => {
    const got = await client({
      [`${base}${enc(D('a'))}?with_scan_overview=true`]: { digest: D('a'), scan_overview: done },
      [`${base}${D('a')}/additions/vulnerabilities`]: { r: { vulnerabilities: [
        { id: 'CVE-2026-1', package: 'zlib', version: '1', fix_version: '2', severity: 'High', preferred_cvss: { score_v3: 7.5, vector_v3: 'CVSS:3.1/AV:N/AC:L' } },
        { id: 'CVE-2026-2', package: 'zlib', version: '1', fix_version: '', severity: 'Low' }, { package: 'nameless' },
      ] } },
    }).report(ref)
    expect(got).toMatchObject({ ok: true, vulnerabilities: [
      { id: 'CVE-2026-1', fixVersion: '2', cvssScore: 7.5 }, { id: 'CVE-2026-2', fixVersion: null, cvssScore: null }] })
    expect(calls[0].headers['X-Accept-Vulnerabilities']).toMatch(/version=1\.1.*version=1\.0/)
  })
  it('uses the running platform of a multi-platform image', async () => {
    const got = await client({
      [`${base}${enc(D('a'))}?with_scan_overview=true`]: { digest: D('a'), references: [
        { child_digest: D('c'), platform: { os: 'linux', architecture: 'arm64' } }, { child_digest: D('b'), platform: { os: 'linux', architecture: 'amd64' } }] },
      [`${base}${enc(D('b'))}?with_scan_overview=true`]: { digest: D('b'), scan_overview: done },
      [`${base}${D('b')}/additions/vulnerabilities`]: { r: { vulnerabilities: null } },
    }).report(ref)
    expect(got).toEqual({ ok: true, vulnerabilities: [] })
  })
  it('never reads "no report" as "no vulnerabilities"', async () => {
    const at = `${base}${enc(D('a'))}?with_scan_overview=true`
    expect(await client({}).report(ref)).toEqual({ ok: false, reason: 'not_in_registry' })
    expect(await client({ [at]: { digest: D('a') } }).report(ref)).toEqual({ ok: false, reason: 'not_scanned' })
    expect(await client({ [at]: { digest: D('a'), scan_overview: { r: { scan_status: 'Error' } } } }).report(ref)).toEqual({ ok: false, reason: 'not_scanned' })
    expect(await client({}).report(parseImageRef('quay.io/a/b')!)).toEqual({ ok: false, reason: 'not_in_registry' })
    await expect(client({ [at]: 401 }).report(ref)).rejects.toThrow('HTTP 401')
  })
  it('finds the registry’s own images by their project', async () => {
    await client({}).report(parseImageRef('registry.example.com/team/app:1')!)
    expect(calls[0].path).toBe('/projects/team/repositories/app/artifacts/1?with_scan_overview=true')
  })
})

describe('registryScansConfig', () => {
  it('is off without a secret, and refuses plain http', async () => {
    vault.read.mockResolvedValueOnce(null)
    expect(await registryScansConfig()).toBeNull()
    vault.read.mockResolvedValueOnce({ ...CFG, projects: '{"docker.io":"hub"}' })
    expect(await registryScansConfig()).toEqual(CFG)
    vault.read.mockResolvedValueOnce({ ...CFG, url: 'http://registry.example.com', projects: '' })
    await expect(registryScansConfig()).rejects.toThrow('https')
  })
})
