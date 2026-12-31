/**
 * The CVE list of a cluster's running images, from the registry's own scans
 * (lib/security/registry-scans.ts).
 *
 * Findings are kept per image repository (target "image:<registry>/<repo>"), not per tag, so
 * the same finding follows an app through its updates and closes when the version that
 * replaced it no longer has the CVE, or when the image no longer runs. An image without a
 * report is an error of the scan, never a clean image, and closes nothing.
 *
 * Only a CVE known to be exploited (CISA KEV) raises a security event: the first import
 * alone finds thousands.
 */
import { prisma } from '@/lib/db'
import { GatewayClient } from '@/lib/agent-runner/gateway-client'
import { computeVulnSeverity, enrichEpss, type EpssEntry, type KevCatalog } from '@/lib/security/cve-enrichment'
import {
  RegistryClient, runningImages, type ImageRef, type RegistryScansConfig, type RegistryVulnerability,
} from '@/lib/security/registry-scans'
import type { ScanResult } from './security-scan-vulns'

const PARALLEL = 4
const CHUNK = 500
const LABEL_SCORE: Record<string, number> = { Critical: 9.5, High: 7.5, Medium: 5, Low: 2, Negligible: 1 }
const VECTORS: Record<string, string> = { N: 'NETWORK', A: 'ADJACENT', L: 'LOCAL', P: 'PHYSICAL' }

export const imageTarget = (r: ImageRef) => `image:${r.registry}/${r.repo}`

interface Env { id: string; isInternetFacing: boolean; scanId?: string }

