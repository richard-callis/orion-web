import { FACTORY_BASE_PATH_KEY, ROOT_SOURCE_PATH, factoryExclude, mergeExclude } from '../factory-layout'
import { getSetting } from '../settings-registry'
import { ARGOCD_SERVER, ARGOCD_PASSWORD } from './config'

export async function argocdLogin(): Promise<string> {
  if (!ARGOCD_SERVER || !ARGOCD_PASSWORD) return ''
  const res = await fetch(`${ARGOCD_SERVER}/api/v1/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ARGOCD_PASSWORD }),
  })
  if (!res.ok) {
    console.warn(`[bootstrap] ArgoCD login failed: ${res.status} ${res.statusText}`)
    return ''
  }
  const data = await res.json()
  return data.token ?? ''
}

async function argocdPut(token: string, path: string, body: unknown, method: 'PUT' | 'POST' = 'PUT'): Promise<boolean> {
  const res = await fetch(`${ARGOCD_SERVER}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    console.warn(`[bootstrap] ArgoCD ${method} ${path} failed: ${res.status} ${body.slice(0, 200)}`)
  }
  return res.ok
}

/** Whether an Application exists, in any project, and its exclude ('' for none); null when that can't be read. */
async function argocdCurrentExclude(token: string, name: string): Promise<{ exists: boolean; exclude: string } | null> {
  // The list, because a GET by name answers 403 for a missing Application, or with `project` 404 for one in another project.
  const res = await fetch(`${ARGOCD_SERVER}/api/v1/applications?name=${encodeURIComponent(name)}&appNamespace=argocd`, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    console.warn(`[bootstrap] ArgoCD list application ${name} failed: ${res.status}; leaving it unchanged`)
    return null
  }
  const list: { items?: { metadata: { name: string }; spec?: { source?: { directory?: { exclude?: string } } } }[] | null } = await res.json()
  const app = list.items?.find(a => a.metadata.name === name)
  return { exists: !!app, exclude: app?.spec?.source?.directory?.exclude ?? '' }
}

/** Extract API server URL from kubeconfig YAML string. */
export function extractKubeconfigServer(kubeconfig: string): string | null {
  const match = kubeconfig.match(/clusters:\s*\n\s*-+[^-]*?server:\s*(https?:\/\/[^\s]+)/s)
  return match?.[1]?.trim() ?? null
}

/** Register the environment's cluster (via its stored kubeconfig) with the ArgoCD hub. */
export async function argocdRegisterCluster(token: string, envName: string, kubeconfig: string): Promise<void> {
  if (!token) return

  const clusterServer = extractKubeconfigServer(kubeconfig)
  if (!clusterServer) {
    console.warn('[bootstrap] Could not parse API server URL from kubeconfig — skipping cluster registration')
    return
  }

  const slug = envName.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const clusterName = `${slug}-cluster`

  // Create cluster via ArgoCD API (cluster resource stored as a secret)
  await argocdPut(token, '/api/v1/clusters', {
    secretType: 'kubernetes',
    metadata: {
      name: clusterName,
      namespace: 'argocd',
      labels: { 'argocd.argoproj.io/secret-type': 'cluster' },
    },
    stringData: {
      name: clusterName,
      server: clusterServer,
      config: kubeconfig,
    },
  })
  console.log(`[bootstrap] Registered cluster "${clusterName}" (API: ${clusterServer})`)
}

/** Create the root Application and AppProject in ArgoCD. Returns whether the Application was written. */
export async function argocdConfigureApp(token: string, envName: string, repoUrl: string, clusterServer: string): Promise<boolean> {
  if (!token) return false
  const slug = envName.toLowerCase().replace(/[^a-z0-9-]/g, '-')

  // AppProject. No upsert: an existing one with another spec is left as it is.
  await argocdPut(token, '/api/v1/projects', {
    project: {
      metadata: {
        name: slug,
        namespace: 'argocd',
      },
      spec: {
        description: `ORION-managed cluster: ${envName}`,
        sourceRepos: [repoUrl],
        destinations: [{ namespace: '*', server: clusterServer }],
        clusterResourceWhitelist: [{ group: '*', kind: '*' }],
      },
    },
  }, 'POST')

  // Application. The PUT replaces the spec, so carry over any exclude it already has. PUT only updates; POST creates.
  const current = await argocdCurrentExclude(token, slug)
  if (current === null) return false
  const basePath = await getSetting<string>(FACTORY_BASE_PATH_KEY, { cached: false })
  const exclude = mergeExclude(current.exclude, factoryExclude(basePath, ROOT_SOURCE_PATH))
  const path = current.exists ? `/api/v1/applications/${slug}` : '/api/v1/applications'
  const written = await argocdPut(token, path, {
    metadata: {
      name: slug,
      namespace: 'argocd',
      annotations: {
        'argocd.argoproj.io/sync-wave': '0',
      },
    },
    spec: {
      project: slug,
      source: {
        repoURL: repoUrl,
        targetRevision: 'main',
        path: ROOT_SOURCE_PATH,
        directory: { recurse: true, exclude },
      },
      destination: {
        server: clusterServer,
        namespace: 'default',
      },
      syncPolicy: {
        automated: { prune: true, selfHeal: true },
        syncOptions: ['CreateNamespace=true'],
      },
    },
  }, current.exists ? 'PUT' : 'POST')
  if (written) console.log(`[bootstrap] Configured ArgoCD app "${slug}" → ${repoUrl}/${ROOT_SOURCE_PATH}`)
  return written
}
