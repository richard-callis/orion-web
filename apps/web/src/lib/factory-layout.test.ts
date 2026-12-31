import { describe, it, expect, vi, afterEach } from 'vitest'
import { factoryExclude, factoryNamespace, isFactoryBasePath, mergeExclude } from './factory-layout'

const h = vi.hoisted(() => ({ basePath: 'deployments/factory' }))
vi.mock('./settings-registry', () => ({ getSetting: async (key: string) => {
  if (key !== 'factory.deploy.basePath') throw new Error(`Unknown setting ${key}`)
  return h.basePath
} }))
vi.mock('./bootstrap/config', () => ({ ARGOCD_SERVER: 'http://argocd.example.com', ARGOCD_PASSWORD: 'test', ORION_URL: 'http://orion.example.com', MANAGEMENT_IP: '10.0.0.2' }))
const git = vi.hoisted(() => ({ provider: null as any }))
vi.mock('./git-provider', () => ({ getGitProvider: async () => git.provider, getGitProviderConfig: async () => null }))

const ROOT_APP = 'argocd/root-application.yaml'
/** A git provider over one in-memory repo. */
function fakeRepo(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial))
  const provider = {
    isHealthy: async () => true,
    ensureRepo: async () => ({ fullName: 'orion/demo', htmlUrl: 'http://git.example.com/orion/demo' }),
    ensureWebhook: async () => {},
    readFile: async (_o: string, _r: string, path: string) => {
      const content = files.get(path)
      if (content === undefined) throw new Error(`Gitea GET raw ${path} → 404: not found`)
      return content
    },
    commitFiles: async (c: { files: { path: string; content: string }[] }) => { for (const f of c.files) files.set(f.path, f.content) },
  }
  return { files, provider }
}

/**
 * Argo CD's match for the syntax used here: gobwas/glob with no separators (util/glob/glob.go), so `*`
 * crosses `/`; `{a,b}` is either. v1.0.0 (current stable) and v0.2.3 (Argo CD up to at least v3.4.0) agree on
 * the single pattern; v0.2.3 wrongly matches app name 'app' inside a brace group.
 */
const excluded = (glob: string, path: string) =>
  new RegExp(`^${glob.replace(/[.]/g, '\\.').replace(/\*/g, '.*').replace(/\{/g, '(').replace(/\}/g, ')').replace(/,/g, '|')}$`).test(path)

afterEach(() => { vi.unstubAllGlobals(); h.basePath = 'deployments/factory' })

describe('factory exclude', () => {
  it.each([['deployments', 'factory/*/app/*', 'factory'], ['.', 'deployments/factory/*/app/*', 'deployments/factory']])('source %s: test render', (source, glob, rel) => {
    expect(factoryExclude('deployments/factory', source)).toBe(glob)
    for (const p of ['demo/app/x.yaml', 'demo/app/sub/x.yaml', 'app/app/x.yaml']) expect([p, excluded(glob, `${rel}/${p}`)]).toEqual([p, true])
    for (const p of ['demo/application.yaml', 'demo/namespace.yaml', 'app/application.yaml', 'app/namespace.yaml']) expect([p, excluded(glob, `${rel}/${p}`)]).toEqual([p, false])
  })
  it('refuses a base path outside the source path', () => {
    expect(() => factoryExclude('deployments/factory', 'clusters')).toThrow('not a folder inside')
  })
  it.each(['', 'factory', 'deployments', 'deployments/', '/deployments/factory', 'deployments/factory/', 'deployments//factory', 'deployments/../factory',
    'deployments/./factory', 'deployments/*', 'deployments/a?', 'deployments/[a]', 'deployments/{a,b}', "deployments/a'b", 'deployments/a b', 'deploymentsx/factory', 'deployments/apps/app', 'deployments/team/app/prod'])('rejects base path %j', v => {
    expect(isFactoryBasePath(v)).toBe(false)
  })
  it('merges with an existing exclude, once', () => {
    const p = 'factory/*/app/*'
    expect(mergeExclude(undefined, p)).toBe(p)
    expect(mergeExclude('', p)).toBe(p)
    expect(mergeExclude('x.yaml', p)).toBe(`{x.yaml,${p}}`)
    expect(mergeExclude('{a.yaml,b/*}', p)).toBe(`{a.yaml,b/*,${p}}`)
    expect(mergeExclude('{a,b}/{c,d}', p)).toBe(`{{a,b}/{c,d},${p}}`)
    const escaped = `{a.yaml\\,b.yaml,${p}}` // a comma outside braces is literal, and stays so
    expect(mergeExclude('a.yaml,b.yaml', p)).toBe(escaped)
    expect(mergeExclude('[a,b]\\,{c,d},e', p)).toBe(`{[a,b]\\,{c,d}\\,e,${p}}`)
    for (const e of [p, `{x.yaml,${p}}`, `{{a,b}/{c,d},${p}}`, escaped]) expect(mergeExclude(e, p)).toBe(e)
  })
})

