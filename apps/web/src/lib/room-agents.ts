/**
 * Room agent response engine.
 *
 * After a human sends a message to a chat room, this module:
 * 1. Determines which agents should reply (all agents, or only @mentioned ones)
 * 2. Builds a system prompt + conversation history for each agent
 * 3. Calls the appropriate LLM based on the agent's contextConfig.llm
 * 4. Saves each reply as a ChatMessage in the room
 *
 * Supported LLM routes (same as streamAgentChat):
 *   claude / claude:<model>   — Claude Code SDK (OAuth credentials)
 *   ollama:<model>            — Ollama /v1/chat/completions (OpenAI-compat, supports tool_calls)
 *   ext:<id>                  — ExternalModel lookup → Ollama or OpenAI-compatible
 *   gemini:<model>            — not yet supported; posts a clear error to the room
 */

import { EMBEDDING_MODEL_ERROR, refersToEmbeddingModel } from './embedding-models'
import { prisma } from './db'
import { setTyping, clearTyping } from './typing-state'
import { TOOLS_SYSTEM_ADDENDUM } from './agent-tools'
import { executeRegisteredTool, getToolDefinition } from './tool-registry'
// Side-effect import: registers siem_*/github_*/skill tools into the registry
// above. See tool-registry-bootstrap.ts for why this must be imported here,
// at the actual tool-dispatch chokepoint, rather than left implicit.
import './tool-registry-bootstrap'
import { buildRoomToolSchemas } from './room-tools'
import { checkToolPermission } from './tool-permissions'
import { publishChatMessage } from './chat-redis'
import { resolveAgentGateway } from './agent-gateway'
import { matchAndInjectSkills, type SkillEmbedCache } from './claude'
import { resolveAgentPrimaryEnvironmentId } from './skill-tools'
import { buildAgentContext, buildAgentLocalContext, buildRoomLocalContext, invalidateSnapshotCache, getModelContextLimit, getClaudeContextLimit } from './agent-context'
import { compactRoom, publishCompactionWarning, publishTokenUpdate } from './compaction'
import { estimateTokens } from './token-budget'
import { beginBudgetedRun, getRunTokenCap, RunTokenCap } from './llm-budget'
import { resolveModel } from './model-roles'
import { rateLimitRedis } from './rate-limit-redis'
import { auditToolCall } from './security/audit-emitter'
import { redactSecrets } from './redact'
import { getPrompt } from './system-prompts'
import type { AgentGateway } from './agent-gateway'
import type { GatewayTool } from './agent-runner/types'
import { sidecarCollect, renderLegacyPrompt, type SidecarCollectResult } from './agent-runner/engine/providers/claude-sidecar'
import { createOpenAIProvider } from './agent-runner/engine/providers/openai'
import { runToolLoop, type LoopUsage, type LoopEndReason } from './agent-runner/engine/loop'
import { ProviderHttpError, type EngineMessage, type ToolCallRequest, type ToolSpec } from './agent-runner/engine/types'
import { validateArgsAgainstSchema } from './tool-args-validation'
import { allowedToolsOf, outsideListReason, isOutsideListReason } from './agent-allowed-tools'

// ── LLM provider retry (transient network/5xx only) ───────────────────────────

/**
 * Bounded retry for transient provider failures. Previously both provider
 * call paths failed fast on the first network/HTTP error, silently dropping
 * the agent's turn — for Warden specifically, a dropped triage with no
 * automatic recovery. Mirrors the exponential-backoff shape already used for
 * the gateway's own reconnect loop (apps/gateway/src/index.ts withRetry),
 * bounded here since this guards a single request/response, not a
 * long-lived connection.
 *
 * Safe to retry runToolLoop() wholesale: it mutates the shared `messages`
 * array in place as it goes (engine/loop.ts), so a retried call resumes from
 * the current conversation state — it does not re-run tool calls that already
 * completed in an earlier, failed attempt.
 */
const LLM_RETRY_MAX_ATTEMPTS = 3
const LLM_RETRY_BASE_DELAY_MS = 1_000

/** undefined status = no response at all (network/timeout); 5xx = transient server issue. 4xx is not retried. */
function isRetryableProviderStatus(status: number | undefined): boolean {
  return status === undefined || status >= 500
}