export async function scanFromRegistry(client: GatewayClient, cfg: RegistryScansConfig, env: Env, kev: KevCatalog): Promise<ScanResult[]> {
  const images = runningImages(JSON.parse(await client.executeTool('kubectl_get', { resource: 'pods', output: 'json' })))
  if (!images.length) throw new Error('the cluster lists no running images')
  const registry = new RegistryClient(cfg)
  const byTarget = new Map<string, { vulns: Map<string, RegistryVulnerability>; errors: string[] }>()
  for (const i of images) if (!byTarget.has(imageTarget(i))) byTarget.set(imageTarget(i), { vulns: new Map(), errors: [] })

  const queue = [...images]
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let i = queue.shift(); i; i = queue.shift()) {
      const t = byTarget.get(imageTarget(i))!
      try {
        const r = await registry.report(i)
        if (r.ok) for (const v of r.vulnerabilities) t.vulns.set(`${v.id}|${v.package}`, v)
        else t.errors.push(`${imageTarget(i)}: ${r.reason === 'not_scanned' ? 'not scanned by the registry' : 'not in the registry'}`)
      } catch (e) {
        t.errors.push(`${imageTarget(i)}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }))

  const epss = await enrichEpss([...new Set([...byTarget.values()].flatMap(t => [...t.vulns.values()].map(v => v.id)))].filter(id => id.startsWith('CVE-')))
  const results: ScanResult[] = []
  for (const [target, t] of byTarget) {
    const result: ScanResult = { environmentId: env.id, target, findingsCreated: 0, findingsEscalated: 0, findingsFixed: 0, errors: t.errors }
    try {
      await store(env, target, [...t.vulns.values()], t.errors.length === 0, kev, epss, result)
    } catch (e) {
      result.errors.push(`${target}: ${e instanceof Error ? e.message : String(e)}`)
    }
    results.push(result)
  }
  const gone = await prisma.vulnerabilityFinding.updateMany({
    where: { environmentId: env.id, status: 'open', target: { startsWith: 'image:', notIn: [...byTarget.keys()] } },
    data: { status: 'fixed', fixedAt: new Date() },
  })
  if (gone.count) results.push({ environmentId: env.id, target: 'images no longer running', findingsCreated: 0, findingsEscalated: 0, findingsFixed: gone.count, errors: [] })
  return results
}

async function store(env: Env, target: string, vulns: RegistryVulnerability[], complete: boolean, kev: KevCatalog,
  epss: Map<string, EpssEntry>, result: ScanResult) {
  const now = new Date()
  const existing = new Map((await prisma.vulnerabilityFinding.findMany({
    where: { environmentId: env.id, target },
    select: { id: true, cveId: true, packageName: true, packageVersion: true, fixedVersion: true, severity: true, isKev: true, status: true, acceptedRiskExpiresAt: true },
  })).map(f => [`${f.cveId}|${f.packageName}`, f]))
  const creates = [], unchanged: string[] = []
  for (const v of vulns) {
    const key = `${v.id}|${v.package}`
    const part = (name: string) => new RegExp(`(?:^|/)${name}:([A-Z])`).exec(v.cvssVector ?? '')?.[1] ?? ''
    const attackVector = VECTORS[part('AV')] ?? null
    const e = epss.get(v.id), isKev = kev.cves.has(v.id)
    const severity = computeVulnSeverity({
      cvssScore: v.cvssScore ?? LABEL_SCORE[v.severity] ?? null, isKev, epssScore: e?.score ?? null, attackVector, isInternetFacing: env.isInternetFacing,
    })
    const due = kev.dueDates.get(v.id)
    const data = {
      packageVersion: v.version, fixedVersion: v.fixVersion, fixAvailable: !!v.fixVersion, title: v.title,
      cvssScore: v.cvssScore, cvssVector: v.cvssVector, attackVector, attackComplexity: { L: 'LOW', H: 'HIGH' }[part('AC')] ?? null,
      epssScore: e?.score ?? null, epssPercentile: e?.percentile ?? null, isKev, kevDueDate: due ? new Date(due) : null, severity,
      rawScanner: { source: 'registry', severity: v.severity }, ...(env.scanId ? { scanId: env.scanId } : {}),
    }
    const old = existing.get(key)
    if (!old) {
      creates.push({ environmentId: env.id, target, packageName: v.package, cveId: v.id, status: 'open' as const, ...data })
    } else {
      // The owner's own verdict stands until it expires.
      const settled = old.status === 'false_positive' || (old.status === 'accepted' && !(old.acceptedRiskExpiresAt && old.acceptedRiskExpiresAt <= now))
      const status = settled ? old.status : 'open' as const
      if (severity > old.severity) result.findingsEscalated++
      if (status === old.status && severity === old.severity && isKev === old.isKev && v.version === old.packageVersion && v.fixVersion === old.fixedVersion) {
        unchanged.push(old.id)
      } else {
        await prisma.vulnerabilityFinding.update({ where: { id: old.id }, data: { ...data, status, ...(status === 'open' ? { fixedAt: null } : {}) } })
      }
    }
    if (isKev && !old?.isKev) await exploited(env.id, target, v, severity, now)
  }
  for (let i = 0; i < creates.length; i += CHUNK) {
    result.findingsCreated += (await prisma.vulnerabilityFinding.createMany({ data: creates.slice(i, i + CHUNK), skipDuplicates: true })).count
  }
  for (let i = 0; i < unchanged.length; i += CHUNK) {
    await prisma.vulnerabilityFinding.updateMany({ where: { id: { in: unchanged.slice(i, i + CHUNK) } }, data: { lastSeenAt: now } })
  }
  if (!complete) return
  const seen = new Set(vulns.map(v => `${v.id}|${v.package}`))
  const fixed = [...existing].filter(([k, f]) => f.status === 'open' && !seen.has(k)).map(([, f]) => f.id)
  for (let i = 0; i < fixed.length; i += CHUNK) {
    result.findingsFixed += (await prisma.vulnerabilityFinding.updateMany({
      where: { id: { in: fixed.slice(i, i + CHUNK) } }, data: { status: 'fixed', fixedAt: now },
    })).count
  }
}

async function exploited(environmentId: string, target: string, v: RegistryVulnerability, severity: number, now: Date) {
  await prisma.securityEvent.create({
    data: {
      environmentId, type: 'vuln.new', source: 'trivy', severity,
      title: `Exploited CVE in use: ${v.id} in ${v.package} on ${target}`,
      description: `${v.id} is on CISA's list of vulnerabilities being exploited.${v.fixVersion ? ` Fixed in ${v.fixVersion}.` : ' No fix is available yet.'}`,
      rawEvent: { cveId: v.id, package: v.package, version: v.version, fixedVersion: v.fixVersion, target },
      dedupKey: `vuln.new|${environmentId}|${target}|${v.id}|${v.package}`.slice(0, 500), firstSeen: now, lastSeen: now,
    },
  })
}
