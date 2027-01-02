/**
 * Input validation utilities for SOC2 [input validation] compliance.
 *
 * Uses Zod for runtime schema validation. All API route inputs should
 * pass through these validators before being used in database operations.
 */

import { z } from 'zod'
import { NextRequest, NextResponse } from 'next/server'

/**
 * Parse and validate request body against a Zod schema.
 * Returns either { data: T } or { error: NextResponse }.
 *
 * Usage:
 *   const result = await parseBodyOrError(req, MySchema)
 *   if ('error' in result) return result.error
 *   const { data } = result  // type-safe T
 */
export async function parseBodyOrError<T extends z.ZodType>(
  req: NextRequest,
  schema: T,
): Promise<{ data: z.infer<T> } | { error: NextResponse }> {
  try {
    const body = await req.json()
    const data = schema.parse(body)
    return { data }
  } catch (err) {
    if (err instanceof z.ZodError) {
      return {
        error: NextResponse.json(
          {
            error: 'Invalid request body',
            issues: err.issues.map(i => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          },
          { status: 400 }
        )
      }
    }
    return {
      error: NextResponse.json(
        { error: 'Bad request' },
        { status: 400 }
      )
    }
  }
}

/**
 * Legacy: Validate a JSON body against a Zod schema.
 * Returns null if invalid (caller must return 400).
 * Use parseBodyOrError() in new code instead.
 */
/** @deprecated Use parseBodyOrError() instead — this returns null on failure with no details. */
export function validateBody<T extends z.ZodType>(
  body: unknown,
  schema: T,
): z.infer<T> | null {
  try {
    return schema.parse(body)
  } catch {
    return null
  }
}

/**
 * An optional field as the forms send it: they post null for an empty input.
 * null is passed through, so the route stores it as null or leaves it out.
 */
const optionalField = <T extends z.ZodType>(schema: T) => schema.nullable().optional()

// ── Conversation Schemas ──────────────────────────────────────────────────────

export const CreateConversationSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  initialContext: z.string().max(10000).optional(),
  planTarget: z.object({ type: z.string().max(50), id: z.string().max(100) }).optional(),
  planModel: z.string().max(100).optional(),
  agentTarget: z.object({ id: z.string().max(100), name: z.string().max(200) }).optional(),
  agentDraft: z.boolean().optional(),
  agentChat: z.object({ id: z.string().max(100), name: z.string().max(200) }).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

// ── Environment Schemas ───────────────────────────────────────────────────────

export const CreateEnvironmentSchema = z.object({
  name: z.string().trim().min(1).max(100).regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/, {
    message: 'name must be a valid DNS label (lowercase alphanumeric, hyphens, 1-100 chars)',
  }),
  type: z.enum(['cluster', 'docker', 'localhost']).default('cluster'),
  description: optionalField(z.string().max(2000)),
  gatewayUrl: z.string().url({ message: 'gatewayUrl must be a valid URL' }).nullable(),
  gatewayToken: z.string().max(1000).optional(),
  gitOwner: z.string().max(100).optional(),
  gitRepo: z.string().max(100).optional(),
  policyConfig: z.record(z.string(), z.unknown()).optional(),
  kubeconfig: z.string().max(50000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  // Federation fields
  federationRole:  z.enum(['hub', 'spoke', 'standalone']).nullable().optional(),
  federationToken: z.string().max(500).nullable().optional(),
  spokeUrl:        z.string().url().nullable().optional(),
  hubUrl:          z.string().url().nullable().optional(),
})

// ── Note Schemas ──────────────────────────────────────────────────────────────

export const CreateNoteSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().max(50000).default(''),
  folder: z.string().max(100).default('General'),
  pinned: z.boolean().default(false),
  type: z.enum(['note', 'wiki', 'runbook', 'llm-context']).default('note'),
  tags: z.array(z.string().max(50)).max(10).optional(),
})

