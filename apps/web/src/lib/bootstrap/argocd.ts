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

async function argocdPut(token: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(`${ARGOCD_SERVER}${path}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    console.warn(`[bootstrap] ArgoCD PUT ${path} failed: ${res.status} ${body.slice(0, 200)}`)
  }
}

/** The exclude an Application has now ('' for none, or no such Application); null when that can't be read. */
async function argocdCurrentExclude(token: string, name: string): Promise<string | null> {
  const res = await fetch(`${ARGOCD_SERVER}/api/v1/applications/${name}`, { headers: { Authorization: `Bearer ${token}` } })
  if (res.status === 404) return ''
  if (!res.ok) {
    console.warn(`[bootstrap] ArgoCD GET application ${name} failed: ${res.status}; leaving it unchanged`)
    return null
  }
  const app = await res.json()
  return app.spec?.source?.directory?.exclude ?? ''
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

/** Create the root Application and AppProject in ArgoCD. */
export async function argocdConfigureApp(token: string, envName: string, repoUrl: string, clusterServer: string): Promise<void> {
  if (!token) return
  const slug = envName.toLowerCase().replace(/[^a-z0-9-]/g, '-')

  // AppProject
  await argocdPut(token, `/api/v1/appprojects/${slug}`, {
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
  })

  // Application. The PUT replaces the spec, so carry over any exclude it already has.
  const current = await argocdCurrentExclude(token, slug)
  if (current === null) return
  const basePath = await getSetting<string>(FACTORY_BASE_PATH_KEY, { cached: false })
  const exclude = mergeExclude(current, factoryExclude(basePath, ROOT_SOURCE_PATH))
  await argocdPut(token, `/api/v1/applications/${slug}`, {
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
  })
  console.log(`[bootstrap] Configured ArgoCD app "${slug}" → ${repoUrl}/${ROOT_SOURCE_PATH}`)
}