describe('factory namespace', () => {
  it('is factory-<app> for a name Kubernetes accepts', () => {
    expect(factoryNamespace('demo-app2')).toBe('factory-demo-app2')
    expect(factoryNamespace('a'.repeat(55))).toHaveLength(63)
    for (const bad of ['', 'Demo', 'a_b', 'a.b', '-a', 'a-', 'a/b', 'a'.repeat(56), 'app']) expect(() => factoryNamespace(bad)).toThrow('Invalid factory app name')
  })
})

describe('bootstrap root Application', () => {
  /** Runs the bootstrap step against a fake Argo CD. `app` is the root Application it has, if any. */
  async function configure(app?: { exclude?: string; project?: string }, getStatus?: number) {
    const gets: string[] = []
    const writes: { method: string; path: string; body: any }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const { pathname, search, searchParams } = new URL(url)
      if (init?.method) {
        if (init.method === 'PUT' && !app) return new Response('', { status: 404 }) // update-only
        writes.push({ method: init.method, path: pathname, body: JSON.parse(String(init.body)) })
        return new Response('{}')
      }
      gets.push(pathname + search)
      if (getStatus) return new Response('', { status: getStatus })
      // Only the list is answered: a GET by name hides a missing Application, or one in another project.
      if (pathname !== '/api/v1/applications' || searchParams.has('project')) return new Response('', { status: 403 })
      const items = app && [{ metadata: { name: 'demo' }, spec: { project: app.project ?? 'demo', source: { directory: { exclude: app.exclude } } } }]
      return new Response(JSON.stringify({ items: items ?? null }))
    }))
    const { argocdConfigureApp } = await import('./bootstrap/argocd')
    const ok = await argocdConfigureApp('token', 'Demo', 'http://git.example.com/orion/demo.git', 'https://10.0.0.1:6443')
    const write = writes.find(w => w.path.startsWith('/api/v1/applications'))
    return { ok, gets, writes, write, source: write?.body.spec.source }
  }

  it('creates a missing Application with the app folders excluded, from the base path setting', async () => {
    const { ok, gets, writes, write, source } = await configure()
    expect(ok).toBe(true)
    expect(gets).toEqual(['/api/v1/applications?name=demo&appNamespace=argocd'])
    expect(writes[0]).toMatchObject({ method: 'POST', path: '/api/v1/projects', body: { project: { metadata: { name: 'demo' } } } })
    expect(write).toMatchObject({ method: 'POST', path: '/api/v1/applications' })
    expect(source).toMatchObject({ path: 'deployments', directory: { recurse: true, exclude: 'factory/*/app/*' } })
    h.basePath = 'deployments/apps/factory'
    expect((await configure()).source.directory.exclude).toBe('apps/factory/*/app/*')
  })
  it('updates an existing one, keeping its exclude, and writes the same thing on a re-run', async () => {
    const first = await configure({ exclude: 'old/*' })
    expect(first.write).toMatchObject({ method: 'PUT', path: '/api/v1/applications/demo' })
    const { exclude } = first.source.directory
    expect(exclude).toBe('{old/*,factory/*/app/*}')
    expect((await configure({ exclude })).source.directory.exclude).toBe(exclude)
  })
  it('updates one that is in another project', async () => {
    const { write, source } = await configure({ project: 'default', exclude: 'old/*' })
    expect(write).toMatchObject({ method: 'PUT', path: '/api/v1/applications/demo' })
    expect(source.directory.exclude).toBe('{old/*,factory/*/app/*}')
  })
  it('keeps the old folder excluded after the base path changes', async () => {
    h.basePath = 'deployments/apps'
    expect((await configure({ exclude: 'factory/*/app/*' })).source.directory.exclude).toBe('{factory/*/app/*,apps/*/app/*}')
  })
  it('leaves the Application alone when its current exclude cannot be read', async () => {
    const { ok, write } = await configure({}, 500)
    expect([ok, write]).toEqual([false, undefined])
  })
})