export const UpdateNoteSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().max(50000).optional(),
  folder: z.string().max(100).optional(),
  pinned: z.boolean().optional(),
  type: z.enum(['note', 'wiki', 'runbook', 'llm-context']).optional(),
  tags: z.array(z.string().max(50)).max(10).optional(),
  ifUpdatedAt: z.iso.datetime().optional(), // refuse (409) if the note changed since
})

// ── Auth Schemas ────────────────────────────────────────────────────────────────

export const TOTPVerifySchema = z.object({
  code: z.string().length(6, 'Code must be 6 digits').regex(/^\d+$/, 'Code must be numeric'),
})

export const TOTPDisableSchema = z.object({
  password: z.string().min(1, 'Password required'),
})

export const TOTPRecoverySchema = z.object({
  code: z.string().min(1, 'Recovery code required'),
})

export const MfaVerifySchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  code: z.string().min(1),
  isRecovery: z.boolean().optional(),
})

export const TOTPLoginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  code: z.string().min(1).optional(),
  isRecovery: z.boolean().optional(),
})

// ── Admin User Schemas ──────────────────────────────────────────────────────────

export const CreateUserSchema = z.object({
  username: z.string().min(3).max(100).regex(/^[a-zA-Z0-9_-]+$/, 'Invalid username'),
  email: z.string().email('Invalid email'),
  password: z.string().min(12, 'Password must be at least 12 characters'),
  name: z.string().max(200).optional(),
  role: z.enum(['admin', 'user', 'readonly']).default('user'),
})

export const UpdateUserSchema = z.object({
  username: z.string().min(3).max(100).optional(),
  email: z.string().email().optional(),
  password: z.string().min(12, 'Password must be at least 12 characters').optional(),
  name: z.string().max(200).optional(),
  role: z.enum(['admin', 'user', 'readonly']).optional(),
  active: z.boolean().optional(),
})

export const UpdateSettingsSchema = z.object({
  key: z.string().min(1).max(200),
  value: z.string().max(10000),
})

export const UpdateSystemPromptSchema = z.object({
  key: z.string().min(1),
  name: z.string().max(200),
  content: z.string().max(50000),
})

// ── Agent Schemas ──────────────────────────────────────────────────────────────

export const CreateAgentSchema = z.object({
  // BLOCKER fix: agent name is interpolated unfenced into LLM system prompts in room-agents.ts.
  // A name containing newlines/control chars injects arbitrary instructions into the prompt.
  // Restrict to printable non-control chars (no \n, \r, \t, etc.).
  name: z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/, 'Agent name must not contain control characters'),
  type: z.enum(['claude', 'ollama', 'human', 'custom']),
  role: optionalField(z.string().max(100)),
  description: optionalField(z.string().max(5000)),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

export const UpdateAgentSchema = z.object({
  name: z.string().min(1).max(200).regex(/^[^\x00-\x1f\x7f]+$/, 'Agent name must not contain control characters').optional(),
  type: z.enum(['claude', 'ollama', 'human', 'custom']).optional(),
  role: optionalField(z.string().max(100)),
  description: optionalField(z.string().max(5000)),
  metadata: optionalField(z.record(z.string(), z.unknown())),
  tokenBudgetDay: z.number().int().positive().nullable().optional(),
  tokenBudgetMonth: z.number().int().positive().nullable().optional(),
})

// ── Task Schemas ──────────────────────────────────────────────────────────────

export const CreateTaskSchema = z.object({
  title: z.string().min(1).max(500),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).default('medium'),
  featureId: optionalField(z.string()),
  assignedAgentId: optionalField(z.string()),
  assignedUserId: optionalField(z.string()),
})

