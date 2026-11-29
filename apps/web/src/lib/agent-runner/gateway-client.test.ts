import { describe, it, expect, afterEach, vi } from 'vitest'
import { GatewayClient } from './gateway-client'

afterEach(() => vi.unstubAllGlobals())

describe('GatewayClient.listTools', () => {
  it('hides worker-only tools from agents but still lets executeTool call them', async () => {
    const tool = (name: string) => ({ name, description: '', category: 'general', inputSchema: {} })
    const fetchMock = vi.fn(async (url: string) => url.endsWith('/tools')
      ? new Response(JSON.stringify([tool('kubectl_get'), tool('dco_k8s_snapshot')]))
      : new Response(JSON.stringify({ result: '{"nodes":[],"pods":[]}' })))
    vi.stubGlobal('fetch', fetchMock)
    const gw = new GatewayClient('http://gw', 't')
    expect((await gw.listTools()).map(t => t.name)).toEqual(['kubectl_get'])
    expect(await gw.executeTool('dco_k8s_snapshot', {})).toBe('{"nodes":[],"pods":[]}')
  })
})
