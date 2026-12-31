/**
 * Reads vulnerability reports from the container registry (Harbor's API), which already
 * scans every image it holds, instead of scanning each running image again.
 *
 * Configured by one Vault secret (REGISTRY_SCANS_VAULT_PATH, default orion/registry-scans):
 *   url       https://registry.example.com
 *   username, password   a read-only account
 *   projects  JSON {"docker.io": "<proxy-cache project>", ...}: where images of other
 *             registries are cached (the registry's own images need no entry)
 * No secret there = off.
 */
import { readVaultSecret } from '@/lib/vault'

const TIMEOUT_MS = 30_000
const REPORT_TYPES = 'application/vnd.security.vulnerability.report; version=1.1, ' +
  'application/vnd.scanner.adapter.vuln.report.harbor+json; version=1.0'
const DIGEST = /^sha256:[0-9a-f]{64}$/

export interface RegistryScansConfig { url: string; username: string; password: string; projects: Record<string, string> }

export async function registryScansConfig(): Promise<RegistryScansConfig | null> {
  const path = process.env.REGISTRY_SCANS_VAULT_PATH || 'orion/registry-scans'
  const s = await readVaultSecret(path, { allowEnvToken: process.env.VAULT_ALLOW_ENV_TOKEN === '1' })
  if (!s?.url || !s.username || !s.password) return null
  const url = new URL(s.url)
  if (url.protocol !== 'https:') throw new Error('registry scans: url must be https')
  let projects: unknown
  try { projects = JSON.parse(s.projects || '{}') } catch { throw new Error('registry scans: projects is not JSON') }
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw new Error('registry scans: projects must be an object')
  return { url: url.origin, username: s.username, password: s.password, projects: projects as Record<string, string> }
}

export interface ImageRef { registry: string; repo: string; tag: string | null; digest: string | null }

/** Splits an image reference as a container runtime does ("redis" is docker.io/library/redis). */
export function parseImageRef(image: string): ImageRef | null {
  const [name, digest] = image.trim().split('@')
  const m = /^(?:([^/]*[.:][^/]*|localhost)\/)?([a-z0-9][a-z0-9._/-]*)(?::([A-Za-z0-9_][A-Za-z0-9_.-]{0,127}))?$/.exec(name)
  if (!m || m[2] === 'sha256' || m[2].split('/').includes('..') || (digest !== undefined && !DIGEST.test(digest))) return null
  const registry = !m[1] || m[1] === 'index.docker.io' ? 'docker.io' : m[1]
  const repo = registry === 'docker.io' && !m[2].includes('/') ? `library/${m[2]}` : m[2]
  return { registry, repo, tag: m[3] ?? (digest ? null : 'latest'), digest: digest ?? null }
}

/** The images of the containers in a pod list, each with the digest that actually runs when known. */
export function runningImages(podList: unknown): ImageRef[] {
  const items = (podList as { items?: unknown })?.items
  if (!Array.isArray(items)) throw new Error('the pod list has an unexpected shape')
  const out = new Map<string, ImageRef>()
  for (const pod of items) {
    if (['Succeeded', 'Failed'].includes(pod?.status?.phase)) continue
    for (const [specs, statuses] of [
      [pod?.spec?.containers, pod?.status?.containerStatuses], [pod?.spec?.initContainers, pod?.status?.initContainerStatuses],
    ]) {
      for (const c of Array.isArray(specs) ? specs : []) {
        const ref = typeof c?.image === 'string' ? parseImageRef(c.image) : null
        if (!ref) continue
        const id = (Array.isArray(statuses) ? statuses : []).find((s: { name?: string }) => s?.name === c.name)?.imageID
        const ran = typeof id === 'string' ? id.split('@')[1] : undefined
        if (!ref.digest && ran && DIGEST.test(ran)) ref.digest = ran
        out.set(`${ref.registry}/${ref.repo}@${ref.digest ?? ref.tag}`, ref)
      }
    }
  }
  return [...out.values()]
}