export const UpdateTaskSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional(),
  status: z.enum(['pending', 'in_progress', 'pending_validation', 'done', 'failed', 'blocked']).optional(),
  assignedAgentId: optionalField(z.string()),
  assignedUserId: optionalField(z.string()),
  planProgress: z.number().int().nullable().optional(),
  planApprovedBy: z.string().max(200).nullable().optional(),
  planApprovedAt: z.string().datetime().nullable().optional(),
  dependsOn: z.array(z.string()).optional(),
  wave: z.number().int().min(0).nullable().optional(),
})

// ── Feature & Epic Schemas ─────────────────────────────────────────────────────

export const CreateFeatureSchema = z.object({
  title: z.string().min(1).max(500),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  status: z.enum(['active', 'pending', 'in_progress', 'done', 'blocked']).default('pending'),
  epicId: z.string().optional(),
})

export const UpdateFeatureSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  status: z.enum(['active', 'pending', 'in_progress', 'done', 'blocked']).optional(),
  epicId: z.string().optional(),
  planApprovedBy: z.string().max(200).nullable().optional(),
  planApprovedAt: z.string().datetime().nullable().optional(),
})

export const CreateEpicSchema = z.object({
  title: z.string().min(1).max(500),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  status: z.enum(['active', 'pending', 'in_progress', 'done', 'blocked']).default('pending'),
})

export const UpdateEpicSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  description: optionalField(z.string().max(5000)),
  plan: optionalField(z.string().max(10000)),
  status: z.enum(['active', 'pending', 'in_progress', 'done', 'blocked']).optional(),
  planApprovedBy: z.string().max(200).nullable().optional(),
  planApprovedAt: z.string().datetime().nullable().optional(),
})

// ── Tool Approval Schemas ──────────────────────────────────────────────────────

export const CreateToolApprovalSchema = z.object({
  toolName: z.string().min(1),
  toolArgs: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().max(500).optional(),
})