describe('environment repo scaffold', () => {
  const scaffold = async (provider: unknown) => {
    const { bootstrapEnvironmentRepoWithProvider } = await import('./gitops')
    await bootstrapEnvironmentRepoWithProvider(provider as never, { owner: 'orion', repoName: 'demo', envType: 'cluster' })
  }
  const source = (exclude: string) => `path: .\n    directory:\n      recurse: true\n      exclude: '${exclude}'\n`

  it.each(['deployments/factory', 'deployments/apps/factory'])('excludes the app folders under %s, relative to the repo root', async basePath => {
    h.basePath = basePath
    const { files, provider } = fakeRepo()
    await scaffold(provider)
    expect(files.get(ROOT_APP)).toContain(source(`${basePath}/*/app/*`))
    expect(files.get(ROOT_APP)).toContain('Apply this only if')
    expect(files.get('README.md')).toContain(`${basePath.slice('deployments/'.length)}/<app>/`)
    expect(files.get('README.md')).not.toContain('clusters/')
  })
  it('leaves argocd/ out of the commit when the repo already has a root Application', async () => {
    const edited = "source:\n  repoURL: 'http://git.example.com/orion/demo.git'\n  directory:\n    exclude: 'secrets/*'\n"
    const { files, provider } = fakeRepo({ [ROOT_APP]: edited })
    await scaffold(provider)
    expect(files.get(ROOT_APP)).toBe(edited)
    expect(files.has('argocd/appproject.yaml')).toBe(false)
    expect(files.has('README.md')).toBe(true)
  })
  it('keeps an existing AppProject file in a repo with no root Application', async () => {
    const { files, provider } = fakeRepo({ 'argocd/appproject.yaml': 'edited' })
    await scaffold(provider)
    expect(files.get('argocd/appproject.yaml')).toBe('edited')
    expect(files.has(ROOT_APP)).toBe(true)
  })
  it('leaves argocd/ alone when it cannot tell whether the file is there', async () => {
    const { files, provider } = fakeRepo()
    await scaffold({ ...provider, readFile: async () => { throw new Error('Gitea GET raw x → 500: boom') } })
    expect([...files.keys()]).toEqual(['README.md'])
  })
  it('is committed by the cluster bootstrap', async () => {
    const { files, provider } = fakeRepo()
    git.provider = provider
    const { ensureGitRepo } = await import('./bootstrap/git-repo')
    expect(await ensureGitRepo({ id: 'env-1', name: 'Demo', gitOwner: null, gitRepo: null }, () => {}, 'cluster')).toMatchObject({ healthy: true })
    expect(files.get(ROOT_APP)).toContain(source('deployments/factory/*/app/*'))
  })
})
