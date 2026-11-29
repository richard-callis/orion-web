/**
 * deployment_status: read-only end-to-end status of one Argo CD Application for agents that deploy software.
 *
 * Tool definition only — registered (in the canonical order) by ./index.ts.
 */

import { z } from 'zod'
import { deploymentStatus, REVISION_RE, REVISION_ERROR, SINCE_ERROR } from '@/lib/deployment-status'
import { parseToolArgs } from './shared'
import type { ToolDefinition } from './registry'

const Args = z.object({
  app: z.string().nullish(),
  environment_id: z.string().nullish(),
  expectedRevision: z.string().nullish(),
  expectedImage: z.string().nullish(),
  since: z.string().nullish(),
})

export const deploymentStatusTool: ToolDefinition = {
  name: 'deployment_status',
  description: 'Watch a deployment end-to-end: status of one Argo CD Application from the gateway\'s cached state (desired vs synced revision, sync status, last operation, health, images, resources) and one verdict: pending | syncing | progressing | healthy | degraded | failed | stale. Pass expectedImage (or expectedRevision) to know whether YOUR change is what is running, and since (ISO time your pin PR merged) to ignore an older failed sync. Read-only and cheap, but Argo CD refreshes about every 3 min: if it returns pending/syncing/progressing, do other verification first and call again, at most ~6 times. Changes arrive within ~1 min; unchanged state is re-sent about every 4 min; stale after 10 min (see ageSec). Replica counts, per-workload images and Kubernetes warning events are not collected; use kubectl_get / kubectl_describe for those. Never triggers a sync.',
  inputSchema: {
    type: 'object',
    properties: {
      app: { type: 'string', description: 'Argo CD Application name' },
      environment_id: { type: 'string', description: 'Environment id or name; defaults to the agent\'s linked environment' },
      expectedRevision: { type: 'string', description: 'GitOps repo commit SHA (7+ hex chars) that must be synced' },
      expectedImage: { type: 'string', description: 'Image (with tag or digest) that must be in use, e.g. ghcr.io/example/app:abc1234' },
      since: { type: 'string', description: 'ISO time the change was merged; a failed sync that finished before it is ignored' },
    },
    required: ['app'],
  },
  tier: 'read',
  parallelSafe: true,
  availableIn: 'both',
  category: 'gitops',
  handler: async (args, ctx) => {
    try {
      const { app, environment_id, expectedRevision, expectedImage, since } = parseToolArgs(Args, args)
      if (!app?.trim()) return 'Error: app is required'
      if (expectedRevision?.trim() && !REVISION_RE.test(expectedRevision.trim())) return REVISION_ERROR
      if (since?.trim() && Number.isNaN(Date.parse(since.trim()))) return SINCE_ERROR
      // An agent sees only the environments it is linked to.
      const links = ctx.agentId ? await ctx.prisma.agentEnvironment.findMany({ where: { agentId: ctx.agentId }, select: { environmentId: true } }) : null
      const ref = environment_id?.trim() || ctx.environmentId || (links?.length === 1 ? links[0].environmentId : '')
      if (!ref) return links ? 'Error: environment_id is required (the agent has no single linked environment)' : 'Error: environment_id is required'
      const env = await ctx.prisma.environment.findFirst({ where: { OR: [{ id: ref }, { name: { equals: ref, mode: 'insensitive' } }] }, select: { id: true, name: true, type: true, metadata: true } })
      if (!env || (links && !links.some(l => l.environmentId === env.id))) return `Error: environment "${ref}" ${links ? 'not found or not linked to this agent' : 'not found'}`
      return JSON.stringify(deploymentStatus(env, app.trim(), { revision: expectedRevision?.trim() || undefined, image: expectedImage?.trim() || undefined, since: since?.trim() || undefined }))
    } catch (e) {
      return `Error: ${e instanceof Error ? e.message : String(e)}`
    }
  },
}
