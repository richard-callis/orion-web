/** OverviewTab error state: the gateway-outage diagnosis from the infrastructure route is shown, not a bare status. Rendered server-side. */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as any }))
vi.mock('swr', () => ({ default: () => h.swr }))

import { OverviewTab } from './OverviewTab'
import { ApiError } from '@/lib/api'

beforeEach(() => { h.swr = { data: undefined, error: undefined, isValidating: false, mutate: vi.fn() } })

describe('OverviewTab when the gateway cannot be reached', () => {
  it('shows the failure class, target and reverse direction from the route', () => {
    h.swr.error = new ApiError('HTTP 502', 502, {
      error: 'ORION cannot reach the gateway (tcp_timeout, UND_ERR_CONNECT_TIMEOUT)',
      detail: 'Target: gw.example.com:8080\nLast successful call from ORION: 10 min ago\nLast gateway heartbeat to ORION: 1 min ago (the gateway → ORION direction works, so the fault is on the ORION → gateway path)',
    })
    const html = renderToStaticMarkup(createElement(OverviewTab, { envId: 'env1' }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('ORION cannot reach the gateway (tcp_timeout, UND_ERR_CONNECT_TIMEOUT)')
    expect(html).toContain('Target: gw.example.com:8080')
    expect(html).toContain('gateway → ORION direction works')
  })
})
