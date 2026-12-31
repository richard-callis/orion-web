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

describe('RegistryClient, a multi-platform image in a proxy cache', () => {
  const OCI_INDEX = 'application/vnd.oci.image.index.v1+json'
  const LIST = 'application/vnd.docker.distribution.manifest.list.v2+json'
  const calls: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }> = []
  const v2 = () => calls.filter(c => c.url.includes('/v2/'))
  const done = { r: { scan_status: 'Success' } }
  // Resolved digests are remembered by the process, so every test takes its own.
  let n = 0
  let index = ''
  let platform = ''
  beforeEach(() => {
    calls.length = 0
    n++
    index = `sha256:1${String(n).padStart(63, '0')}`
    platform = `sha256:2${String(n).padStart(63, '0')}`
  })

  /** A Harbor that holds only the platform's artifact; `over` changes what it answers. */
  const harbor = (over: { token?: number; manifest?: number | object; artifacts?: Record<string, object> } = {}, cfg = CFG) =>
    new RegistryClient(cfg, (async (url: string, init: RequestInit & { headers: Record<string, string> }) => {
      calls.push({ url, init })
      const reply = (body: unknown) => (typeof body === 'number' ? new Response('', { status: body }) : new Response(JSON.stringify(body)))
      if (url.includes('/service/token')) return reply(over.token ?? { token: 'tok.en' })
      if (url.includes('/v2/')) {
        return reply(over.manifest ?? { manifests: [
          { digest: D('c'), platform: { os: 'linux', architecture: 'arm64' } }, { digest: platform, platform: { os: 'linux', architecture: 'amd64' } }] })
      }
      if (url.includes('/additions/')) return reply({ r: { vulnerabilities: [{ id: 'CVE-2026-1', package: 'zlib' }] } })
      const artifacts = over.artifacts ?? { [platform]: { digest: platform, scan_overview: done } }
      const hit = Object.entries(artifacts).find(([d]) => url.includes(`/artifacts/${encodeURIComponent(d)}?`))
      return reply(hit ? hit[1] : 404)
    }) as unknown as typeof fetch)
  const image = (digest = index, repo = 'redis') => parseImageRef(`${repo}@${digest}`)!

  it('finds the platform in the index and reads its report, asking /v2 for an index only', async () => {
    expect(await harbor().report(image())).toMatchObject({ ok: true, vulnerabilities: [{ id: 'CVE-2026-1' }] })
    const [token, manifest] = [calls[1], calls[2]]
    expect(token.url).toBe('https://registry.example.com/service/token?service=harbor-registry&scope=repository%3Ahub%2Flibrary%2Fredis%3Apull')
    expect(token.init.headers.Authorization).toMatch(/^Basic /)
    expect(manifest.url).toBe(`https://registry.example.com/v2/hub/library/redis/manifests/${index}`)
    expect(manifest.init.headers).toEqual({ Authorization: 'Bearer tok.en', Accept: `${OCI_INDEX}, ${LIST}` })
    for (const c of calls) expect(c.init).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) })
    expect(v2()).toHaveLength(1)
  })

  it('asks /v2 nothing when the first lookup answers, outside a proxy cache, or for a single image', async () => {
    await harbor({ artifacts: { [index]: { digest: index, scan_overview: done } } }).report(image())
    await harbor().report(parseImageRef(`registry.example.com/team/app@${index}`)!)
    const single = { digest: index, manifest_media_type: 'application/vnd.oci.image.manifest.v1+json' }
    expect(await harbor({ artifacts: { [index]: single } }).report(image())).toEqual({ ok: false, reason: 'not_scanned' })
    expect(calls.filter(c => c.url.includes('/v2/') || c.url.includes('/service/'))).toEqual([])
  })

  it('looks up an unscanned index without a usable platform, by the proxy project’s own name too', async () => {
    const artifacts = { [index]: { digest: index, references: [] }, [platform]: { digest: platform, scan_overview: done } }
    expect(await harbor({ artifacts }).report(parseImageRef(`registry.example.com/hub/library/redis@${index}`)!)).toMatchObject({ ok: true })
    expect(v2()).toHaveLength(1)
  })

  it.each([401, 403, 404])('leaves the image not in the registry on HTTP %i', async status => {
    expect(await harbor({ token: status }).report(image())).toEqual({ ok: false, reason: 'not_in_registry' })
    expect(await harbor({ manifest: status }).report(image())).toEqual({ ok: false, reason: 'not_in_registry' })
  })

  it('never counts a reply that is no index, or an unscanned platform, as clean', async () => {
    expect(await harbor({ manifest: { layers: [] } }).report(image())).toEqual({ ok: false, reason: 'not_in_registry' })
    expect(await harbor({ artifacts: { [platform]: { digest: platform } } }).report(image())).toEqual({ ok: false, reason: 'not_scanned' })
  })

  it.each(['token', 'manifest'] as const)('stops asking for a project once its %s request hits the pull limit', async at => {
    const client = harbor({ [at]: 429 })
    const error = await client.report(image()).catch((e: Error) => e.message)
    expect(error).toContain('HTTP 429')
    expect(error).not.toMatch(/tok\.en|Basic|Bearer/)
    const asked = () => calls.filter(c => !c.url.includes('/api/')).length
    const before = asked()
    await expect(client.report(image(D('d'), 'nginx'))).rejects.toThrow('HTTP 429')
    expect(asked()).toBe(before)
  })

  it('says when the registry fails, without the token or the reply', async () => {
    await expect(harbor({ manifest: 500 }).report(image())).rejects.toThrow('HTTP 500')
    await expect(harbor({ token: { token: 'a\nb' } }).report(image())).rejects.toThrow(/^registry: unusable token$/)
    await expect(harbor({ token: {} }).report(image())).rejects.toThrow('unusable token')
  })

  it('asks for an index digest once, but for a tag every scan', async () => {
    await harbor().report(image())
    expect(await harbor().report(image())).toMatchObject({ ok: true })
    expect(v2()).toHaveLength(1)
    await harbor().report(parseImageRef('redis:7')!)
    await harbor().report(parseImageRef('redis:7')!)
    expect(v2().map(c => c.url.split('/manifests/')[1])).toEqual([index, '7', '7'])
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
