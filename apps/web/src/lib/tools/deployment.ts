/**
 * deployment_status: read-only end-to-end status of one Argo CD Application for agents that deploy software.
 *
 * Tool definition only — registered (in the canonical order) by ./index.ts.
 */

import { z } from 'zod'
import { deploymentStatus } from '@/lib/deployment-status'
import { parseToolArgs } from './shared'
import type { ToolDefinition } from './registry'

const Args = z.object({
  app: z.string().nullish(),
  environment_id: z.string().nullish(),
  expectedRevision: z.string().nullish(),
  expectedImage: z.string().nullish(),
})

export const deploymentStatusTool: ToolDefinition = {
  name: 'deployment_status',
  description: 'Watch a deployment end-to-end: status of one Argo CD Application from the gateway\'s cached state (desired vs synced revision, sync status, last operation, health, images, resources) and one verdict: pending | syncing | progressing | healthy | degraded | failed | stale. Pass expectedImage (or expectedRevision) to know whether YOUR change is what is running. Read-only and cheap: poll every 30-60 s; data is at most ~3.5 min old (see ageSec). Never triggers a sync.',
  inputSchema: {
    type: 'object',
    properties: {
      app: { type: 'string', description: 'Argo CD Application name' },
      environment_id: { type: 'string', description: 'Environment id or name; defaults to the agent\'s linked environment' },
      expectedRevision: { type: 'string', description: 'Git commit SHA (7+ chars) that must be synced' },
      expectedImage: { type: 'string', description: 'Image (with tag or digest) that must be in use, e.g. ghcr.io/example/app:abc1234' },
    },
    required: ['app'],
  },
  tier: 'read',
  parallelSafe: true,
  availableIn: 'both',
  category: 'gitops',
  handler: async (args, ctx) => {
    try {
      const { app, environment_id, expectedRevision, expectedImage } = parseToolArgs(Args, args)
      if (!app?.trim()) return 'Error: app is required'
      // An agent sees only the environments it is linked to.
      const links = ctx.agentId ? await ctx.prisma.agentEnvironment.findMany({ where: { agentId: ctx.agentId }, select: { environmentId: true } }) : null
      const ref = environment_id?.trim() || ctx.environmentId || (links?.length === 1 ? links[0].environmentId : '')
      if (!ref) return 'Error: environment_id is required (the agent has no single linked environment)'
      const env = await ctx.prisma.environment.findFirst({ where: { OR: [{ id: ref }, { name: { equals: ref, mode: 'insensitive' } }] }, select: { id: true, name: true, metadata: true } })
      if (!env || (links && !links.some(l => l.environmentId === env.id))) return `Error: environment "${ref}" not found or not linked to this agent`
      return JSON.stringify(deploymentStatus(env, app.trim(), { revision: expectedRevision?.trim() || undefined, image: expectedImage?.trim() || undefined }))
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`
    }
  },
}
