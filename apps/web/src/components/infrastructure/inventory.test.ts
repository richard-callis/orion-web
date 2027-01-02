/** Inventory tab and host page: loading, empty, error, stale/not-configured. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any, dq: '', key: '', sp: '', cached: true }))
vi.mock('swr', () => ({ default: (k: string) => { h.key = k; return h.swr }, useSWRConfig: () => ({ cache: { get: () => ({ data: h.cached }) } }) }))
vi.mock('@/hooks/useDebounced', () => ({ useDebounced: () => h.dq }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams(h.sp) }))

import { InventoryTab } from './tabs/InventoryTab'
import { HostPage } from './HostPage'
import { lastSeen } from './hostFormat'
import { ApiError } from '@/lib/api'

const inv = () => renderToStaticMarkup(createElement(InventoryTab))
const host = () => renderToStaticMarkup(createElement(HostPage, { id: 'a1' }))
const asset = (over: Record<string, unknown> = {}) => ({
  id: 'a1', name: 'nas', kind: 'nas', state: 'up', powerState: 'on', stateSince: null, primaryIp: '10.0.0.5', primaryMac: 'aa:bb:cc:00:00:01',
  vlan: 'lab', known: false, expectedPower: 'scheduled', lastSeen: new Date().toISOString(), addresses: [], workloadAddresses: [], stateChanges: [], ...over,
})

beforeEach(() => { h.dq = ''; h.sp = ''; h.cached = true; h.swr = { data: undefined, error: undefined, isLoading: false, mutate: vi.fn() } })

describe('InventoryTab', () => {
  it('shows skeleton rows while loading', () => {
    h.swr.isLoading = true
    expect(inv()).toContain('skeleton-row')
  })
  it('shows the empty state with links to the sources form and to environments', () => {
    h.swr.data = { assets: [], networks: [], sources: [] }
    const html = inv()
    expect(html).toContain('No devices yet. The list comes from your router and the cluster')
    expect(html).toContain('/security?tab=sources#dco-sources')
    expect(html).toContain('/admin/environments')
  })
  it('says the first sync is pending, naming each source, when sources are configured but no assets exist yet', () => {
    const now = new Date().toISOString()
    h.swr.data = { assets: [], networks: [], sources: [{ source: 'unifi', status: 'healthy', lastSeenAt: now },
      { source: 'k8s_inventory', status: 'healthy', lastSeenAt: now, environmentId: 'e1', environmentName: 'lab' }] }
    const html = inv()
    expect(html).toContain('Waiting for the first sync… (UniFi, K8s inventory (lab) configured)')
    expect(html).toContain('/security?tab=sources#dco-sources')
    expect(html).not.toContain('configure UniFi')
  })
  it('says the first sync has not succeeded when the only source is stale', () => {
    h.swr.data = { assets: [], networks: [], sources: [{ source: 'unifi', status: 'stale', lastSeenAt: new Date(Date.now() - 600_000).toISOString() }] }
    const html = inv()
    expect(html).toContain('has not succeeded')
    expect(html).not.toContain('Waiting for the first sync')
    expect(html).toContain('#dco-sources')
  })
  it('shows the filter message over the first-sync message when a source is configured', () => {
    h.swr.data = { assets: [], networks: [], sources: [{ source: 'unifi', status: 'healthy', lastSeenAt: new Date().toISOString() }] }
    h.dq = '00:00:5e:00:53:01'
    expect(inv()).toContain('No devices match these filters')
  })
  it('shows the error banner with retry and keeps last data', () => {
    h.swr.error = new Error('boom')
    h.swr.data = { assets: [{ id: 'a1', name: 'nas', kind: 'nas', state: 'up', primaryIp: '10.0.0.5', primaryMac: null, vlan: null, lastSeen: null, known: false }], networks: [], sources: [] }
    const html = inv()
    expect(html).toContain('Could not load devices: boom')
    expect(html).toContain('showing last data')
    expect(html).toContain('Retry')
    expect(html).toContain('/infrastructure/hosts/a1')
    expect(html).not.toContain('No devices yet')
  })
  it('shows a banner per stale source and marks unknown assets', () => {
    h.swr.data = { assets: [{ id: 'a1', name: 'nas', kind: 'nas', state: 'up', primaryIp: null, primaryMac: null, vlan: null, lastSeen: null, known: false }],
      networks: [], sources: [{ source: 'unifi', status: 'stale', lastSeenAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }, { source: 'k8s_inventory', status: 'healthy', lastSeenAt: null },
        { source: 'k8s_inventory', status: 'stale', lastSeenAt: null, environmentId: 'e1', environmentName: 'lab' }] }
    const html = inv()
    expect(html).toContain('UniFi last data 2h ago')
    expect(html).toContain('K8s inventory (lab) last data never')
    expect(html.match(/K8s inventory/g)).toHaveLength(1)
    expect(html).toContain('>New · online</span>')
  })
})

describe('Devices list', () => {
  const device = (over: Record<string, unknown> = {}) => asset({ known: true, vlan: null, environment: null, ...over })
  it('calls a device nobody has named "Unknown device", and names the environment of a node', () => {
    h.swr.data = { total: 2, networks: [], sources: [], assets: [device({ name: 'aa:bb:cc:00:00:01', kind: 'unknown', known: false, state: 'unknown' }),
      device({ id: 'a2', name: 'node-3', kind: 'k8s_node', environment: { name: 'lab' } })] }
    const html = inv()
    expect(html).toContain('>Unknown device</a>')
    expect(html).toContain('>Not named yet</span>')
    expect(html).toContain('>New · not checked</span>')
    expect(html).toContain('Server · part of lab')
    expect(html).not.toContain('Show all')
  })
  it('offers "Show all" with the real number of matches', () => {
    Object.assign(h.swr, { isLoading: true, data: { total: 47, networks: [], sources: [], assets: [device()] } })
    expect(inv()).toMatch(/<button type="button" aria-disabled="true" class="[^"]*">Show all 47</)
  })
  it('never shows a failed load as an empty list', () => {
    Object.assign(h.swr, { error: new Error('boom'), isValidating: true })
    const html = inv()
    expect(html).toMatch(/role="alert".*<button type="button" aria-disabled="true"/)
    expect(html).not.toContain('No devices')
  })
  it('shows no earlier empty result while the next list loads, or after it fails', () => {
    Object.assign(h.swr, { isLoading: true, data: { total: 0, assets: [], networks: [], sources: [] } })
    expect(inv()).toContain('skeleton-row')
    expect(inv()).not.toContain('No devices')
    Object.assign(h.swr, { isLoading: false, error: new Error('boom') })
    expect(inv()).not.toContain('No devices')
  })
  it('does not present rows kept from other filters as the answer', () => {
    h.cached = false
    Object.assign(h.swr, { error: new Error('boom'), data: { total: 47, networks: [], sources: [], assets: [device()] } })
    const html = inv()
    expect(html).toContain('showing the previous list, not what you asked for')
    expect(html).not.toContain('Show all')
  })
  it('takes every filter from the address, asks for all of them and hands them to the device page', () => {
    h.sp = 'tab=inventory&kind=nas&state=up&network=lab&unnamed=1&all=1'
    h.swr.data = { total: 26, networks: [], sources: [], assets: Array.from({ length: 26 }, (_, i) => device({ id: `a${i}` })) }
    const html = inv()
    const qs = 'kind=nas&state=up&network=lab&unnamed=1&all=1'
    expect(h.key).toContain(`?${qs}`)
    expect(html).toContain(`/infrastructure/hosts/a0?back=${encodeURIComponent(qs)}`)
    expect(html).toContain('>Show fewer</button>')
    h.sp = 'unknown=1&state=down'
    inv()
    expect(h.key).toContain('?unknown=1&state=down')
  })
  it('formats "last seen"', () => {
    const now = new Date(2027, 2, 20, 12, 0)
    const cases: [Date | null, string][] = [[null, 'never'], [new Date(2027, 2, 20, 11, 56), 'now'], [new Date(2027, 2, 20, 9, 5), '09:05'],
      [new Date(2027, 2, 17, 12, 0), 'Wednesday'], [new Date(2027, 1, 2), '2 February'], [new Date(2026, 9, 4), '4 October 2026']]
    for (const [at, text] of cases) expect(lastSeen(at?.toISOString() ?? null, now)).toBe(text)
  })
})

describe('HostPage', () => {
  it('heads an unnamed device like the list does, and leads back to the list with its filters only', () => {
    h.sp = `back=${encodeURIComponent('kind=nas&all=1&next=x')}`
    h.swr.data = { asset: asset({ name: 'aa:bb:cc:00:00:01' }), windows: [], events: [], sources: [] }
    const html = host()
    expect(html).toContain('>Unknown device</h1>')
    expect(html).toContain('· new ·')
    expect(html).toContain('href="/infrastructure?tab=inventory&amp;kind=nas&amp;all=1"')
  })
  it('shows a skeleton while loading', () => {
    h.swr.isLoading = true
    expect(host()).toContain('Loading device')
  })
  it('shows 404 as "not found" and other failures with retry', () => {
    h.swr.error = new ApiError('x', 404, null)
    expect(host()).toContain('Device not found')
    h.swr.error = new Error('boom')
    const html = host()
    expect(html).toContain('Could not load this device: boom')
    expect(html).toContain('Retry')
  })
  it('renders empty panels for a bare asset', () => {
    h.swr.data = { asset: asset(), windows: [], events: [], sources: [] }
    const html = host()
    expect(html).toContain('No power window configured')
    expect(html).toContain('No alerts for this device')
    expect(html).toContain('No workloads on this device')
    expect(html).toContain('No state changes recorded')
    expect(html).toContain('Mark as known')
  })
  it('distinguishes no window, no open run, and no BMC', () => {
    h.swr.data = { asset: asset(), windows: [], windowNames: ['nightly'], hasBmc: true, events: [], sources: [] }
    const html = host()
    expect(html).toContain('No open run (windows: nightly)')
    expect(html).not.toContain('no BMC configured')
    h.swr.data = { asset: asset(), windows: [], windowNames: [], hasBmc: false, events: [], sources: [] }
    expect(host()).toContain('No power window configured · no BMC configured')
  })
  it('keeps the last data under a refresh error', () => {
    h.swr.data = { asset: asset(), windows: [], events: [], sources: [] }
    h.swr.error = new Error('boom')
    const html = host()
    expect(html).toContain('Could not refresh: boom')
    expect(html).toContain('showing last data')
  })
  it('shows a neutral status, not an error, for a merged asset', () => {
    h.swr.data = { mergedIntoId: 'a2' }
    const html = host()
    expect(html).toContain('Redirecting to the merged device')
    expect(html).not.toContain('role="alert"')
  })
  it('shows window, flags, source age, addresses, workloads, history and alerts', () => {
    h.swr.data = {
      asset: asset({ known: true, addresses: [{ id: 'x', kind: 'mac', value: 'aa:bb:cc:00:00:01', source: 'unifi', firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), validTo: null }],
        workloadAddresses: [{ id: 'w', namespace: 'media', pod: 'plex-0', ip: '10.0.0.9', ownerKind: 'StatefulSet', ownerName: 'plex' }],
        stateChanges: [{ id: 's', from: 'down', to: 'up', at: new Date().toISOString(), source: 'power_probe', reason: null }] }),
      windows: [{ runId: 'r', name: 'nightly', ownerRef: 'systemd:backup@example', openedAt: new Date().toISOString(), expectedOffAt: null, status: 'open', lastHeartbeatAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), overdue: true, orphaned: true }],
      events: [{ id: 'e1', type: 'dco.power.window', severity: 50, title: 'nas: power window', acknowledged: false, createdAt: new Date().toISOString() }],
      sources: [{ source: 'power_probe', lastSeenAt: new Date(Date.now() - 600_000).toISOString() }],
    }
    const html = host()
    expect(html).toContain('opened by systemd:backup@example')
    expect(html).toContain('font-medium">overdue</span>')
    expect(html).toContain('heartbeat 3d ago')
    expect(html).toContain('owner heartbeat lost')
    expect(html).toContain('probe data 10m ago')
    expect(html).toContain('media/plex-0')
    expect(html).toContain('down → up')
    expect(html).toContain('/security/alerts/e1')
    expect(html).toContain('Mark as new')
    expect(html).not.toContain('Mark as known')
  })
})