function llmRetryDelayMs(attempt: number): number {
  return LLM_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

// ── Tool name fuzzy resolution ────────────────────────────────────────────────

/**
 * Attempt to resolve a hallucinated tool name to the closest real tool.
 * Uses word-overlap scoring: split both names on underscores and count matching
 * words (minimum 3 chars). High confidence = 2+ matching words; low = 1.
 *
 * Examples:
 *   "list_secrets"       → "orion_list_secrets"   (high: "list", "secrets")
 *   "gitops_list_files"  → "gitops_ls"             (low:  "gitops")
 *   "deploy_app"         → null                    (no clear winner)
 */
function resolveToolName(
  hallucinated: string,
  validNames: string[],
): { name: string; confidence: 'high' | 'low' } | null {
  if (validNames.length === 0) return null
  const hayWords = hallucinated.toLowerCase().split(/[_\-\s]+/).filter(w => w.length >= 3)
  if (hayWords.length === 0) return null

  const scored = validNames.map(name => {
    const needleWords = name.toLowerCase().split(/[_\-\s]+/).filter(w => w.length >= 3)
    const overlap = hayWords.filter(hw =>
      needleWords.some(nw => nw === hw || nw.includes(hw) || hw.includes(nw)),
    ).length
    return { name, overlap }
  }).sort((a, b) => b.overlap - a.overlap)

  const best = scored[0]
  if (best.overlap === 0) return null
  // Require the top score to be unambiguous (no tie at same overlap with a different name)
  const tied = scored.filter(s => s.overlap === best.overlap)
  if (tied.length > 1) {
    // Multiple equally-plausible matches — not safe to auto-correct
    return { name: best.name, confidence: 'low' }
  }
  return { name: best.name, confidence: best.overlap >= 2 ? 'high' : 'low' }
}

// ── Mention parsing ───────────────────────────────────────────────────────────

/** Extract @Name tokens from a message. */
export function parseMentions(content: string): string[] {
  return (content.match(/@([\w-]+)/g) ?? []).map((m: any) => m.slice(1))
}

// ── Sidecar error mapping ─────────────────────────────────────────────────────

function mapClaudeError(raw: string): string {
  const lower = raw.toLowerCase()
  if (lower.includes('auth') || lower.includes('token') || lower.includes('401') || lower.includes('invalid api')) return 'authentication issue'
  if (lower.includes('credit') || lower.includes('quota') || lower.includes('usage limit')) return 'out of credits'
  if (lower.includes('enoent') || lower.includes('not found') || lower.includes('command failed')) return 'claude binary not installed'
  return 'service error'
}

// ── LLM call helpers ──────────────────────────────────────────────────────────

type HistoryEntry = { name: string; content: string; isSelf: boolean }
type ChatMsg = { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * Build the system prompt with a hard identity constraint at the very top.
 * The constraint must come FIRST so the model cannot ignore it.
 * otherParticipants lists the names of other agents/users in the room so the
 * model knows who it can @mention to continue the conversation.
 */
const LOCAL_MODEL_PLAN_FIRST = `

## Tool Use Discipline

Before calling any tool, check: do you already have this information from an earlier result in this conversation? If yes, use it — do not re-fetch.

When you do call tools:
1. State what you know and what you still need
2. Call one tool, read the result, then decide the next step
3. After gathering what you need, ACT — write the manifest, apply the change, or give your answer

When stuck: write what you know, what's blocking you, and ask the user — do not call more tools hoping for a better result.
Call list_tools(category) to discover what tools are available in a category.

## Critical Tool Call Rules

- **NEVER write a tool name or XML function tag in your text reply.** You MUST use the JSON tool_calls mechanism. Any tool name written as prose (e.g. "kubectl_get_pods") or XML (e.g. \`<function=kubectl_get>\`) will be ignored and treated as a hallucination.
- **Do NOT call tools in response to conversational messages**, greetings, or acknowledgements ("hello", "yes", "thanks", "it worked"). Only call tools when you need real data to complete a concrete task. If the message is conversational, reply in text only.
- **Do NOT repeat a tool call** you already made with the same arguments in this session. Cached results will be returned automatically — do not re-fetch unless explicitly asked.`

/**
 * Build a compact gateway tool category summary for injection into system prompts.
 * Shows category names and counts only — agents call list_tools(category) to drill in.
 */
function buildGatewayCategorySummary(gatewayTools: GatewayTool[]): string {
  if (gatewayTools.length === 0) return ''
  const byCategory = new Map<string, number>()
  for (const t of gatewayTools) {
    const cat = t.category ?? 'general'
    byCategory.set(cat, (byCategory.get(cat) ?? 0) + 1)
  }
  const lines = ['\n\n## Gateway Tool Categories', 'Use list_tools(category) to see tool names in any category.']
  for (const [cat, count] of byCategory) {
    lines.push(`- **${cat}** (${count} tools)`)
  }
  return lines.join('\n')
}

function buildSystemPrompt(
  agentName: string,
  agentBasePrompt: string,
  otherParticipants: string[],
  hasTools: boolean | 'legacy' | 'mcp' = false,
  /** Compact category summary built from gateway tools — injected when tools are enabled */
  gatewayCategorySummary = '',
  /** Active room goal — when set, agent must respond with progress rather than going SILENT */
  activeGoal?: string,
): string {
  const othersLine = otherParticipants.length > 0
    ? `Other participants in this chat: ${otherParticipants.join(', ')}`
    : 'You are the only agent in this chat.'
  const mentionHint = otherParticipants.length > 0
    ? `To address or continue the conversation with another participant, use @TheirName in your reply (e.g. "@${otherParticipants[0]} what do you think?"). This will notify them and invite their response.`
    : ''
  const toolAddendum =
    hasTools === 'mcp'              ? '\n\n## ORION Tools\nYou have ORION management tools available via MCP. Use them — do not describe hypothetical actions when you can call a tool to get real data.' :
    hasTools === 'legacy' || hasTools === true ? TOOLS_SYSTEM_ADDENDUM :
    ''
  const planFirst = LOCAL_MODEL_PLAN_FIRST
  const silentRule = activeGoal
    ? `7. There is an ACTIVE GOAL in this room (see below). You MUST respond with progress or a status update. Do NOT reply SILENT while a goal is active.`
    : `7. If the conversation has naturally concluded or you have nothing meaningful to add, reply with exactly the single word: SILENT`
  const goalBlock = activeGoal
    ? `\n\n## Active Goal\n${activeGoal}\nYou must keep working toward this goal and report progress. Only stop when the goal is explicitly marked complete.`
    : ''
  return `IMPORTANT — YOUR ROLE:
You are ${agentName}. You are ONE participant in a group chat.
${othersLine}

Rules you must follow without exception:
1. Write ONE short reply as yourself only.
2. Do NOT write responses, speech, or dialogue for any other participant.
3. Do NOT use speaker labels like "${agentName}:" or any name prefix in your reply.
4. Do NOT write scripts, screenplays, or simulated multi-turn exchanges.
5. Do NOT invent what other participants might say next.
6. ${mentionHint}
${silentRule}

---
${agentBasePrompt}${toolAddendum}${gatewayCategorySummary}${planFirst}${goalBlock}`
}

/**
 * Convert structured history + latest message into a proper messages array.
 * Prior messages FROM this agent → role: "assistant"
 * All other messages → role: "user" (with speaker name prefix so the model knows who said it)
 */
function buildChatMessages(history: HistoryEntry[], latestMessage: string): ChatMsg[] {
  const messages: ChatMsg[] = []
  for (const entry of history) {
    if (entry.isSelf) {
      messages.push({ role: 'assistant', content: entry.content })
    } else {
      messages.push({ role: 'user', content: `${entry.name}: ${entry.content}` })
    }
  }
  messages.push({ role: 'user', content: latestMessage })
  return messages
}

/** Claude Code SDK — OAuth credentials, routed through orion-claude sidecar.
 *  When agentId + roomId are supplied, the sidecar writes a per-request .mcp.json
 *  so Claude can call ORION tools natively via MCP instead of going around the system. */
/** @internal exported for the engine characterization tests */
export async function callClaude(
  agentName: string,
  agentBasePrompt: string,
  otherParticipants: string[],
  history: HistoryEntry[],
  latestMessage: string,
  modelId?: string,
  hasTools = false,
  agentId?: string,
  roomId?: string,
  activeGoal?: string,
  allowedTools?: Set<string>,
): Promise<{ text: string | null; error?: string; inputTokens: number; outputTokens: number }> {
  // Always enable MCP when in a room context — Claude should have the same tool access
  // as OpenAI-compatible agents. maxTurns controls depth; hasTools controls prompt framing.
  const useMcp = !!agentId && !!roomId
  const toolMode: false | 'legacy' | 'mcp' = useMcp ? 'mcp' : hasTools ? 'legacy' : false
  const sys = buildSystemPrompt(agentName, agentBasePrompt, otherParticipants, toolMode, '', activeGoal)
  const request = {
    system: sys,
    messages: [
      ...history.map(e => ({ role: e.isSelf ? 'assistant' : 'user', content: e.content, name: e.name })),
      { role: 'user', content: latestMessage },
    ],
    transcript: 'room' as const,
    // MCP context: always enabled in rooms so Claude has the same tools as other agents.
    // maxTurns = maxToolRounds + 1 (the +1 guarantees a final response turn even if all tool rounds are used).
    // The OpenAI-compat path enforces this via a forced final call; the Claude/MCP path relies on maxTurns headroom.
    ...(useMcp ? { agentId, roomId, maxTurns: hasTools ? 6 : 3 } : { maxTurns: 1 }),
    ...(modelId ? { model: modelId } : {}),
    // An agent with a tool list gets no CLI built-ins; /api/mcp limits its ORION tools.
    ...(allowedTools && { allowedTools: [] }),
  }
  // A useMcp session runs tool calls (including writes) server-side inside
  // the sidecar before returning — it is not safe to retry wholesale like
  // the OpenAI-compat tool loop below (which mutates a local `messages`
  // array we can see). If a useMcp call fails after already executing some
  // tools server-side, retrying from scratch resubmits the original
  // history/latestMessage with no visibility into what already ran,
  // risking a double-executed write. Retry is scoped to plain-completion
  // (non-MCP) calls only, where a failed attempt provably did no work.
  let r: SidecarCollectResult | null = null
  let networkError: string | null = null
  const maxAttempts = useMcp ? 1 : LLM_RETRY_MAX_ATTEMPTS
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    networkError = null
    try {
      // MCP tool calls can take longer — allow 5 min for tool-using sessions
      r = await sidecarCollect(request, { timeoutMs: useMcp ? 300_000 : 120_000 })
    } catch (e) {
      networkError = e instanceof Error ? e.message : String(e)
      r = null
    }
    // Thrown exception (no response at all) is always retryable. A response
    // with ok:false and a real HTTP status is retryable only on 5xx. A
    // response with ok:false and no status is a sidecar-reported
    // application error (claude-sidecar.ts: `if (data.error) return { ok:
    // false, error }`) — deterministic, not transient, never retried.
    const retryable = r ? (!r.ok && r.status !== undefined && isRetryableProviderStatus(r.status)) : true
    if ((r && r.ok) || !retryable || attempt === maxAttempts) break
    const delay = llmRetryDelayMs(attempt)
    const failureDesc = networkError ?? (r && !r.ok ? `HTTP ${r.status}` : 'unknown error')
    console.warn(`[room-agents] orion-claude attempt ${attempt} failed (${failureDesc}) — retrying in ${delay}ms`)
    await sleep(delay)
  }
  if (!r) {
    console.error(`[room-agents] orion-claude fetch failed after ${LLM_RETRY_MAX_ATTEMPTS} attempts: ${networkError}`)
    return { text: null, error: 'service unreachable', inputTokens: 0, outputTokens: 0 }
  }
  if (!r.ok) {
    if (r.status !== undefined) {
      console.error(`[room-agents] orion-claude /run/collect HTTP ${r.status}: ${r.error.slice(0, 400)}`)
      return { text: null, error: mapClaudeError(r.error || `HTTP ${r.status}`), inputTokens: 0, outputTokens: 0 }
    }
    console.error(`[room-agents] orion-claude error: ${r.error.slice(0, 400)}`)
    return { text: null, error: mapClaudeError(r.error), inputTokens: 0, outputTokens: 0 }
  }
  const text = r.text.trim() || null
  if (!text) console.warn('[room-agents] orion-claude returned empty text')
  // Use reported usage when the sidecar provides it, otherwise a length-based
  // estimate. Without this, tokensUsed stays 0 for native-Claude agents and
  // compaction (gated on tokensUsed > 0) never fires for them.
  const inputTokens  = r.usage.inputTokens  ?? estimateTokens(sys + renderLegacyPrompt(request))
  const outputTokens = r.usage.outputTokens ?? (text ? estimateTokens(text) : 0)
  return { text, inputTokens, outputTokens }
}

type OpenAICallResult = { reply: string | null; tokensUsed: number; contextLimit: number; inputTokens: number; outputTokens: number }

// ── Tool result cache ─────────────────────────────────────────────────────────

/**
 * Per-call tool result cache with TTL.
 * Prevents the model from re-fetching identical data within a single response session.
 *
 * TTL by category:
 *   kubectl_* (get, logs, pods)  — 30s  cluster state changes fast during deploys
 *   gitops_ls / gitops_read      — 60s  changes only on PR merge
 *   orion_get_environment        — 120s static config, rarely changes mid-session
 *   get_deployment_template      — ∞    templates are static, cache for full session
 *   write ops (propose, write)   — no cache, always execute
 */
const TOOL_CACHE_TTLS: Record<string, number> = {
  kubectl_get:          30_000,
  kubectl_get_pods:     30_000,
  kubectl_logs:         30_000,
  gitops_ls:            60_000,
  gitops_read:          60_000,
  orion_get_environment: 120_000,
  get_deployment_template: Infinity,
  list_tools:           Infinity,
}

/** Tools that are write operations — never cache, always execute */
const NO_CACHE_TOOLS = new Set([
  'gitops_propose', 'knowledge_write', 'propose_tool',
  'orion_create_agent', 'orion_update_agent', 'orion_archive_agent',
])

interface CacheEntry { result: string; expiresAt: number }

function makeToolCacheKey(name: string, args: Record<string, unknown>): string {
  return `${name}::${JSON.stringify(args, Object.keys(args).sort())}`
}

/**
 * Patterns that indicate the model wrote a tool call as prose instead of using
 * the JSON tool_calls mechanism. These replies must be discarded and the model
 * prompted to produce a real text response.
 */
const FAKE_TOOL_CALL_PATTERNS = [
  /^[a-z][a-z0-9]*(?:_[a-z0-9]+){1,4}$/,           // bare snake_case tool name only
  /<function\s*=\s*\w+/i,                             // <function=kubectl_get> XML style
  /<tool_call>/i,                                     // <tool_call> XML block
  /^\s*\{?\s*"?function"?\s*:/i,                      // JSON function object as text
]

function isFakeToolCall(text: string): boolean {
  const t = text.trim()
  if (t.length > 200) return false  // real replies are longer
  return FAKE_TOOL_CALL_PATTERNS.some(p => p.test(t))
}

function parseToolArgs(argsRaw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(argsRaw)
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** OpenAI-compatible /v1/chat/completions endpoint — supports tool calling */
/** @internal exported for the engine characterization tests */
export async function callOpenAIChat(
  agentName: string,
  agentBasePrompt: string,
  otherParticipants: string[],
  history: HistoryEntry[],
  latestMessage: string,
  model: string,
  baseUrl: string,
  apiKey?: string | null,
  // NOTE: no userId field here by design — a room-agent turn is an autonomous
  // agent participating in a (possibly multi-human) chat room, not a single
  // human's request. Every executeRegisteredTool call below therefore omits
  // ctx.userId, matching hybridSearch/ownerFilterSql's documented "agent-driven
  // call = trusted/unscoped" semantics. Do not thread a human userId through
  // here — there isn't a single correct one to pick.
  toolContext?: { roomId: string; agentId: string; llm: string; allowedTools?: Set<string> },
  gateway?: AgentGateway | null,
  gatewayTools?: GatewayTool[],
  activeGoal?: string,
): Promise<OpenAICallResult> {
  const hasTools = !!toolContext
  const gatewayCategorySummary = gatewayTools
    ? buildGatewayCategorySummary(gatewayTools.filter(t => !toolContext?.allowedTools || toolContext.allowedTools.has(t.name)))
    : ''
  const sys = buildSystemPrompt(agentName, agentBasePrompt, otherParticipants, hasTools, gatewayCategorySummary, activeGoal)

  // Discover context window size for this endpoint (cached after first call)
  const contextLimit = await getModelContextLimit(baseUrl)

  const messages: EngineMessage[] = [{ role: 'system', content: sys }, ...buildChatMessages(history, latestMessage)]

  // Registry tools — chat/both tools plus room-only tools (room-tools.ts). The
  // registry is the single source of truth: every ORION tool call goes through
  // checkToolPermission + executeRegisteredTool below.
  const registryTools = await buildRoomToolSchemas()
  const registryToolNames: Set<string> = new Set(registryTools.map(t => t.function.name))

  // Registry + gateway tools, narrowed to the agent's allowlist when it has one
  // (agents like Warden ship with a narrow whitelist via contextConfig.allowedTools;
  // an empty whitelist means tools off).
  const allowedTools = toolContext?.allowedTools
  const merged: ToolSpec[] = hasTools
    ? [
        ...registryTools.map(t => ({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })),
        ...(gatewayTools ?? []).map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema })),
      ]
    : []
  const tools = allowedTools ? merged.filter(t => allowedTools.has(t.name)) : merged

  // Gateway tool names — used to distinguish known gateway tools from hallucinated names.
  // Without this set, any hallucinated name silently falls through to the gateway client
  // and produces an opaque error instead of a useful "tool not found" message.
  const gatewayToolNames: Set<string> = new Set(gatewayTools?.map(t => t.name) ?? [])
  const allKnownToolNames: string[] = [...registryToolNames, ...gatewayToolNames]

  // Single guarded path for ORION registry tools: permission check, then execute
  // with a full ToolExecutionContext (agent + room + gateway), then audit.
  const runRegistryTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const perm = await checkToolPermission(name, toolContext?.agentId ?? null, null)
    if (!perm.allowed) {
      if (toolContext?.agentId) auditToolCall({ toolName: name, args, agentId: toolContext.agentId, agentName, outcome: 'denied' })
      const hint = isOutsideListReason(perm.reason) ? '' : '. An admin can grant access under Admin → Agents → Tool Permissions.'
      return `Permission denied: ${perm.reason ?? `tool '${name}' is not permitted for this agent`}${hint}`
    }
    const out = await executeRegisteredTool(name, args, {
      agentId: toolContext!.agentId,
      roomId:  toolContext!.roomId,
      prisma,
      gateway: gateway ? {
        executeTool: (n, a) => gateway.client.executeTool(n, a),
        listTools:   () => gateway.client.listTools(),
      } : undefined,
    })
    if (toolContext?.agentId) auditToolCall({ toolName: name, args, agentId: toolContext.agentId, agentName, outcome: 'executed' })
    return out
  }

  // Gateway tools follow the same rule as task agents: active agent + admin
  // grant (tool-permissions.ts), and arguments valid against the gateway schema.
  // Previously room agents ran any gateway tool with no permission check.
  const gatewaySchemas = new Map<string, unknown>((gatewayTools ?? []).map(t => [t.name, t.inputSchema]))
  const runGatewayTool = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const perm = await checkToolPermission(name, toolContext?.agentId ?? null, gateway?.environmentId ?? null)
    if (!perm.allowed) {
      if (toolContext?.agentId) auditToolCall({ toolName: name, args, agentId: toolContext.agentId, agentName, outcome: 'denied' })
      return `Permission denied: ${perm.reason ?? `tool '${name}' is not permitted for this agent`}`
    }
    const validation = validateArgsAgainstSchema(gatewaySchemas.get(name), args)
    if (!validation.valid) {
      return `Tool validation failed for ${name}: ${validation.errors.join(', ')}. Check the tool schema and retry with correct arguments.`
    }
    const out = await gateway!.client.executeTool(name, args)
    if (toolContext?.agentId) auditToolCall({ toolName: name, args, agentId: toolContext.agentId, agentName, outcome: 'executed' })
    return out
  }

  // Per-session tool result cache — keyed by (toolName, args), evicted by TTL
  const toolCache = new Map<string, CacheEntry>()

  /** One tool call: cache → allowlist → registry / gateway / fuzzy name correction; persisted + published. */
  const runRoomTool = async (call: ToolCallRequest): Promise<string> => {
    const args = parseToolArgs(call.argsRaw)
    let result: string
    const cacheKey = makeToolCacheKey(call.name, args)
    const ttl = TOOL_CACHE_TTLS[call.name]
    const cached = !NO_CACHE_TOOLS.has(call.name) && ttl !== undefined ? toolCache.get(cacheKey) : undefined

    if (cached && Date.now() < cached.expiresAt) {
      console.log(`[room-agents] ${agentName} tool cache hit: ${call.name} (expires in ${Math.round((cached.expiresAt - Date.now()) / 1000)}s)`)
      result = `[Cached result — fetched earlier this session]\n${cached.result}`
    } else {
      console.log(`[room-agents] ${agentName} calling tool: ${call.name}`, args)

      // The allowlist is enforced at dispatch too, not only in the advertised
      // tool list — a jailbroken model may emit a name outside it.
      if (allowedTools && !allowedTools.has(call.name)) {
        result = `Permission denied: ${outsideListReason(call.name, agentName)}`
        if (toolContext?.agentId) auditToolCall({ toolName: call.name, args, agentId: toolContext.agentId, agentName, outcome: 'denied' })
      } else if (registryToolNames.has(call.name)) {
        result = await runRegistryTool(call.name, args)
      } else if (gateway && gatewayToolNames.has(call.name)) {
        result = await runGatewayTool(call.name, args)
      } else {
        // Hallucinated or unknown tool name — attempt fuzzy resolution before giving up.
        const resolved = resolveToolName(call.name, allKnownToolNames)
        if (resolved?.confidence === 'high') {
          console.warn(`[room-agents] ${agentName}: auto-correcting hallucinated tool "${call.name}" → "${resolved.name}"`)
          if (allowedTools && !allowedTools.has(resolved.name)) {
            // The per-agent allowlist applies to auto-corrected names too
            result = `Permission denied: ${outsideListReason(resolved.name, agentName)}`
          } else if (registryToolNames.has(resolved.name)) {
            // Word-overlap matching has no notion of which tool mutates state — only
            // auto-execute a fuzzy match when the resolved tool is read-only. A
            // hallucinated name landing on a real write/destructive tool must be
            // confirmed by the model calling it explicitly, not silently executed.
            const tier = getToolDefinition(resolved.name)?.tier
            if (tier !== 'read') {
              result = `[Auto-corrected "${call.name}" → "${resolved.name}" but did not execute: that tool is tier="${tier ?? 'unknown'}" — ` +
                `write/destructive tools are never auto-executed on a fuzzy name match. Call "${resolved.name}" explicitly if that's what you meant.]`
            } else {
              // Same guarded path as a direct call — fuzzy resolution must not bypass it
              result = await runRegistryTool(resolved.name, args)
            }
          } else if (gateway && gatewayToolNames.has(resolved.name)) {
            // Gateway tools carry no tier metadata at this layer (listTools() returns
            // name/description/category/inputSchema only) — the read/write gate above
            // can't be applied here. Known residual gap, not closed by this change.
            result = await runGatewayTool(resolved.name, args)
          } else {
            result = `[Auto-corrected "${call.name}" → "${resolved.name}" but still could not execute]`
          }
          result = `[Note: corrected "${call.name}" → "${resolved.name}"]\n${result}`
        } else {
          // Can't resolve — return the full tool list so the model can self-correct
          // A listed agent is shown only what it was offered, not the whole catalog.
          const toolList = allowedTools
            ? tools.map(t => `- ${t.name}: ${t.description}`).join('\n')
            : await executeRegisteredTool('list_tools', {}, { agentId: toolContext!.agentId, prisma, gateway: undefined }).catch(() => '')
          const suggestion = resolved ? ` Did you mean "${resolved.name}"?` : ''
          result = `Error: tool "${call.name}" does not exist.${suggestion} Use the exact name from the list below — never guess.\n\n${toolList}`
        }
      }

      if (ttl !== undefined && !NO_CACHE_TOOLS.has(call.name)) {
        toolCache.set(cacheKey, { result, expiresAt: isFinite(ttl) ? Date.now() + ttl : Infinity })
      }
    }

    console.log(`[room-agents] tool result: ${result}`)

    // Save as a structured tool_call message and publish via SSE so it appears in real time
    const safeOutput = redactSecrets(result)
    const attachments = { tool: call.name, input: call.argsRaw, output: safeOutput.slice(0, 2000) }
    const toolMsg = await prisma.chatMessage.create({
      data: { roomId: toolContext!.roomId, agentId: toolContext!.agentId, senderType: 'tool_call', content: call.name, attachments },
    }).catch(() => null)
    if (toolMsg) {
      await publishChatMessage(toolContext!.roomId, {
        id:          toolMsg.id,
        senderType:  'tool_call',
        content:     call.name,
        attachments,
        sender:      { type: 'agent', id: toolContext!.agentId, name: agentName },
        createdAt:   toolMsg.createdAt instanceof Date ? toolMsg.createdAt.toISOString() : toolMsg.createdAt,
      })
    }
    return result
  }

  // Qwen3 models generate <think>…</think> tokens by default in Ollama. These thinking
  // tokens interfere with structured tool_calls output — the model occasionally narrates
  // the tool call as prose instead of emitting a proper tool_calls JSON block. Disabling
  // thinking mode via think:false fixes the inconsistency without removing reasoning ability.
  const extraBody = /qwen3/i.test(model) ? { think: false } : undefined
  const providerFor = (withTools: boolean) => createOpenAIProvider({
    url: `${baseUrl}/v1/chat/completions`,
    apiKey,
    model,
    stream: false,
    timeoutMs: 120_000,
    extraBody,
    sendEmptyTools: withTools,
  })

  const maxToolRoundsSetting = await prisma.systemSetting.findUnique({ where: { key: 'agent.chat.maxToolRounds' } })
  const MAX_TOOL_ROUNDS = parseInt(String(maxToolRoundsSetting?.value ?? '15'), 10) || 15
  // Per-run token cap: stop the tool loop (and force a final reply) once this
  // turn's cumulative spend passes agent.run.maxTokens.
  const cap = new RunTokenCap(await getRunTokenCap())
  const usage: LoopUsage = { inputTokens: 0, outputTokens: 0, reported: false }
  const result = (reply: string | null): OpenAICallResult =>
    ({ reply, tokensUsed: usage.lastInputTokens ?? 0, contextLimit, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens })

  let endReason: LoopEndReason = 'max_turns'
  let lastProviderError: ProviderHttpError | null = null
  for (let attempt = 1; attempt <= LLM_RETRY_MAX_ATTEMPTS; attempt++) {
    lastProviderError = null
    try {
      for await (const ev of runToolLoop({
        provider: providerFor(hasTools),
        messages,
        tools,
        maxTurns: MAX_TOOL_ROUNDS,
        usage,
        assistantContent: t => t,
        toolMessageName: true,
        toolCallsRequireFinishReason: true,
        runCap: {
          cap,
          after: (r, msgs) => (r.usage?.inputTokens ?? estimateTokens(JSON.stringify(msgs))) + (r.usage?.outputTokens ?? 0),
        },
        hooks: {
          runTool: call => runRoomTool(call),
          reviewFinal: text => {
            const replyText = text?.trim() || null
            if (!replyText || !isFakeToolCall(replyText)) return null
            // The model wrote a tool call as prose instead of using tool_calls
            console.warn(`[room-agents] ${agentName}: detected fake tool call in text reply: "${replyText}" — injecting correction`)
            return {
              assistant: replyText,
              user: `Your last reply looked like a tool call written as plain text ("${replyText}"). ` +
                `Do NOT write tool names in your reply text. ` +
                `Use the JSON tool_calls mechanism to call tools, or write a real text reply if you have an answer.`,
            }
          },
        },
      })) {
        if (ev.type !== 'end') continue
        if (ev.reason === 'final') return result(ev.empty ? null : ev.finalText?.trim() || null)
        endReason = ev.reason
        if (endReason === 'cap') console.warn(`[room-agents] ${agentName}: ${cap.message}`)
      }
      break
    } catch (e) {
      if (!(e instanceof ProviderHttpError)) throw e
      lastProviderError = e
      if (!isRetryableProviderStatus(e.status) || attempt === LLM_RETRY_MAX_ATTEMPTS) break
      const delay = llmRetryDelayMs(attempt)
      console.warn(`[room-agents] ${agentName}: OpenAI-compat ${baseUrl} HTTP ${e.status} on attempt ${attempt} — retrying in ${delay}ms`)
      await sleep(delay)
    }
  }
  if (lastProviderError) {
    console.error(`[room-agents] OpenAI-compat ${baseUrl} returned HTTP ${lastProviderError.status} after ${LLM_RETRY_MAX_ATTEMPTS} attempt(s)`)
    return result(null)
  }

  // Tool rounds exhausted — force one final response turn with no tools available
  // so the agent always replies with what it learned, never silently disappears.
  console.warn(`[room-agents] ${agentName} hit ${endReason === 'cap' ? 'the run token cap' : 'MAX_TOOL_ROUNDS'} — forcing final response turn`)
  let finalReply: string | null = null
  for (let attempt = 1; attempt <= LLM_RETRY_MAX_ATTEMPTS; attempt++) {
    try {
      for await (const ev of providerFor(false).turn({ messages, tools: [] })) {
        if (ev.type !== 'end') continue
        const u = ev.result.usage
        if (u) {
          usage.lastInputTokens = u.inputTokens
          usage.inputTokens += u.inputTokens
          usage.outputTokens += u.outputTokens
        }
        finalReply = ev.result.text?.trim() || null
      }
      break
    } catch (e) {
      // Only a provider HTTP failure is worth retrying here — match the
      // original behavior for any other exception (immediate give-up).
      if (!(e instanceof ProviderHttpError)) return result(null)
      if (!isRetryableProviderStatus(e.status) || attempt === LLM_RETRY_MAX_ATTEMPTS) return result(null)
      const delay = llmRetryDelayMs(attempt)
      console.warn(`[room-agents] ${agentName}: forced final turn failed on attempt ${attempt} — retrying in ${delay}ms`)
      await sleep(delay)
    }
  }
  // Prepend a visible notice so the user knows the agent was cut off mid-work.
  const cutoffNotice = `> ⚠️ **Tool round limit reached** (${MAX_TOOL_ROUNDS} rounds). The agent was cut off before completing all steps. Summary of progress so far:\n\n`
  return result(finalReply ? cutoffNotice + finalReply : finalReply)
}