export const UpdateConversationSchema = z.object({
  title: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

// ── Setup / Admin Schemas ──────────────────────────────────────────────────────

export const SetupAdminSchema = z.object({
  username: z.string().min(3).max(100).regex(/^[a-zA-Z0-9_-]+$/, 'Username must be alphanumeric (hyphens/underscores allowed)'),
  password: z.string().min(12, 'Password must be at least 12 characters'),
})

export const SetupAiProviderSchema = z.object({
  name: z.string().min(1).max(100),
  provider: z.enum(['openai', 'anthropic', 'ollama', 'openrouter', 'custom']),
  baseUrl: z.string().url().max(2000).optional(),
  apiKey: z.string().min(1).max(1000),
  modelId: z.string().max(200),
})

export const SetupGitProviderSchema = z.object({
  type: z.enum(['github', 'gitlab', 'gitea']),
  url: z.string().url().max(2000).optional(),
  token: z.string().min(1).max(1000),
  adminUser: z.string().max(100).optional(),
  adminPassword: z.string().max(500).optional(),
  org: z.string().max(100).optional(),
})

// ── Agent Schemas ──────────────────────────────────────────────────────────────

export const AgentMessageSchema = z.object({
  content: z.string().min(1).max(50000),
  channel: z.enum(['default', 'private']).default('default'),
  messageType: z.enum(['text', 'task', 'followup']).default('text'),
  agentId: z.string().max(100).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
})

// ── Environment Schemas ─────────────────────────────────────────────────────────

export const JoinEnvironmentSchema = z.object({
  joinToken: z.string().min(1).max(200),
  gatewayType: z.enum(['cluster', 'docker', 'localhost']).default('localhost'),
  machineId: z.string().max(100).optional(),
  gatewayUrl: z.string().url().max(2000).optional(),
})

// ── Chat / Nova Schemas ─────────────────────────────────────────────────────────

export const ChatroomMessageSchema = z.object({
  content: z.string().min(1).max(50000),
  senderType: z.enum(['user', 'agent']).default('user'),
  attachments: z.array(z.string().max(2000)).max(10).optional(),
})

export const CreateConversationSchema2 = z.object({
  initialContext: z.string().max(10000).optional(),
  planTarget: z.object({ type: z.string().max(50), id: z.string().max(100) }).optional(),
  planModel: z.string().max(100).optional(),
  agentTarget: z.object({ id: z.string().max(100), name: z.string().max(200) }).optional(),
  agentDraft: z.boolean().optional(),
  agentChat: z.object({ id: z.string().max(100), name: z.string().max(200) }).optional(),
})

export const ImportNovaSchema = z.object({
  agentName: z.string().min(1).max(200),
  agentRole: z.string().max(1000).optional(),
  systemPrompt: z.string().max(50000).optional(),
})

// ── Bug Schemas ─────────────────────────────────────────────────────────────────

export const CreateBugSchema = z.object({
  title: z.string().min(1).max(500),
  description: optionalField(z.string().max(10000)),
  severity: z.enum(['low', 'medium', 'high', 'critical']).default('medium'),
  status: z.enum(['open', 'in_progress', 'resolved', 'wont_fix']).default('open'),
  area: optionalField(z.string().max(100)),
  reportedBy: z.string().max(200).optional(),
  assignedUserId: optionalField(z.string().max(100)),
})

export const UpdateBugSchema = z.object({
  title:          z.string().min(1).max(500).optional(),
  description:    optionalField(z.string().max(10000)),
  severity:       z.enum(['low', 'medium', 'high', 'critical']).optional(),
  status:         z.enum(['open', 'triaged', 'in_progress', 'resolved', 'wont_fix', 'closed']).optional(),
  area:           optionalField(z.string().max(100)),
  assignedUserId: optionalField(z.string().max(100)),
})

// ── API Key Schemas ─────────────────────────────────────────────────────────────

export const CreateApiKeySchema = z.object({
  name: z.string().min(1).max(200),
  scopes: z.array(z.string().min(1).max(100)).max(20),
  expiresAt: z.string().datetime().optional(),
})

// ── Ingress Schemas ─────────────────────────────────────────────────────────────

export const CreateIngressDomainSchema = z.object({
  name: z.string().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9]$|^[a-zA-Z0-9]$/, 'Invalid domain name'),
  type: z.enum(['http', 'https', 'grpc']).default('http'),
  notes: z.string().max(2000).optional(),
})

export const CreateIngressRouteSchema = z.object({
  host: z.string().max(500),
  paths: z.array(z.string().max(1000)).min(1),
  tls: z.object({ enabled: z.boolean(), secretName: z.string().max(200).optional() }).optional(),
  middlewares: z.array(z.string().max(200)).max(10).optional(),
  comment: z.string().max(500).optional(),
})

// ── Generic Helpers ───────────────────────────────────────────────────────────

/**
 * Truncate a string to a maximum length (SOC2: prevent oversized inputs).
 */
export function truncate(str: string | undefined | null, maxLen: number): string | null | undefined {
  if (!str) return str
  return str.length > maxLen ? str.slice(0, maxLen) : str
}

/**
 * Sanitize a title for safe use in system prompts (strip dangerous characters).
 */
export function sanitizeTitle(title: string): string {
  return title
    .replace(/[<>]/g, '')           // strip angle brackets
    .replace(/\u0000/g, '')         // strip null bytes
    .replace(/\r\n/g, '\n')         // normalize newlines
    .slice(0, 200)                   // enforce length
    .trim()
}

// ─── NEW SCHEMAS FOR #184 BATCH 1 ────────────────────────────────────────

// SSO Configuration (moved from inline in admin/sso/route.ts)
export const CreateSSOSchema = z.object({
  name: z.string().max(200).optional(),
  enabled: z.boolean().optional(),
  headerMode: z.boolean().optional(),
  issuerUrl: z.string().max(2000).optional(),
  groupMapping: z.record(z.string(), z.string().max(200)).refine(
    (val) => Object.keys(val).length <= 20,
    { message: 'Maximum 20 group mappings allowed' }
  ).optional(),
})