export interface RegistryVulnerability {
  id: string
  package: string
  version: string
  fixVersion: string | null
  severity: string
  title: string | null
  cvssScore: number | null
  cvssVector: string | null
}

export type ImageReport =
  | { ok: true; vulnerabilities: RegistryVulnerability[] }
  | { ok: false; reason: 'not_in_registry' | 'not_scanned' }

interface Artifact {
  digest?: string
  scan_overview?: Record<string, { scan_status?: string }>
  references?: Array<{ child_digest?: string; platform?: { os?: string; architecture?: string } }> | null
}

export class RegistryClient {
  constructor(private cfg: RegistryScansConfig, private fetchFn: typeof fetch = fetch) {}

  /** The JSON at an API path, or null for a 404. */
  private async get<T>(path: string): Promise<T | null> {
    const res = await this.fetchFn(`${this.cfg.url}/api/v2.0${path}`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.cfg.username}:${this.cfg.password}`).toString('base64')}`,
        Accept: 'application/json', 'X-Accept-Vulnerabilities': REPORT_TYPES,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`registry API: HTTP ${res.status}`)
    return await res.json() as T
  }

  /** Where the registry keeps an image: its project and the repository in it. */
  private locate(ref: ImageRef): { project: string; repo: string } | null {
    if (ref.registry === new URL(this.cfg.url).host) {
      const [project, ...rest] = ref.repo.split('/')
      return rest.length ? { project, repo: rest.join('/') } : null
    }
    const project = Object.hasOwn(this.cfg.projects, ref.registry) ? this.cfg.projects[ref.registry] : undefined
    return project ? { project, repo: ref.repo } : null
  }

  async report(ref: ImageRef): Promise<ImageReport> {
    const at = this.locate(ref)
    if (!at) return { ok: false, reason: 'not_in_registry' }
    // The API wants a repository name's slashes encoded twice.
    const base = `/projects/${encodeURIComponent(at.project)}/repositories/${encodeURIComponent(encodeURIComponent(at.repo))}/artifacts/`
    const artifact = (r: string) => this.get<Artifact>(`${base}${encodeURIComponent(r)}?with_scan_overview=true`)
    let a = await artifact(ref.digest ?? ref.tag ?? 'latest')
    if (!a) return { ok: false, reason: 'not_in_registry' }
    const scanned = (x: Artifact) => Object.values(x.scan_overview ?? {}).some(o => o?.scan_status === 'Success')
    if (!scanned(a)) {
      // A multi-platform index may carry no report itself: use the platform that runs.
      const child = a.references?.find(r => r.platform?.os === 'linux' && r.platform.architecture === 'amd64')?.child_digest
      a = child && DIGEST.test(child) ? await artifact(child) : null
      if (!a || !scanned(a)) return { ok: false, reason: 'not_scanned' }
    }
    if (!a.digest || !DIGEST.test(a.digest)) throw new Error('registry API: an artifact without a digest')
    const reports = await this.get<Record<string, { vulnerabilities?: unknown }>>(`${base}${a.digest}/additions/vulnerabilities`)
    const list = Object.values(reports ?? {})
    if (!list.length) return { ok: false, reason: 'not_scanned' }
    return { ok: true, vulnerabilities: list.flatMap(r => (Array.isArray(r?.vulnerabilities) ? r.vulnerabilities : []).flatMap(toVulnerability)) }
  }
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)

function toVulnerability(v: any): RegistryVulnerability[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const id = str(v?.id, 100), pkg = str(v?.package, 300)
  if (!id || !pkg) return []
  const score = v.preferred_cvss?.score_v3
  return [{
    id, package: pkg, version: str(v.version, 200) ?? '', fixVersion: str(v.fix_version, 200),
    severity: str(v.severity, 20) ?? 'Unknown', title: str(v.description, 300),
    cvssScore: typeof score === 'number' && score > 0 && score <= 10 ? score : null,
    cvssVector: str(v.preferred_cvss?.vector_v3, 200),
  }]
}
