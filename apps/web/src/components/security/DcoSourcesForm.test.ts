/** DcoSourcesForm: not-configured and error states render, and the VLAN text parses into the API shape (the API validates the CIDR and allow syntax). Server-rendered (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any }))
vi.mock('swr', () => ({ default: () => h.swr, useSWRConfig: () => ({ mutate: vi.fn() }) }))

import DcoSourcesForm, { parseVlans } from './DcoSourcesForm'

const render = () => renderToStaticMarkup(createElement(DcoSourcesForm))
const data = (over: Record<string, unknown> = {}) => ({
  unifi: { enabled: false, host: '', site: 'default', verifyTls: true, hasCredentials: false },
  vlans: [], k8s: { environmentIds: [], environments: [{ id: 'e1', name: 'prod' }], status: {}, backoff: {} }, status: null, backoff: null, ...over,
})

beforeEach(() => { h.swr = { data: undefined, error: undefined, mutate: vi.fn() } })

describe('DcoSourcesForm', () => {
  it('load error without data shows an alert, not an empty form', () => {
    h.swr = { data: undefined, error: new Error('x'), mutate: vi.fn() }
    expect(render()).toContain('Could not load the sources settings')
  })

  it('not configured: says so for UniFi and each cluster, and asks for a View Only account', () => {
    h.swr.data = data()
    const html = render()
    expect(html.match(/not configured/g)).toHaveLength(2)
    expect(html).toContain('View Only')
    expect(html).not.toContain('Last sync')
  })

  it('configured: shows saved-credential hints (never values), the back-off and the last error', () => {
    h.swr.data = data({
      unifi: { enabled: true, host: '10.0.0.1', site: 'default', verifyTls: true, hasCredentials: true },
      status: { lastOkAt: null, lastError: 'UniFi answered 429', lastErrorAt: 'x' }, backoff: { until: new Date(Date.now() + 3_600_000).toISOString(), failures: 1 },
      k8s: { environmentIds: ['e1'], environments: [{ id: 'e1', name: 'prod' }], status: { e1: { lastOkAt: null, lastError: 'Unknown tool: dco_k8s_snapshot', lastErrorAt: 'x' } }, backoff: { e1: null } },
    })
    const html = render()
    expect(html).toContain('password (saved in Vault)')
    expect(html).toContain('Backing off until')
    expect(html).toContain('Last sync failed: Unknown tool')
    expect(html).not.toContain('not configured')
  })

  it('UniFi enabled with no credentials in Vault says so; the CA field and the self-signed hint are shown', () => {
    h.swr.data = data({ unifi: { enabled: true, host: 'h', site: 'default', verifyTls: true, hasCredentials: false } })
    const html = render()
    expect(html).toContain('Credentials missing in Vault')
    expect(html).toContain('Controller CA certificate (PEM)')
    expect(html).toContain('Self-signed controller')
  })

  it('a saved CA certificate is rendered in the textarea', () => {
    h.swr.data = data({ unifi: { enabled: true, host: 'h', site: 'default', verifyTls: true, hasCredentials: true, caPem: 'PEM-SAVED-VALUE' } })
    expect(render()).toContain('PEM-SAVED-VALUE')
  })

  it('a k8s tool error says how to fix it; a back-off without an error has no trailing colon', () => {
    const until = new Date(Date.now() + 3_600_000).toISOString()
    h.swr.data = data({ k8s: { environmentIds: ['e1'], environments: [{ id: 'e1', name: 'prod' }], status: { e1: { lastOkAt: null, lastError: 'Unknown tool: dco_k8s_snapshot', lastErrorAt: 'x' } }, backoff: { e1: null } } })
    expect(render()).toContain('enable the dco_k8s_snapshot tool for this environment or update its gateway')
    h.swr.data = data({ k8s: { environmentIds: ['e1'], environments: [{ id: 'e1', name: 'prod' }], status: { e1: null }, backoff: { e1: { until, failures: 1 } } } })
    expect(render()).not.toMatch(/Backing off until [^<]*: /)
  })

  it('Vault unreachable is shown as an error', () => {
    h.swr.data = data({ unifi: { enabled: true, host: 'h', site: 'default', verifyTls: true, hasCredentials: null, vaultError: true } })
    expect(render()).toContain('Vault is unreachable')
  })
})

describe('parseVlans', () => {
  it('parses lines into the API shape and skips blanks', () => {
    expect(parseVlans('iot 10.0.20.0/24 iot 10.0.0.5/32:443,10.0.0.6/32:80\n\nlan 10.0.0.0/24 trusted')).toEqual([
      { name: 'iot', cidr: '10.0.20.0/24', trust: 'iot', allow: ['10.0.0.5/32:443', '10.0.0.6/32:80'] },
      { name: 'lan', cidr: '10.0.0.0/24', trust: 'trusted', allow: [] },
    ])
  })
  it('names the first bad line', () => {
    expect(parseVlans('lan 10.0.0.0/24 trusted\niot 10.0.20.0/24 weird')).toMatch(/^Line 2:/)
    expect(parseVlans('onlyname')).toMatch(/^Line 1:/)
    expect(parseVlans('lan 10.0.0.0/24 trusted 10.0.0.5/32:443 extra')).toMatch(/^Line 1:/)
  })
})
