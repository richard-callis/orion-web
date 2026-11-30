import { prisma } from './db'
import { GatewayClient } from './agent-runner/gateway-client'
import { agentActor } from './gateway-headers'
import type { GatewayTool } from './agent-runner/types'

export interface AgentGateway {
  url: string
  token: string
  client: GatewayClient
  environmentId: string
}

/**
 * Resolves the gateway for an agent based on its linked AgentEnvironment.
 * Returns null if the agent has no environment or the environment has no gateway.
 */
export async function resolveAgentGateway(agentId: string): Promise<AgentGateway | null> {
  const envLink = await prisma.agentEnvironment.findFirst({
    where: { agentId },
    select: { environmentId: true },
  })
  if (!envLink) return null
  // The encryption extension decrypts only top-level Environment reads, so the
  // token must be read directly rather than through an include.
  const environment = await prisma.environment.findUnique({
    where: { id: envLink.environmentId },
    select: { id: true, gatewayUrl: true, gatewayToken: true },
  })
  const url           = environment?.gatewayUrl
  const token         = environment?.gatewayToken
  const environmentId = environment?.id
  if (!url || !token || !environmentId) return null
  return { url, token, environmentId, client: new GatewayClient(url, token, agentActor(agentId)) }
}

/**
 * Fetches the tool definitions for an agent's linked gateway.
 * Returns empty array if no gateway is linked or gateway is unreachable.
 */
export async function resolveAgentGatewayTools(agentId: string): Promise<GatewayTool[]> {
  const gw = await resolveAgentGateway(agentId)
  if (!gw) return []
  try {
    return await gw.client.listTools()
  } catch {
    return []
  }
}