/** Resolve a fallback Ollama base URL from configured ExternalModels */
async function resolveOllamaBaseUrl(): Promise<string> {
  const m = await prisma.externalModel.findFirst({
    where: { provider: 'ollama', enabled: true },
    select: { baseUrl: true },
  })
  return m?.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://localhost:11434'
}

/**
 * Resolve the context window size for a given agent LLM string.
 * Each model type is keyed independently so models sharing a base URL don't affect each other.
 *   claude / claude:<model>   → known static limits (all modern Claude models = 200K)
 *   ext:<id>                  → ExternalModel.contextSize override, else /props discovery keyed by ext:<id>
 *   ollama:<model>            → /props discovery keyed by Ollama base URL
 */
async function resolveAgentContextLimit(llm: string): Promise<number> {
  if (llm === 'claude' || llm.startsWith('claude:')) {
    const modelId = llm.startsWith('claude:') ? llm.slice('claude:'.length) : await resolveModel('room')
    return getClaudeContextLimit(modelId)
  }

  if (llm.startsWith('ext:')) {
    const extId = llm.slice('ext:'.length)
    try {
      const model = await prisma.externalModel.findUnique({
        where: { id: extId },
        select: { contextSize: true, baseUrl: true },
      })
      if (model?.contextSize && model.contextSize > 0) return model.contextSize
      if (model?.baseUrl) return getModelContextLimit(model.baseUrl, `ext:${extId}`)
    } catch { /* ignore */ }
    return 8192
  }

  if (llm.startsWith('ollama:')) {
    const baseUrl = await resolveOllamaBaseUrl()
    return getModelContextLimit(baseUrl)
  }

  return 0
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Safety guard: if this many agent messages have been saved in the last minute
 * for a room, stop chaining to prevent a runaway loop.
 */
const MAX_AGENT_MESSAGES_PER_MINUTE = 40
/** Maximum agent→agent chain hops per human message to prevent infinite loops. */
const MAX_CHAIN_DEPTH = 4

/**
 * Trigger agent replies for a chat room message (fire-and-forget from POST handler).
 *
 * Routing:
 * - @mention present → only mentioned agents reply
 * - No @mention      → all agent members reply
 *
 * After each round, chaining continues ONLY on explicit @mentions (bare name
 * references are ignored — they cause false-positive loops). It stops when:
 *   1. No @mention appears in the last reply (natural end of conversation), or
 *   2. An agent replies with the single word SILENT, or
 *   3. The room has exceeded MAX_AGENT_MESSAGES_PER_MINUTE (rate-limit guard), or
 *   4. Chain depth exceeds MAX_CHAIN_DEPTH (loop guard).
 */
export async function triggerRoomAgentReplies(
  roomId: string,
  triggerContent: string,
  chainDepth = 0,
): Promise<void> {
  // Chain depth guard — stop before agents can loop indefinitely.
  // MAX_CHAIN_DEPTH=4 is documented as "max 4 hops"; chainDepth starts at 0 and
  // increments once per chained call, so depth values 0..3 are the 4 permitted
  // hops and depth 4 must be rejected (>= not >, which previously allowed a 5th).
  if (chainDepth >= MAX_CHAIN_DEPTH) {
    console.warn(`[room-agents] room ${roomId} hit MAX_CHAIN_DEPTH (${MAX_CHAIN_DEPTH}) — stopping chain`)
    return
  }

  // Runaway loop guard — atomic Redis-backed sliding window counter shared across
  // concurrent invocations of this function for the same room. A plain read-then-write
  // count (prisma.chatMessage.count followed later by more writes) lets N concurrent
  // trigger chains each observe "under the limit" and collectively blow past it once
  // all their writes land. rateLimitRedis's Lua script does the check-and-increment
  // atomically (falls back to an in-memory limiter if Redis is unavailable).
  const roomRateLimit = await rateLimitRedis(`room-agent-replies:${roomId}`, MAX_AGENT_MESSAGES_PER_MINUTE, 60_000)
  if (!roomRateLimit.allowed) {
    console.warn(`[room-agents] room ${roomId} hit rate limit (${MAX_AGENT_MESSAGES_PER_MINUTE}/min) — stopping chain`)
    return
  }
  const room = await prisma.chatRoom.findUnique({
    where: { id: roomId },
    include: {
      members: {
        where: { agentId: { not: null } },
        include: { agent: true },
      },
    },
  })

  const memberRecords = (room?.members ?? [])
    .filter((m: any) => m.agent && (m.agent.metadata as Record<string, unknown> | null)?.archived !== true)
  const agentMembers = memberRecords.map((m: any) => m.agent!)
  if (agentMembers.length === 0) return

  // ── Ring Leader routing ──────────────────────────────────────────────────────
  // If the room has a ring leader configured and no @mention targets specific agents,
  // only the ring leader auto-replies. The ring leader then decides whether to
  // delegate to specialists or answer directly.
  const roomMeta = (room?.metadata ?? {}) as Record<string, unknown>
  const ringLeaderId = roomMeta?.ringLeaderAgentId as string | undefined
  const activeGoalRecord = await prisma.roomGoal.findFirst({
    where: { roomId, status: 'active' },
    orderBy: { createdAt: 'desc' },
  })
  const activeGoal = activeGoalRecord?.text
  const mentionedNames  = parseMentions(triggerContent)
  const isEveryone      = mentionedNames.some(n => n.toLowerCase() === 'everyone')
  const isDirect        = agentMembers.length === 1  // 1-on-1 room — always reply
  const hasSpecificMention = mentionedNames.length > 0 && !isEveryone

  let triggeredAgents: typeof agentMembers

  // @everyone bypasses ring leader — targets all agents
  if (isEveryone) {
    triggeredAgents = agentMembers
  } else if (!hasSpecificMention && ringLeaderId) {
    // Ring leader mode — only the ring leader responds to non-mentioned messages
    const ringLeader = agentMembers.find((a: any) => a.id === ringLeaderId)
    triggeredAgents = ringLeader ? [ringLeader] : agentMembers.filter((a: any) => {
      const cc = ((a.metadata ?? {}) as Record<string, unknown>).contextConfig as Record<string, unknown> | undefined
      return !cc?.watchPrompt
    })
  } else if (hasSpecificMention) {
    // @AgentName pings specific agents — always deliver, bypassing ring leader
    triggeredAgents = agentMembers.filter((a: any) =>
      mentionedNames.some(n => a.name.toLowerCase() === n.toLowerCase()),
    )
  } else if (isDirect) {
    triggeredAgents = agentMembers
  } else {
    // No explicit ring leader set — fall back to role='lead' (first agent added to room).
    // This handles rooms created before ringLeaderAgentId was wired up.
    const leadAgents = agentMembers.filter((a: any) => {
      const member = memberRecords.find((m: any) => m.agentId === a.id)
      return member?.role === 'lead'
    })
    triggeredAgents = leadAgents.length > 0 ? leadAgents : agentMembers.filter((a: any) => {
      const cc = ((a.metadata ?? {}) as Record<string, unknown>).contextConfig as Record<string, unknown> | undefined
      return !cc?.watchPrompt
    })
  }

  if (triggeredAgents.length === 0) return

  // Pre-fetch specialists list (for ring leader prompt)
  const specialists = await prisma.agentProfile.findMany({
    select: { agentId: true, domain: true, description: true, tags: true, confidence: true, agent: { select: { name: true } } },
  })

  // Build ring leader context: specialists list + load ring-leader template
  let ringLeaderContext = ''
  if (ringLeaderId && specialists.length > 0) {
    const specialistLines = specialists.map(s =>
      `  • ${s.agent.name} (${s.domain}) — ${s.description}${s.tags.length ? ` [${s.tags.join(', ')}]` : ''}`,
    )
    ringLeaderContext = `## Specialist Agents Available to You\n\nYou can delegate work to these specialist agents:\n\n${specialistLines.join('\n')}\n\nIf a question falls outside your expertise, delegate it using the \`delegate\` tool.`

    try {
      const ringLeaderTemplate = await getPrompt('system.ring-leader')
      // Inject the specialists section
      ringLeaderContext = ringLeaderTemplate.replace(
        /## Specialist Agents Available to You\s*\n\nYou can delegate work to these specialist agents:\s*\n\n.*?(?=\n\n## How to Delegate)/s,
        `## Specialist Agents Available to You\n\nYou can delegate work to these specialist agents:\n\n${specialistLines.join('\n')}\n\n`,
      )
    } catch { /* template not available — use built specialist lines */ }
  } else if (ringLeaderId) {
    ringLeaderContext = `\n\nNo specialist agents are currently registered. Handle all questions yourself without delegation.`
  }

  // ── Pre-loop context setup ────────────────────────────────────────────────────
  // Find the last compaction boundary and read settings once — shared across all agents.
  const lastCompaction = await prisma.chatMessage.findFirst({
    where: { roomId, senderType: 'compaction' },
    orderBy: { createdAt: 'desc' },
  })
  // Safety cap for the DB query — compaction is the real context limit, not message count.
  // At ~200-500 tokens/message and a 256K context window, compaction fires well before 1000 messages.
  const histTake = 1000

  // Track token count across agents in this turn; start from room's stored value
  let currentTokenCount = room?.tokenCount ?? 0
  const roomTokenLimit: number | null = room?.tokenLimit ?? null

  // Compute the effective context limit for this room: the smallest limit among all agents' models.
  // A per-room tokenLimit override takes full priority; otherwise use the model minimum.
  // Default model for agents without an explicit llm (SystemSetting model.role.room)
  const defaultRoomLlm = `claude:${await resolveModel('room')}`
  const agentLlms = triggeredAgents.map((a: any) => {
    const cc = ((a.metadata ?? {}) as Record<string, unknown>).contextConfig as Record<string, unknown> | undefined
    return (cc?.llm as string | undefined) ?? defaultRoomLlm
  })
  const agentContextLimits = await Promise.all(agentLlms.map(resolveAgentContextLimit))
  const validLimits = agentContextLimits.filter(l => l > 0)
  const minModelContextLimit = validLimits.length > 0 ? Math.min(...validLimits) : 0
  const roomEffectiveLimit = roomTokenLimit ?? minModelContextLimit

  // Once compaction fires for this room in this turn, skip token writes for subsequent agents
  // (their prompt_tokens reflect pre-compaction context and would re-trigger the threshold)
  let compactedThisTurn = false

  // Persist-default-limit is a one-time write per invocation. Tracked locally (rather than
  // re-checking the `room` object fetched once at function entry) so it only fires once even
  // though this flows through a loop over triggeredAgents that can run multiple iterations.
  let tokenLimitPersisted = room?.tokenLimit !== null

  let lastSavedReply: string | null = null

  // Shared across every agent replying in this room turn so that if two or
  // more agents end up matching skills against the exact same message text
  // (e.g. several agents processed before anyone actually replies, so
  // `latestTurn` hasn't changed yet), the embedding-provider call for that
  // text fires at most once instead of once per agent.
  const skillEmbedCache: SkillEmbedCache = new Map()

  for (const agent of triggeredAgents) {
    try {
      // Re-fetch history each iteration so each agent sees the previous agent's reply.
      // Start from the most recent compaction boundary if one exists — this keeps the
      // LLM context bounded and ensures the compaction summary is always included.
      const recentMessages = await prisma.chatMessage.findMany({
        where: {
          roomId,
          ...(lastCompaction ? { createdAt: { gte: lastCompaction.createdAt } } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: histTake,
        include: {
          agent: { select: { id: true, name: true } },
          user:  { select: { username: true, name: true } },
        },
      })
      recentMessages.reverse()

      // All messages except the very last are history context.
      // The very last message is what this agent is directly responding to.
      // Exclude system and tool_call messages from history. tool_call rows store
      // the bare tool name for SSE streaming; if they leak into history they appear
      // as assistant messages containing only a tool name string (e.g. "kubectl_get"),
      // which confuses the model and triggers the isFakeToolCall rejection path.
      const historyMsgs = recentMessages.slice(0, -1).filter(
        (m: any) => m.senderType !== 'system' && m.senderType !== 'tool_call'
      )
      const lastMsg     = recentMessages[recentMessages.length - 1]
      const lastSender  = lastMsg?.agent?.name ?? lastMsg?.user?.name ?? lastMsg?.user?.username ?? 'User'
      const latestTurn  = lastMsg ? `${lastSender}: ${lastMsg.content}` : triggerContent

      // Build structured history with isSelf flag so LLMs can use proper role assignments.
      // Compaction messages appear as [Summary] — they are the summarised prior context.
      const history: HistoryEntry[] = historyMsgs.map((m: any) => ({
        name:   m.senderType === 'compaction' ? '[Summary]' : (m.agent?.name ?? m.user?.name ?? m.user?.username ?? 'User'),
        content: m.content,
        isSelf: m.agentId === agent.id,
      }))

      const meta          = (agent.metadata ?? {}) as Record<string, unknown>
      const contextConfig = (meta.contextConfig ?? {}) as Record<string, unknown>
      const rawPrompt     = meta.systemPrompt as string | undefined
      const llm           = (contextConfig.llm as string | undefined) ?? defaultRoomLlm
      const toolsEnabled  = !!(contextConfig.tools)

      // Base persona description — identity constraint is added by buildSystemPrompt()
      let personaPrompt = rawPrompt
        ? `${agent.role ? `Role: ${agent.role}\n\n` : ''}${rawPrompt}`
        : `${agent.role ? `Role: ${agent.role}\n\n` : ''}${agent.description ?? ''}`

      // Ring Leader context injection — append before agentContext so it appears early
      if (agent.id === ringLeaderId && ringLeaderContext) {
        personaPrompt += ringLeaderContext
      }

      // Inject pre-fetched context (ORION snapshot + vector search) so agents arrive
      // pre-oriented and don't need to call orion_get_snapshot on every message.
      const [agentContext, agentLocalContext, roomLocalContext, skillEnvId] = await Promise.all([
        buildAgentContext(latestTurn),
        buildAgentLocalContext(agent.id),
        buildRoomLocalContext(roomId),
        resolveAgentPrimaryEnvironmentId(agent.id),
      ])
      // Auto-surface a matching saved skill (see skill-tools.ts) — same
      // trigger-pattern match claude.ts uses for direct AI chat, so a room
      // message matching a skill's trigger phrase gets its instructions
      // injected here too, not just in the /conversations chat path.
      const skillMatch = skillEnvId
        ? await matchAndInjectSkills(skillEnvId, latestTurn, 'room_match', roomId, skillEmbedCache).catch(() => ({ injected: '', skillName: null }))
        : { injected: '', skillName: null }
      const skillSection = skillMatch.injected
        ? `\n\n---\n## Matched Skill: ${skillMatch.skillName}\n${skillMatch.injected}\n---`
        : ''
      const contextParts = [personaPrompt + skillSection]
      if (agentContext)      contextParts.push(agentContext)
      if (agentLocalContext) contextParts.push(agentLocalContext)
      if (roomLocalContext)  contextParts.push(roomLocalContext)
      const agentBasePrompt = contextParts.join('\n\n')

      // Names of other agents/users in the room so the model can @mention them
      const otherParticipants = agentMembers
        .filter((a: any) => a.id !== agent.id)
        .map((a: any) => a.name)

      // Optional tool whitelist — when an agent's contextConfig.allowedTools is
      // present, only those tools are exposed (defense in depth: a jailbroken
      // agent can't reach tools outside its whitelist). Backwards compatible:
      // agents without `allowedTools` see the full registry as before.
      const list = allowedToolsOf({ contextConfig })
      const allowedTools = list ? new Set(list) : undefined

      // Tool context passed to OpenAI-compatible calls when tools are enabled
      const toolContext = toolsEnabled
        ? { roomId, agentId: agent.id, llm, allowedTools }
        : undefined

      // Resolve gateway from the agent's linked environment (same tools regardless of execution context)
      const gateway = toolsEnabled ? await resolveAgentGateway(agent.id) : null
      const gatewayTools = gateway ? await gateway.client.listTools().catch(() => []) : []

      // Warn the agent if tools are enabled but no environment is linked — gateway tools (kubectl, shell, etc.)
      // will be invisible and the agent would otherwise burn turns trying to propose them.
      if (toolsEnabled && !gateway) {
        personaPrompt += `\n\n⚠️ WARNING: You have tools enabled but are not linked to any environment. Built-in gateway tools (kubectl_logs, kubectl_get, shell_exec, docker_ps, etc.) are unavailable until an admin links this agent to an environment. Do not request these tools — instead, inform the user that you need to be linked to an environment first.`
      }


      console.log(`[room-agents] ${agent.name} (${llm}${toolsEnabled ? ', tools' : ''}${gateway ? ', gateway' : ''}) → replying to room ${roomId}`)

      // Refused before the budget gate, so nothing is left open.
      if (await refersToEmbeddingModel(llm)) {
        console.error(`[room-agents] ${agent.name}: ${llm} ${EMBEDDING_MODEL_ERROR}`)
        const notice = `I can't reply: my model (\`${llm}\`) ${EMBEDDING_MODEL_ERROR}.`
        const msg = await prisma.chatMessage.create({
          data: { roomId, agentId: agent.id, senderType: 'agent', content: notice },
        })
        await publishChatMessage(roomId, {
          id:         msg.id,
          senderType: 'agent',
          content:    notice,
          sender:     { type: 'agent', id: agent.id, name: agent.name },
          createdAt:  msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt,
        })
        continue
      }

      let reply: string | null = null
      let tokensUsed = 0
      let callInputTokens  = 0
      let callOutputTokens = 0

      // Budget gate — room agents previously recorded usage but never checked
      // tokenBudgetDay/Month, so a busy room could spend past any limit.
      const budgetRun = await beginBudgetedRun(agent.id)
      if (!budgetRun.allowed) {
        console.warn(`[room-agents] ${agent.name}: budget gate — ${budgetRun.reason}`)
        const notice = `I can't reply right now: ${budgetRun.reason}. An admin can raise my token budget.`
        const msg = await prisma.chatMessage.create({
          data: { roomId, agentId: agent.id, senderType: 'agent', content: notice },
        })
        await publishChatMessage(roomId, {
          id:         msg.id,
          senderType: 'agent',
          content:    notice,
          sender:     { type: 'agent', id: agent.id, name: agent.name },
          createdAt:  msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt,
        })
        continue
      }

      setTyping(roomId, agent.name)
      try {
        if (llm.startsWith('ext:')) {
          const extId  = llm.slice('ext:'.length)
          const extModel = await prisma.externalModel.findUnique({ where: { id: extId } })
          if (!extModel) {
            console.error(`[room-agents] ext model ${extId} not found`)
            continue
          }
          const baseUrl = extModel.baseUrl ?? 'http://localhost:11434'
          if (extModel.provider === 'ollama') {
            // Route through OpenAI-compat endpoint so tool_calls JSON is supported.
            // (Room agents don't use Ollama's native /api/chat.)
            const result = await callOpenAIChat(agent.name, agentBasePrompt, otherParticipants, history, latestTurn, extModel.modelId, baseUrl, extModel.apiKey ?? null, toolContext, gateway, gatewayTools, activeGoal)
            reply = result.reply
            tokensUsed = result.tokensUsed
            callInputTokens = result.inputTokens; callOutputTokens = result.outputTokens
          } else {
            // openai / custom — OpenAI-compatible (supports tool calling + token tracking)
            const result = await callOpenAIChat(agent.name, agentBasePrompt, otherParticipants, history, latestTurn, extModel.modelId, baseUrl, extModel.apiKey, toolContext, gateway, gatewayTools, activeGoal)
            reply = result.reply
            tokensUsed = result.tokensUsed
            callInputTokens = result.inputTokens; callOutputTokens = result.outputTokens
          }
        } else if (llm.startsWith('ollama:')) {
          const model   = llm.slice('ollama:'.length)
          const baseUrl = await resolveOllamaBaseUrl()
          // Route through OpenAI-compat endpoint (/v1/chat/completions) so tool_calls
          // JSON is supported. Ollama's /api/chat has no tools array — agents on that
          // path can only hallucinate tool names as prose.
          const result = await callOpenAIChat(agent.name, agentBasePrompt, otherParticipants, history, latestTurn, model, baseUrl, null, toolContext, gateway, gatewayTools, activeGoal)
          reply = result.reply
          tokensUsed = result.tokensUsed
          callInputTokens = result.inputTokens; callOutputTokens = result.outputTokens
        } else if (llm.startsWith('gemini:')) {
          // Gemini not yet supported — reject clearly instead of silently falling back to Claude
          console.error(`[room-agents] ${agent.name}: gemini:* models are not yet supported (got "${llm}")`)
          const notice = `I'm configured to use a Gemini model (\`${llm}\`) which isn't supported yet. Please update my model setting to a Claude or Ollama model.`
          const msg = await prisma.chatMessage.create({
            data: { roomId, agentId: agent.id, senderType: 'agent', content: notice },
            include: {
              agent: { select: { id: true, name: true } },
              user:  { select: { id: true, username: true, name: true } },
            },
          })
          await publishChatMessage(roomId, {
            id:         msg.id,
            senderType: 'agent',
            content:    notice,
            sender:     { type: 'agent', id: agent.id, name: agent.name },
            createdAt:  msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt,
          })
          continue
        } else {
          // claude / claude:<model> — routed through orion-claude sidecar.
          // When tools are enabled, the sidecar writes a per-request .mcp.json so Claude
          // calls ORION tools natively via MCP (ORION is the harness, Claude is the brain).
          const claudeModel = llm.startsWith('claude:') ? llm.slice('claude:'.length) : undefined
          const claudeResult = await callClaude(agent.name, agentBasePrompt, otherParticipants, history, latestTurn, claudeModel, !!toolContext, agent.id, roomId, activeGoal, allowedTools)
          reply = claudeResult.text
          // tokensUsed mirrors the OpenAI-compat branches' use of prompt_tokens as the
          // cumulative-context-size proxy that drives the compaction threshold check below.
          tokensUsed = claudeResult.inputTokens
          callInputTokens = claudeResult.inputTokens; callOutputTokens = claudeResult.outputTokens
          if (reply === null) {
            // Claude is unavailable — post a notice on the agent's behalf
            console.warn(`[room-agents] ${agent.name}: Claude unavailable, posting unavailability notice`)
            const hint = claudeResult.error ? ` (${claudeResult.error})` : ''
            const notice = `I'm currently unavailable${hint}. Please try again shortly or contact an admin if the issue persists.`
            const msg = await prisma.chatMessage.create({
              data: { roomId, agentId: agent.id, senderType: 'agent', content: notice },
              include: {
                agent: { select: { id: true, name: true } },
                user:  { select: { id: true, username: true, name: true } },
              },
            })
            await publishChatMessage(roomId, {
              id:         msg.id,
              senderType: 'agent',
              content:    notice,
              sender:     { type: 'agent', id: agent.id, name: agent.name },
              createdAt:  msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt,
            })
            continue
          }
        }
      } finally {
        clearTyping(roomId, agent.name)
        // Record spend + release the reservation on every path (incl. early `continue`s)
        await budgetRun.finish(callInputTokens, callOutputTokens, llm)
      }

      if (!reply) {
        console.warn(`[room-agents] ${agent.name} returned empty reply`)
        continue
      }
      if (reply.trim().toUpperCase() === 'SILENT') {
        if (activeGoal) {
          // Goal is active — SILENT is not allowed. Post a status nudge so the user
          // knows the agent is still on the hook, then keep the goal visible.
          console.warn(`[room-agents] ${agent.name} tried SILENT with active goal — forcing status reply`)
          reply = `Still working on the goal: "${activeGoal}" — what's the current status?`
        } else {
          console.log(`[room-agents] ${agent.name} chose not to respond`)
          continue
        }
      }

      const message = await prisma.chatMessage.create({
        data: { roomId, agentId: agent.id, senderType: 'agent', content: reply },
        include: {
          agent: { select: { id: true, name: true } },
          user: { select: { id: true, username: true, name: true } },
        },
      })
      await prisma.chatRoom.update({ where: { id: roomId }, data: { updatedAt: new Date() } })

      // Publish to Redis for real-time SSE delivery
      const sender = message.agent
        ? { type: 'agent' as const, id: message.agent.id, name: message.agent.name }
        : message.user
        ? { type: 'user' as const, id: message.user.id, name: message.user.name || message.user.username }
        : { type: 'system' as const, id: null, name: 'System' }

      await publishChatMessage(roomId, {
        id: message.id,
        senderType: message.senderType,
        content: message.content,
        attachments: message.attachments,
        sender,
        createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt,
      })

      console.log(`[room-agents] ${agent.name} replied (${reply.length} chars)`)
      lastSavedReply = reply

      // ── Token tracking + compaction threshold checks ──────────────────────────
      // Only update when we have actual token usage (OpenAI-compat ext: models).
      // Skip if compaction already fired this turn — subsequent agents' prompt_tokens
      // reflect pre-compaction context and would incorrectly re-trigger the threshold.
      // roomEffectiveLimit is the min of all agents' model limits (or the room override).
      // Per-call token spend is recorded by budgetRun.finish() above.

      if (tokensUsed > 0 && !compactedThisTurn) {
        // Fix: tokenCount is a denormalized field written by fire-and-forget concurrent
        // invocations of this function (two humans posting at once). A blind `update`
        // is last-writer-wins — a stale, smaller pre-compaction value from a slower
        // invocation can overwrite a fresher post-compaction 0, causing spurious
        // re-compaction. Guard the write with a conditional `updateMany` keyed on the
        // tokenCount we last observed: it only succeeds if nobody else has written to
        // the room since we read it. If it fails (count === 0), another invocation won
        // the race — skip this write rather than clobbering it.
        const previousTokenCount = currentTokenCount
        currentTokenCount = tokensUsed  // prompt_tokens is cumulative context size for this turn
        const shouldPersistLimit = !tokenLimitPersisted && roomEffectiveLimit > 0
        const tokenWrite = await prisma.chatRoom.updateMany({
          where: { id: roomId, tokenCount: previousTokenCount },
          data: {
            tokenCount: currentTokenCount,
            updatedAt: new Date(),
            // Persist effective limit on first use so the GET route can return it immediately.
            // Tracked via the local `tokenLimitPersisted` flag so it fires once per invocation,
            // not once per agent in the triggeredAgents loop.
            ...(shouldPersistLimit ? { tokenLimit: roomEffectiveLimit } : {}),
          },
        })
        if (tokenWrite.count === 0) {
          console.warn(`[room-agents] room ${roomId}: tokenCount changed concurrently (expected ${previousTokenCount}) — skipping stale write`)
        } else if (shouldPersistLimit) {
          tokenLimitPersisted = true
        }
        if (roomEffectiveLimit > 0) {
          const pct = currentTokenCount / roomEffectiveLimit
          console.log(`[room-agents] room ${roomId}: ${currentTokenCount}/${roomEffectiveLimit} tokens (${Math.round(pct * 100)}%)`)
          if (pct >= 0.9) {
            console.warn(`[room-agents] room ${roomId}: context at ${Math.round(pct * 100)}% — auto-compacting`)
            try {
              await compactRoom(roomId)
              const preCompactionTokenCount = currentTokenCount
              currentTokenCount = 0
              compactedThisTurn = true
              // Same optimistic-concurrency guard: only reset to 0 if the row still
              // holds the value we just wrote above.
              await prisma.chatRoom.updateMany({
                where: { id: roomId, tokenCount: preCompactionTokenCount },
                data: { tokenCount: 0, updatedAt: new Date() },
              })
            } catch (err) {
              console.error(`[room-agents] auto-compact failed: ${err instanceof Error ? err.message : String(err)}`)
              // tokenCount stays at the high value so the threshold re-triggers next turn
            }
          } else if (pct >= 0.7) {
            // Only warn once per 70% crossing — check if last system message is already a warning
            const lastSystemMsg = await prisma.chatMessage.findFirst({
              where: { roomId, senderType: 'system' },
              orderBy: { createdAt: 'desc' },
            })
            const lastAtt = lastSystemMsg?.attachments as Record<string, unknown> | null
            if (typeof lastAtt?.type !== 'string' || lastAtt.type !== 'compaction-warning') {
              await publishCompactionWarning(roomId, pct, currentTokenCount, roomEffectiveLimit).catch(() => null)
            }
          }
          await publishTokenUpdate(roomId, currentTokenCount, roomEffectiveLimit).catch(() => null)
        }
      }
    } catch (e) {
      console.error(`[room-agents] ${agent.name} failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // Chain: only on explicit @mentions in the last reply.
  // Bare name references ("Alpha already handled this") are intentionally ignored —
  // they cause false-positive loops where agents keep mentioning each other in passing.
  if (lastSavedReply) {
    const mentionedNames = parseMentions(lastSavedReply)
    const addressed = agentMembers.filter((a: any) =>
      mentionedNames.some((n: string) => a.name.toLowerCase() === n.toLowerCase()),
    )
    if (addressed.length > 0) {
      const syntheticTrigger = addressed.map((a: any) => `@${a.name}`).join(' ')
      console.log(`[room-agents] chaining to: ${addressed.map((a: any) => a.name).join(', ')} (depth ${chainDepth + 1})`)
      await triggerRoomAgentReplies(roomId, syntheticTrigger, chainDepth + 1)
    }
  }
}