// Agent Types enum (extracted from spawn/route.ts VALID_TYPES)
export const AGENT_TYPES = ['claude', 'ollama', 'human', 'custom'] as const
export const AgentTypeEnum = z.enum(AGENT_TYPES)

// Agent Spawn (corrected enum without type casting)
export const AgentSpawnSchema = z.object({
  name: z.string().min(1).max(200),
  type: AgentTypeEnum.default('claude'),
  role: z.string().max(200).nullable().optional(),
  description: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  startConversation: z.boolean().optional(),
})

export const CreateExternalModelSchema = z.object({
  name:             z.string().min(1).max(200),
  provider:         z.string().min(1).max(50).regex(/^[a-z0-9_-]+$/, 'provider must be lowercase alphanumeric'),
  baseUrl:          z.string().url().max(500),
  modelId:          z.string().min(1).max(200),
  apiKey:           z.string().max(500).optional().nullable(),
  enabled:          z.boolean().optional(),
  selfHosted:       z.boolean().optional(),
  inputPricePer1M:  z.number().min(0).max(9999).optional().nullable(),
  outputPricePer1M: z.number().min(0).max(9999).optional().nullable(),
  timeoutSecs:      z.number().int().min(1).max(600).optional(),
  maxTokens:        z.number().int().min(1).optional().nullable(),
  contextSize:      z.number().int().min(1).optional().nullable(),
  temperature:      z.number().min(0).max(2).optional().nullable(),
  topP:             z.number().min(0).max(1).optional().nullable(),
  minP:             z.number().min(0).max(1).optional().nullable(),
  repeatPenalty:    z.number().min(0).max(5).optional().nullable(),
  seed:             z.number().int().optional().nullable(),
})

export const CreateWebhookTriggerSchema = z.object({
  name:      z.string().min(1).max(200),
  agentId:   z.string().min(1),
  taskTitle: z.string().min(1).max(500),
  taskDesc:  z.string().max(5000).optional(),
  source:    z.string().max(100).default('custom'),
  enabled:   z.boolean().default(true),
})

export const UpdateWebhookTriggerSchema = z.object({
  name:      z.string().min(1).max(200).optional(),
  taskTitle: z.string().min(1).max(500).optional(),
  taskDesc:  z.string().max(5000).nullable().optional(),
  source:    z.string().max(100).optional(),
  enabled:   z.boolean().optional(),
})

export const UpdateWatcherPauseSchema = z.object({
  paused: z.boolean(),
})

export const PatchAdminToolSchema = z.object({
  id:      z.string().min(1),
  enabled: z.boolean().optional(),
  status:  z.enum(['active', 'rejected']).optional(),
})

export const UpdateExternalModelSchema = z.object({
  name:             z.string().min(1).max(200).optional(),
  provider:         z.string().min(1).max(50).regex(/^[a-z0-9_-]+$/).optional(),
  baseUrl:          z.string().url().max(500).optional(),
  modelId:          z.string().min(1).max(200).optional(),
  apiKey:           z.string().max(500).optional().nullable(),
  enabled:          z.boolean().optional(),
  selfHosted:       z.boolean().optional(),
  inputPricePer1M:  z.number().min(0).max(9999).optional().nullable(),
  outputPricePer1M: z.number().min(0).max(9999).optional().nullable(),
  timeoutSecs:      z.number().int().min(1).max(600).optional(),
  maxTokens:        z.number().int().min(1).optional().nullable(),
  contextSize:      z.number().int().min(1).optional().nullable(),
  temperature:      z.number().min(0).max(2).optional().nullable(),
  topP:             z.number().min(0).max(1).optional().nullable(),
  minP:             z.number().min(0).max(1).optional().nullable(),
  repeatPenalty:    z.number().min(0).max(5).optional().nullable(),
  seed:             z.number().int().optional().nullable(),
})
