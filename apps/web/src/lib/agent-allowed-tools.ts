/**
 * An agent's own tool list (metadata.contextConfig.allowedTools). It only ever
 * narrows what the agent may run: no list = no narrowing, empty list = no tools.
 */
import { prisma } from '@/lib/db'

export function allowedToolsOf(metadata: unknown): string[] | null {
  const list = (metadata as { contextConfig?: { allowedTools?: unknown } } | null | undefined)?.contextConfig?.allowedTools
  return Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string') : null
}

export function listAllows(list: string[] | null | undefined, toolName: string): boolean {
  return !list || list.includes(toolName)
}

const HOW_TO_ALLOW = 'An admin can change metadata.contextConfig.allowedTools of this agent (PUT /api/agents/:id).'

/** Why a call outside the list was denied, and where the list is changed. */
export function outsideListReason(toolName: string, agentName?: string): string {
  return `\`${toolName}\` is outside ${agentName ? `agent "${agentName}"` : 'this agent'}'s allowed tool list. ${HOW_TO_ALLOW}`
}

export function isOutsideListReason(reason: string | undefined): boolean {
  return !!reason?.endsWith(HOW_TO_ALLOW)
}

export async function loadAllowedTools(agentId: string | null | undefined): Promise<string[] | null> {
  if (!agentId) return null
  const agent = await prisma.agent.findUnique({ where: { id: agentId }, select: { metadata: true } })
  return allowedToolsOf(agent?.metadata)
}
