import { describe, it, expect, vi, afterEach } from 'vitest'
import { factoryExclude, factoryNamespace, isFactoryBasePath, mergeExclude } from './factory-layout'

const h = vi.hoisted(() => ({ basePath: 'deployments/factory' }))
vi.mock('./settings-registry', () => ({ getSetting: async () => h.basePath }))
vi.mock('./bootstrap/config', () => ({ ARGOCD_SERVER: 'http://argocd.example.com', ARGOCD_PASSWORD: 'test' }))

/**
 * Argo CD's match for the syntax used here: gobwas/glob with no separators (util/glob/glob.go), so `*`
 * crosses `/`; `{a,b}` is either. The same cases were run against gobwas/glob v1.0.0 itself.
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
    'deployments/./factory', 'deployments/*', 'deployments/a?', 'deployments/[a]', 'deployments/{a,b}', "deployments/a'b", 'deployments/a b', 'deploymentsx/factory'])('rejects base path %j', v => {
    expect(isFactoryBasePath(v)).toBe(false)
  })
  it('merges with an existing exclude, once', () => {
    const p = 'factory/*/app/*'
    expect(mergeExclude(undefined, p)).toBe(p)
    expect(mergeExclude('', p)).toBe(p)
    expect(mergeExclude('x.yaml', p)).toBe(`{x.yaml,${p}}`)
    expect(mergeExclude('{a.yaml,b/*}', p)).toBe(`{a.yaml,b/*,${p}}`)
    expect(mergeExclude('{a,b}/{c,d}', p)).toBe(`{{a,b}/{c,d},${p}}`)
    for (const e of [p, `{x.yaml,${p}}`, `{{a,b}/{c,d},${p}}`]) expect(mergeExclude(e, p)).toBe(e)
  })
})

describe('factory namespace', () => {
  it('is factory-<app> for a name Kubernetes accepts', () => {
    expect(factoryNamespace('demo-app2')).toBe('factory-demo-app2')
    expect(factoryNamespace('a'.repeat(55))).toHaveLength(63)
    for (const bad of ['', 'Demo', 'a_b', 'a.b', '-a', 'a-', 'a/b', 'a'.repeat(56)]) expect(() => factoryNamespace(bad)).toThrow('Invalid factory app name')
  })
})

describe('bootstrap root Application', () => {
  /** Runs the bootstrap step against a fake Argo CD and returns the Application it wrote, if any. */
  async function configure(current: { status: number; exclude?: string }) {
    let written: any
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const isApp = url.includes('/api/v1/applications/')
      if (init?.method === 'PUT') { if (isApp) written = JSON.parse(String(init.body)); return new Response('{}') }
      return new Response(JSON.stringify({ spec: { source: { directory: { exclude: current.exclude } } } }), { status: current.status })
    }))
    const { argocdConfigureApp } = await import('./bootstrap/argocd')
    await argocdConfigureApp('token', 'Demo', 'http://git.example.com/orion/demo.git', 'https://10.0.0.1:6443')
    return written?.spec.source
  }

  it('excludes the app folders, from the base path setting', async () => {
    expect(await configure({ status: 404 })).toMatchObject({ path: 'deployments', directory: { recurse: true, exclude: 'factory/*/app/*' } })
    h.basePath = 'deployments/apps/factory'
    expect((await configure({ status: 404 })).directory.exclude).toBe('apps/factory/*/app/*')
  })
  it('keeps an existing exclude and writes the same thing on a re-run', async () => {
    const first = (await configure({ status: 200, exclude: 'old/*' })).directory.exclude
    expect(first).toBe('{old/*,factory/*/app/*}')
    expect((await configure({ status: 200, exclude: first })).directory.exclude).toBe(first)
  })
  it('leaves the Application alone when its current exclude cannot be read', async () => {
    expect(await configure({ status: 500 })).toBeUndefined()
  })
})

describe('environment repo scaffold', () => {
  it('excludes the app folders relative to the repo root', async () => {
    const { bootstrapEnvironmentRepoWithProvider } = await import('./gitops')
    const commitFiles = vi.fn(async (_: { files: { path: string; content: string }[] }) => {})
    const provider = { ensureRepo: async () => ({ fullName: 'orion/demo' }), commitFiles }
    await bootstrapEnvironmentRepoWithProvider(provider as never, { owner: 'orion', repoName: 'demo', envType: 'cluster' })
    const root = commitFiles.mock.calls[0][0].files.find(f => f.path === 'argocd/root-application.yaml')!
    expect(root.content).toContain("path: .\n    directory:\n      recurse: true\n      exclude: 'deployments/factory/*/app/*'\n")
  })
})
