import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const s = { rows: [] as any[], events: [] as any[], report: vi.fn(), n: 0 } // eslint-disable-line @typescript-eslint/no-explicit-any
  const match = (r: any, w: any) => (!w.environmentId || r.environmentId === w.environmentId) && (!w.status || r.status === w.status) // eslint-disable-line @typescript-eslint/no-explicit-any
    && (!w.id?.in || w.id.in.includes(r.id)) && (typeof w.target !== 'string' || r.target === w.target)
    && (!w.target?.notIn || (r.target.startsWith(w.target.startsWith) && !w.target.notIn.includes(r.target)))
  return { s, prisma: {
    vulnerabilityFinding: {
      findMany: async ({ where }: any) => s.rows.filter(r => match(r, where)), // eslint-disable-line @typescript-eslint/no-explicit-any
      createMany: async ({ data }: any) => { data.forEach((d: any) => s.rows.push({ id: `f${++s.n}`, acceptedRiskExpiresAt: null, ...d })); return { count: data.length } }, // eslint-disable-line @typescript-eslint/no-explicit-any
      update: async ({ where, data }: any) => Object.assign(s.rows.find(r => r.id === where.id), data), // eslint-disable-line @typescript-eslint/no-explicit-any
      updateMany: async ({ where, data }: any) => { const m = s.rows.filter(r => match(r, where)); m.forEach(r => Object.assign(r, data)); return { count: m.length } }, // eslint-disable-line @typescript-eslint/no-explicit-any
    },
    securityEvent: { create: async ({ data }: any) => { s.events.push(data) } }, // eslint-disable-line @typescript-eslint/no-explicit-any
  } }
})
vi.mock('@/lib/db', () => ({ prisma: h.prisma }))
vi.mock('@/lib/vault', () => ({ readVaultSecret: vi.fn() }))
vi.mock('@/lib/security/cve-enrichment', async orig => ({ ...(await orig<object>()), enrichEpss: async () => new Map() }))
vi.mock('@/lib/security/registry-scans', async orig => ({
  ...(await orig<object>()), RegistryClient: class { report = h.s.report },
}))

import { scanFromRegistry } from './registry-findings'
import { summarizeScan } from './security-scan-vulns'
import type { GatewayClient } from '@/lib/agent-runner/gateway-client'

const vuln = (id: string, fix: string | null = '2', severity = 'High') => ({
  id, package: 'p', version: '1', fixVersion: fix, severity, title: null, cvssScore: null, cvssVector: 'CVSS:3.1/AV:N/AC:L' })
const ok = (...v: unknown[]) => ({ ok: true, vulnerabilities: v })
let images: string[]
const client = { executeTool: async () => JSON.stringify({ items: images.map(image => ({ spec: { containers: [{ name: 'c', image }] } })) }) } as unknown as GatewayClient
const kev = { cves: new Set<string>(), dueDates: new Map<string, string>() }
const scan = () => scanFromRegistry(client, { url: 'https://registry.example.com', username: '', password: '', projects: {} }, { id: 'env', isInternetFacing: false }, kev)
const state = () => Object.fromEntries(h.s.rows.map(r => [r.cveId, r.status]))

beforeEach(() => { h.s.rows = []; h.s.events = []; h.s.report.mockReset(); kev.cves.clear(); images = ['ghcr.io/o/app:1'] })

describe('scanFromRegistry', () => {
  it('lists findings per image repository and closes them when an update removes them', async () => {
    h.s.report.mockResolvedValue(ok(vuln('CVE-1'), vuln('CVE-2', null)))
    await scan()
    expect(h.s.rows.map(r => [r.target, r.cveId, r.fixAvailable, r.severity])).toEqual([
      ['image:ghcr.io/o/app', 'CVE-1', true, 75], ['image:ghcr.io/o/app', 'CVE-2', false, 75]])
    expect(h.s.rows[0].attackVector).toBe('NETWORK')
    images = ['ghcr.io/o/app:2']
    h.s.report.mockResolvedValue(ok(vuln('CVE-2', null)))
    const r = await scan()
    expect(state()).toEqual({ 'CVE-1': 'fixed', 'CVE-2': 'open' })
    expect(summarizeScan(r)).toMatchObject({ status: 'completed', findingsFixed: 1, errorMessage: null })
    h.s.report.mockResolvedValue(ok())
    await scan()
    expect(state()).toEqual({ 'CVE-1': 'fixed', 'CVE-2': 'fixed' })
    h.s.report.mockResolvedValue(ok(vuln('CVE-1')))
    await scan()
    expect(state()['CVE-1']).toBe('open')
  })

  it('closes nothing for an image it has no report for, and says so', async () => {
    h.s.report.mockResolvedValue(ok(vuln('CVE-1')))
    await scan()
    h.s.report.mockResolvedValue({ ok: false, reason: 'not_scanned' })
    let r = summarizeScan(await scan())
    expect(state()).toEqual({ 'CVE-1': 'open' })
    expect(r).toMatchObject({ status: 'failed', errorMessage: 'image:ghcr.io/o/app: not scanned by the registry' })
    images = ['ghcr.io/o/app:1', 'ghcr.io/o/app:2']
    h.s.report.mockResolvedValueOnce(ok()).mockRejectedValueOnce(new Error('HTTP 500'))
    r = summarizeScan(await scan())
    expect(r.errorMessage).toBe('image:ghcr.io/o/app: HTTP 500')
    expect(state()).toEqual({ 'CVE-1': 'open' })
  })

  it('closes findings of images that no longer run, but not when the pod list is empty', async () => {
    h.s.report.mockResolvedValue(ok(vuln('CVE-1')))
    await scan()
    images = []
    await expect(scan()).rejects.toThrow('no running images')
    expect(state()).toEqual({ 'CVE-1': 'open' })
    images = ['ghcr.io/o/other:1']
    h.s.report.mockResolvedValue(ok())
    await scan()
    expect(state()).toEqual({ 'CVE-1': 'fixed' })
  })

  it('keeps an accepted risk until it expires, and a false positive', async () => {
    h.s.report.mockResolvedValue(ok(vuln('CVE-1'), vuln('CVE-2'), vuln('CVE-3')))
    await scan()
    Object.assign(h.s.rows[0], { status: 'accepted' })
    Object.assign(h.s.rows[1], { status: 'accepted', acceptedRiskExpiresAt: new Date(0) })
    Object.assign(h.s.rows[2], { status: 'false_positive' })
    await scan()
    expect(state()).toEqual({ 'CVE-1': 'accepted', 'CVE-2': 'open', 'CVE-3': 'false_positive' })
  })

  it('raises an event only for an exploited CVE, once', async () => {
    kev.cves.add('CVE-1')
    h.s.report.mockResolvedValue(ok(vuln('CVE-1'), vuln('CVE-2')))
    await scan()
    await scan()
    expect(h.s.events.map(e => e.title)).toEqual(['Exploited CVE in use: CVE-1 in p on image:ghcr.io/o/app'])
  })
})

describe('summarizeScan', () => {
  const r = (errors: string[]) => ({ environmentId: 'e', target: 't', findingsCreated: 1, findingsEscalated: 0, findingsFixed: 0, errors })
  it('never calls a scan that looked at nothing completed', () => {
    expect(summarizeScan([])).toMatchObject({ status: 'failed', errorMessage: 'nothing was scanned' })
    expect(summarizeScan([r(['x']), r(['x'])])).toMatchObject({ status: 'failed', errorMessage: 'x' })
    expect(summarizeScan([r([]), r(['x'])])).toMatchObject({ status: 'completed_with_errors', findingsCreated: 2 })
  })
})
