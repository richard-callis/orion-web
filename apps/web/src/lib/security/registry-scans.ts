/**
 * Reads vulnerability reports from the container registry (Harbor's API), which already
 * scans every image it holds, instead of scanning each running image again.
 *
 * Configured by one Vault secret (REGISTRY_SCANS_VAULT_PATH, default orion/registry-scans):
 *   url       https://registry.example.com
 *   username, password   a read-only account that may also pull from the proxy-cache projects
 *             (otherwise their multi-platform images show as not in the registry)
 *   projects  JSON {"docker.io": "<proxy-cache project>", ...}: where images of other
 *             registries are cached (the registry's own images need no entry)
 * No secret there = off.
 *
 * A proxy-cache project stores a multi-platform index trimmed to the platforms it holds, under
 * another digest than the one a node reports, so the platform's own digest (which it keeps) is
 * read from the index. Only ever ask /v2 for an index: asking the cache for a manifest it
 * lacks makes it download the whole image.
 */
import { readVaultSecret } from '@/lib/vault'

const TIMEOUT_MS = 30_000
const REPORT_TYPES = 'application/vnd.security.vulnerability.report; version=1.1, ' +
  'application/vnd.scanner.adapter.vuln.report.harbor+json; version=1.0'
const DIGEST = /^sha256:[0-9a-f]{64}$/
const INDEX_TYPES = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json'
const IMAGE_TYPES = new Set(['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'])
const REMEMBERED = 1000

/** Index digest -> its linux/amd64 digest. A digest's content never changes; a tag's does. */
const platforms = new Map<string, string>()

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
  references?: unknown
  manifest_media_type?: string
}

/** The digest of the linux/amd64 entry of a list of platforms, if there is a usable one. */
function amd64Digest(entries: unknown, key: 'child_digest' | 'digest'): string | null {
  const hit = (Array.isArray(entries) ? entries : []).find(e => e?.platform?.os === 'linux' && e.platform.architecture === 'amd64')
  const digest: unknown = hit?.[key]
  return typeof digest === 'string' && DIGEST.test(digest) ? digest : null
}

/** One per cluster in a scan: it remembers which projects answered 429. */
export class RegistryClient {
  private limited = new Set<string>()

  constructor(private cfg: RegistryScansConfig, private fetchFn: typeof fetch = fetch) {}

  private request(path: string, headers: Record<string, string>) {
    return this.fetchFn(`${this.cfg.url}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  }

  private login() {
    return `Basic ${Buffer.from(`${this.cfg.username}:${this.cfg.password}`).toString('base64')}`
  }

  /** The JSON at an API path, or null for a 404. */
  private async get<T>(path: string): Promise<T | null> {
    const res = await this.request(`/api/v2.0${path}`, {
      Authorization: this.login(), Accept: 'application/json', 'X-Accept-Vulnerabilities': REPORT_TYPES,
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

  private checkLimit(project: string) {
    if (this.limited.has(project)) throw new Error('registry: pull limit reached (HTTP 429)')
  }

  /** The JSON of a token or manifest request; null when this image may not be read or is gone. */
  private async pull(project: string, path: string, headers: Record<string, string>): Promise<Record<string, unknown> | null> {
    this.checkLimit(project)
    const res = await this.request(path, headers)
    if (res.status === 429) {
      this.limited.add(project)
      this.checkLimit(project)
    }
    if ([401, 403, 404].includes(res.status)) return null
    if (!res.ok) throw new Error(`registry: HTTP ${res.status} looking up the platform`)
    // A parse error would quote the body, which may hold the token.
    return (await res.json().catch(() => { throw new Error('registry: unreadable reply looking up the platform') })) ?? {}
  }

  /** The linux/amd64 digest of a multi-platform image, read from its index in a proxy cache. */
  private async platformDigest({ project, repo }: { project: string; repo: string }, ref: ImageRef): Promise<string | null> {
    const known = ref.digest ? platforms.get(ref.digest) : undefined
    if (known) return known
    const scope = new URLSearchParams({ service: 'harbor-registry', scope: `repository:${project}/${repo}:pull` })
    const auth = await this.pull(project, `/service/token?${scope}`, { Authorization: this.login() })
    if (!auth) return null
    const { token } = auth
    // Checked because fetch quotes a header value it refuses.
    if (typeof token !== 'string' || !/^[\w.~+/=-]+$/.test(token)) throw new Error('registry: unusable token')
    const name = [project, ...repo.split('/')].map(encodeURIComponent).join('/')
    const index = await this.pull(project, `/v2/${name}/manifests/${ref.digest ?? ref.tag ?? 'latest'}`,
      { Authorization: `Bearer ${token}`, Accept: INDEX_TYPES })
    const digest = amd64Digest(index?.manifests, 'digest')
    if (digest && ref.digest) {
      if (platforms.size >= REMEMBERED) platforms.delete(platforms.keys().next().value!)
      platforms.set(ref.digest, digest)
    }
    return digest
  }

  async report(ref: ImageRef): Promise<ImageReport> {
    const at = this.locate(ref)
    if (!at) return { ok: false, reason: 'not_in_registry' }
    // The API wants a repository name's slashes encoded twice.
    const base = `/projects/${encodeURIComponent(at.project)}/repositories/${encodeURIComponent(encodeURIComponent(at.repo))}/artifacts/`
    const artifact = (r: string) => this.get<Artifact>(`${base}${encodeURIComponent(r)}?with_scan_overview=true`)
    let a = await artifact(ref.digest ?? ref.tag ?? 'latest')
    const scanned = (x: Artifact) => Object.values(x.scan_overview ?? {}).some(o => o?.scan_status === 'Success')
    if (!a || !scanned(a)) {
      const found = !!a
      // A multi-platform index may carry no report itself: use the platform that runs.
      let child = amd64Digest(a?.references, 'child_digest')
      // A single image has no index, and is itself the manifest /v2 must not be asked for.
      if (!child && Object.values(this.cfg.projects).includes(at.project) && !IMAGE_TYPES.has(a?.manifest_media_type ?? '')) {
        child = await this.platformDigest(at, ref)
      }
      a = child ? await artifact(child) : null
      // The registry holds the index itself, so it is "not scanned", even when its platform can't be read.
      if (!a) return { ok: false, reason: found ? 'not_scanned' : 'not_in_registry' }
      if (!scanned(a)) return { ok: false, reason: 'not_scanned' }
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
