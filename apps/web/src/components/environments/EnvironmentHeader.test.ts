/** EnvironmentHeader status badge: the integration-health reason next to "error". Rendered server-side (no DOM env in this repo). */
import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EnvironmentHeader } from './EnvironmentHeader'
import type { Environment } from './types'

const env = (over: Partial<Environment>): Environment => ({
  id: 'e1', name: 'prod', type: 'cluster', description: null, gatewayUrl: 'https://gw.example.com', gatewayToken: null, gatewayVersion: null,
  status: 'connected', lastSeen: null, tools: [], agents: [], ...over,
})
const render = (e: Environment) => renderToStaticMarkup(createElement(EnvironmentHeader, { env: e, onBootstrap: () => {}, onDeploy: () => {}, onEdit: () => {} }))

describe('EnvironmentHeader status badge', () => {
  it('shows the reason next to an error badge', () => {
    expect(render(env({ status: 'error', outageReason: "Orion can't reach the gateway (timeout)" }))).toContain('error: Orion can&#x27;t reach the gateway (timeout)')
  })

  it.each([undefined, null, ''])('keeps the plain "error" when the reason is %j', reason => {
    const html = render(env({ status: 'error', outageReason: reason }))
    expect(html).toMatch(/aria-hidden="true"><\/span>error<\/span>/)
    expect(html).not.toContain('error:')
  })

  it('ignores a reason on a non-error status', () => {
    const html = render(env({ status: 'connected', outageReason: "Orion can't reach the gateway (timeout)" }))
    expect(html).toMatch(/aria-hidden="true"><\/span>connected<\/span>/)
    expect(html).not.toContain("can&#x27;t reach")
  })
})
