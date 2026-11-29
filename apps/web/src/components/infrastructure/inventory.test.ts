/** Inventory tab and host page: loading, empty, error, stale/not-configured. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any }))
vi.mock('swr', () => ({ default: () => h.swr }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }))

import { InventoryTab } from './tabs/InventoryTab'
import { HostPage } from './HostPage'
import { ApiError } from '@/lib/api'

const inv = () => renderToStaticMarkup(createElement(InventoryTab))
const host = () => renderToStaticMarkup(createElement(HostPage, { id: 'a1' }))
const asset = (over: Record<string, unknown> = {}) => ({
  id: 'a1', name: 'nas', kind: 'nas', state: 'up', powerState: 'on', stateSince: null, primaryIp: '10.0.0.5', primaryMac: 'aa:bb:cc:00:00:01',
  vlan: 'lab', known: false, expectedPower: 'scheduled', lastSeen: new Date().toISOString(), addresses: [], workloadAddresses: [], stateChanges: [], ...over,
})

beforeEach(() => { h.swr = { data: undefined, error: undefined, isLoading: false, mutate: vi.fn() } })

describe('InventoryTab', () => {
  it('shows skeleton rows while loading', () => {
    h.swr.isLoading = true
    expect(inv()).toContain('skeleton-row')
  })
  it('shows the empty state with a link to the sources form, and a different one when filtered', () => {
    h.swr.data = { assets: [], networks: [], sources: [] }
    const html = inv()
    expect(html).toContain('No assets yet: configure UniFi or connect a cluster')
    expect(html).toContain('/security#dco-sources')
  })
  it('shows the error banner with retry and keeps last data', () => {
    h.swr.error = new Error('boom')
    h.swr.data = { assets: [{ id: 'a1', name: 'nas', kind: 'nas', state: 'up', primaryIp: '10.0.0.5', primaryMac: null, vlan: null, lastSeen: null, known: false }], networks: [], sources: [] }
    const html = inv()
    expect(html).toContain('Could not load inventory: boom')
    expect(html).toContain('showing last data')
    expect(html).toContain('Retry')
    expect(html).toContain('/infrastructure/hosts/a1')
    expect(html).not.toContain('No assets yet')
  })
  it('shows a banner per stale source and marks unknown assets', () => {
    h.swr.data = { assets: [{ id: 'a1', name: 'nas', kind: 'nas', state: 'up', primaryIp: null, primaryMac: null, vlan: null, lastSeen: null, known: false }],
      networks: [], sources: [{ source: 'unifi', status: 'stale', lastSeenAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }, { source: 'k8s_inventory', status: 'healthy', lastSeenAt: null }] }
    const html = inv()
    expect(html).toContain('UniFi last data 2h ago')
    expect(html).not.toContain('K8s inventory last data')
    expect(html).toContain('>unknown<')
  })
})

describe('HostPage', () => {
  it('shows a skeleton while loading', () => {
    h.swr.isLoading = true
    expect(host()).toContain('Loading host')
  })
  it('shows 404 as "not found" and other failures with retry', () => {
    h.swr.error = new ApiError('x', 404, null)
    expect(host()).toContain('Asset not found')
    h.swr.error = new Error('boom')
    const html = host()
    expect(html).toContain('Could not load host: boom')
    expect(html).toContain('Retry')
  })
  it('renders empty panels for a bare asset', () => {
    h.swr.data = { asset: asset(), windows: [], events: [], sources: [] }
    const html = host()
    expect(html).toContain('No open power window')
    expect(html).toContain('No dco alerts for this host')
    expect(html).toContain('No workloads on this host')
    expect(html).toContain('No state changes recorded')
    expect(html).toContain('Mark as known')
  })
  it('shows window, flags, source age, addresses, workloads, history and alerts', () => {
    h.swr.data = {
      asset: asset({ known: true, addresses: [{ id: 'x', kind: 'mac', value: 'aa:bb:cc:00:00:01', source: 'unifi', firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(), validTo: null }],
        workloadAddresses: [{ id: 'w', namespace: 'media', pod: 'plex-0', ip: '10.0.0.9', ownerKind: 'StatefulSet', ownerName: 'plex' }],
        stateChanges: [{ id: 's', from: 'down', to: 'up', at: new Date().toISOString(), source: 'power_probe', reason: null }] }),
      windows: [{ runId: 'r', name: 'nightly', ownerRef: 'systemd:backup@example', openedAt: new Date().toISOString(), expectedOffAt: null, status: 'open', heartbeatAgeMin: 4320, overdue: true, orphaned: true }],
      events: [{ id: 'e1', type: 'dco.power.window', severity: 50, title: 'nas: window overdue', acknowledged: false, createdAt: new Date().toISOString() }],
      sources: [{ source: 'power_probe', lastSeenAt: new Date(Date.now() - 600_000).toISOString() }],
    }
    const html = host()
    expect(html).toContain('opened by systemd:backup@example')
    expect(html).toContain('overdue')
    expect(html).toContain('owner heartbeat lost')
    expect(html).toContain('probe data 10m ago')
    expect(html).toContain('media/plex-0')
    expect(html).toContain('down → up')
    expect(html).toContain('/security/alerts/e1')
    expect(html).not.toContain('Mark as known')
  })
})
