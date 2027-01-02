import { prisma } from '@/lib/db'
import { createRunner } from '@/lib/agent-runner'
import type { TaskRunContext } from '@/lib/agent-runner'
import { retrieveKnowledgeContext } from '@/lib/embeddings'
import { MANAGEMENT_TOOL_DEFS, executeManagedTool } from '@/lib/management-tools'
import { getToolDefinition } from '@/lib/tool-registry'
import { allowedToolsOf } from '@/lib/agent-allowed-tools'
import { getSystemRooms } from '@/lib/seed-system-epic'
import { getPrompt } from '@/lib/system-prompts'
import { resolveAgentGateway } from '@/lib/agent-gateway'
import { getAgentsMd } from '@/lib/agents-md'
import { notArchivedAgentWhere } from '@/lib/agent-filters'
import { beginBudgetedRun, type BudgetedRun } from '@/lib/llm-budget'
import { DEFAULT_RESERVATION_TOKENS, estimateTokens } from '@/lib/token-budget'
import { log, err } from './log'
import { postToFeed } from './db-helpers'
import { resolveModelId } from './model'
import { managementToolLines } from './tool-scope'
import { MAX_NOTE_LENGTH, WATCHER_TIMEOUT_MS, runningWatchers } from './state'

/**
 * Build a snapshot of current system state (tasks, agents, recent events)
 * to inject into a watcher's prompt instead of having it call APIs itself.
 */
async function buildSystemSnapshot(): Promise<string> {
  const [tasks, agents, recentEvents] = await Promise.all([
    prisma.task.findMany({
      where:   { kind: 'task', status: { in: ['pending', 'in_progress', 'failed'] } },
      include: { agent: true, assignedUser: true, feature: { include: { epic: true } } },
      orderBy: { updatedAt: 'desc' },
      take:    50,
    }),
    prisma.agent.findMany({
      orderBy: { name: 'asc' },
      include: { tasks: { where: { status: 'in_progress' }, take: 1 } },
      take: 200,
    }),
    prisma.taskEvent.findMany({
      where:   { eventType: { in: ['completed', 'failed', 'started'] } },
      orderBy: { createdAt: 'desc' },
      take:    10,
      include: { task: { select: { title: true } } },
    }),
  ])

  const unassigned = tasks.filter(t => !t.assignedAgent && !t.assignedUserId)
  const running    = tasks.filter(t => t.status === 'in_progress')
  const failed     = tasks.filter(t => t.status === 'failed')
  const pending    = tasks.filter(t => t.status === 'pending')

  const lines = [
    `## System Snapshot — ${new Date().toISOString()}`,
    ``,
    `### Tasks`,
    `- Pending: ${pending.length} (${unassigned.length} unassigned)`,
    `- Running: ${running.length}`,
    `- Failed:  ${failed.length}`,
    ``,
    `#### Unassigned pending tasks`,
    unassigned.length === 0
      ? '  (none)'
      : unassigned.map(t =>
          `  - [${t.id}] **${t.title}** (priority: ${t.priority})` +
          (t.feature ? ` — ${t.feature.epic?.title ?? ''} › ${t.feature.title}` : '') +
          (t.description ? `\n    ${t.description.slice(0, 120)}` : '')
        ).join('\n'),
    ``,
    `#### Running tasks`,
    running.length === 0
      ? '  (none)'
      : running.map(t => `  - [${t.id}] **${t.title}** → ${t.agent?.name ?? t.assignedUser?.name ?? '?'}`).join('\n'),
    ``,
    `#### Recently failed tasks`,
    failed.length === 0
      ? '  (none)'
      : failed.slice(0, 5).map(t => `  - [${t.id}] **${t.title}** → ${t.agent?.name ?? '?'}`).join('\n'),
    ``,
    `### Agents`,
    agents.map(a => {
      const busy = a.tasks.length > 0
      const meta = (a.metadata ?? {}) as Record<string, unknown>
      const cfg  = (meta.contextConfig ?? {}) as Record<string, unknown>
      const isPersistent = !!cfg.persistent
      return `  - [${a.id}] **${a.name}** (${a.type}) — ${a.role ?? 'no role'}` +
        (isPersistent ? ' [persistent]' : '') +
        (busy ? ' [BUSY]' : ' [available]') +
        (a.description ? `\n    ${a.description}` : '')
    }).join('\n'),
    ``,
    `### Recent activity`,
    recentEvents.length === 0
      ? '  (none)'
      : recentEvents.map(e => `  - ${e.eventType}: ${e.task?.title ?? e.taskId}`).join('\n'),
  ]

  return lines.join('\n')
}

// ── Watcher state persistence ───────────────────────────────────────────────────
// Notes have no agentId column, so watcher state is keyed by a deterministic
// title. type='watcher-state' keeps these out of the llm-context injection path.
function watcherStateTitle(agentId: string): string {
  return `watcher-state:${agentId}`
}

interface WatcherState {
  directives: string
  timestamp: number
  taskIds: string[]
}

async function loadWatcherState(agentId: string): Promise<WatcherState | null> {
  const note = await prisma.note
    .findFirst({ where: { type: 'watcher-state', title: watcherStateTitle(agentId) } })
    .catch(() => null)
  if (!note) return null
  try {
    return JSON.parse(note.content) as WatcherState
  } catch {
    return null
  }
}

async function saveWatcherState(agentId: string, state: WatcherState): Promise<void> {
  const title = watcherStateTitle(agentId)
  const content = JSON.stringify(state).slice(0, MAX_NOTE_LENGTH)
  const existing = await prisma.note
    .findFirst({ where: { type: 'watcher-state', title } })
    .catch(() => null)
  if (existing) {
    await prisma.note
      .update({ where: { id: existing.id }, data: { content, tags: ['last-directives'], updatedAt: new Date() } })
      .catch(() => {})
  } else {
    await prisma.note
      .create({ data: { title, content, folder: 'Watcher State', type: 'watcher-state', tags: ['last-directives'] } })
      .catch(() => {})
  }
}

/** Extract task IDs referenced in watcher output (e.g. "[abc123]") for loop-detection. */
function extractTaskIds(text: string): string[] {
  return Array.from(new Set(Array.from(text.matchAll(/\[([a-z0-9]{20,})\]/gi)).map((m) => m[1])))
}

export async function runWatchers() {
  const pausedSetting = await prisma.systemSetting.findUnique({ where: { key: 'system.watchers.paused' } })
  // MINOR fix: SystemSetting.value is a string in the DB; comparing to boolean true never matched
  if (pausedSetting?.value === true || pausedSetting?.value === 'true') {
    log('Watchers paused — skipping this cycle')
    return
  }

  const watchers = await prisma.agent.findMany({
    where: { type: { not: 'human' }, ...notArchivedAgentWhere() },
    take: 200,
  })

  for (const agent of watchers) {
    const meta = (agent.metadata ?? {}) as Record<string, unknown>
    const cfg  = (meta.contextConfig ?? {}) as Record<string, unknown>
    if (!cfg.persistent) continue

    const intervalMin = (cfg.watchIntervalMin as number | undefined) ?? 60
    const intervalMs  = intervalMin * 60 * 1000
    const lastRun     = (meta.watcherLastRun as number | undefined) ?? 0

    if (Date.now() - lastRun < intervalMs) continue

    const watchPrompt = (cfg.watchPrompt as string | undefined)
    if (!watchPrompt?.trim()) continue

    // Skip if this watcher is already running (poll interval < typical run time).
    if (runningWatchers.has(agent.id)) {
      log(`Skipping watcher "${agent.name}" — still running from previous cycle`)
      continue
    }

    runningWatchers.add(agent.id)

    // The list is as old as this cycle, which a slow watcher can hold up for a long time
    // while later cycles run: check this agent again as it is now.
    // null: deleted since the list was read. undefined: the read failed, so the list stands.
    const reread = await prisma.agent
      .findUnique({ where: { id: agent.id }, select: { metadata: true } })
      .catch(() => undefined)
    const current = (reread === undefined ? meta : reread?.metadata ?? {}) as Record<string, unknown>
    const currentCfg = (current.contextConfig ?? {}) as Record<string, unknown>
    const currentPrompt = currentCfg.watchPrompt as string | undefined
    const currentIntervalMs = ((currentCfg.watchIntervalMin as number | undefined) ?? 60) * 60 * 1000
    if (
      reread === null || current.archived === true || !currentCfg.persistent || !currentPrompt?.trim() ||
      Date.now() - ((current.watcherLastRun as number | undefined) ?? 0) < currentIntervalMs
    ) {
      runningWatchers.delete(agent.id)
      continue
    }
    log(`Running watcher: "${agent.name}"`)

    let budget: BudgetedRun | undefined
    let modelId: string | undefined
    let budgetNotice: Partial<Record<'day' | 'month', string>> | undefined
    let skipped = false
    let started = false
    let watcherSystemPrompt = ''
    let enrichedPrompt = ''
    let output = ''
    const usage = { input: 0, output: 0 }

    // The setup is inside the try too: a failure there must release the watcher and
    // not stop the ones after it.
    try {
      const gate = await beginBudgetedRun(agent.id, DEFAULT_RESERVATION_TOKENS)
      if (!gate.allowed) {
        skipped = true
        log(`Skipping watcher "${agent.name}" — ${gate.reason}`)
        if (gate.period) {
          // One feed entry per budget period (UTC day or month), not one per cycle.
          const key = new Date().toISOString().slice(0, gate.period === 'day' ? 10 : 7)
          const sent = current.watcherBudgetNotice as Record<string, string> | undefined
          if (sent?.[gate.period] !== key) {
            const resumes = gate.period === 'day' ? 'at 00:00 UTC' : 'on the 1st of next month (UTC)'
            const posted = await postToFeed(agent.id, `⛔ **${agent.name}** watcher runs are skipped: ${gate.reason}. Runs resume ${resumes} or when an admin raises the budget.`)
            if (posted) budgetNotice = { [gate.period]: key }
          }
        }
        continue // the finally below releases the watcher; lastRun stays, so the next poll retries
      }
      budget = gate

      const systemPrompt = (current.systemPrompt as string | undefined) ?? 'You are a monitoring agent.'
      modelId = await resolveModelId(currentCfg.llm)
      const agentGw = await resolveAgentGateway(agent.id)
      const gateway = agentGw ? { url: agentGw.url, token: agentGw.token } : null

      // Pre-fetch all context the agent needs — no API calls from the agent side
      const [rawKnowledge, snapshot, systemRooms, prevState] = await Promise.all([
        retrieveKnowledgeContext((current.systemPrompt as string | undefined) ?? agent.name, 5, 0.2).catch(() => ''),
        buildSystemSnapshot(),
        getSystemRooms(),
        loadWatcherState(agent.id),
      ])

      const wikiContext = rawKnowledge
        ? `\n\n---\n## Relevant Knowledge Base Context\n${rawKnowledge}\n---\n\n`
        : ''

      // Inject tool awareness preamble into watcher system prompt — same as task runner
      // Name only what this watcher may run. A listed name that ORION doesn't register is a gateway tool.
      const allowed = allowedToolsOf(current)
      const gatewayListed = !allowed || allowed.some(n => !getToolDefinition(n))
      const watcherToolList = [
        ...managementToolLines(allowed),
        ...(gateway && gatewayListed ? ['- (gateway tools available: kubectl_get, shell_exec, and others connected via environment gateway)'] : []),
      ].join('\n')
      const watcherToolsPreamble = await getPrompt('system.task-runner-tools')
      const watcherInjectedPreamble = watcherToolsPreamble.replace('{{toolList}}', watcherToolList)

      // Fetch AGENTS.md from the environment's Gitea repo (if linked)
      const watcherAgentsMd = agentGw?.environmentId
        ? await getAgentsMd(agentGw.environmentId)
        : null
      const watcherAgentsMdSection = watcherAgentsMd
        ? `\n\n## Environment-Specific Instructions (from AGENTS.md)\n${watcherAgentsMd}`
        : ''

      watcherSystemPrompt = watcherInjectedPreamble + '\n\n' + systemPrompt + watcherAgentsMdSection + wikiContext

      // Build system room context block so agents know where to post
      const roomLines = Object.entries({
        health:      systemRooms['system.room.health'],
        operations:  systemRooms['system.room.operations'],
        maintenance: systemRooms['system.room.maintenance'],
      })
        .filter(([, id]) => id !== null)
        .map(([name, id]) => `  ${name}: ${id}`)
      const roomContext = roomLines.length > 0
        ? `\n[System rooms — use these room_id values with orion_send_message]\n${roomLines.join('\n')}`
        : ''

      // Inject the previous run's directives so the watcher does not re-issue the
      // same assignments in a tight loop (prevents re-assignment churn).
      let priorDirectivesBlock = ''
      if (prevState && Date.now() - prevState.timestamp < 5 * 60 * 1000) {
        priorDirectivesBlock =
          `\n## Your previous directives (run ${new Date(prevState.timestamp).toISOString()})\n` +
          `${prevState.directives.slice(0, 2000)}\n` +
          (prevState.taskIds.length
            ? `Tasks you already acted on: ${prevState.taskIds.join(', ')}\n`
            : '') +
          `Do NOT re-issue directives for tasks you already assigned in the last 5 minutes unless their status has changed.\n`
      }

      // The agent receives all data it needs as context — no outbound calls required.
      // Mutations go through tool calls (orion_assign_task, orion_create_agent, etc.)
      // executed server-side with full attribution (SOC2 [A-001]).
      enrichedPrompt = [currentPrompt, roomContext, priorDirectivesBlock, ``, snapshot].join('\n')

      const ctx: TaskRunContext = {
        taskId:          `watch:${agent.id}`,
        taskTitle:       `[Watch] ${agent.name}`,
        taskDescription: enrichedPrompt,
        taskPlan:        null,
        agentId:         agent.id,
        agentName:       agent.name,
        systemPrompt:    watcherSystemPrompt,
        modelId,
        gateway,
        environmentId:   agentGw?.environmentId,
        managementTools: {
          definitions: MANAGEMENT_TOOL_DEFS,
          execute: (name, argsRaw) => executeManagedTool(name, argsRaw, agent.id),
        },
        // Watchers have no task-level timeout of their own — cap each run.
        signal: AbortSignal.timeout(WATCHER_TIMEOUT_MS),
      }

      const runner = createRunner(modelId)
      started = true
      for await (const event of runner.run(ctx)) {
        if (event.type === 'text')  output += event.content
        if (event.type === 'usage') {
          usage.input  += event.inputTokens
          usage.output += event.outputTokens
        }
        if (event.type === 'error') throw new Error(event.error)
      }

      if (output.trim()) {
        await postToFeed(agent.id, `👁 **${agent.name}**:\n\n${output.trim().slice(0, 1500)}`)
      }

      // Persist this run's directives so the next run can avoid re-assignment loops.
      await saveWatcherState(agent.id, {
        directives: output.trim().slice(0, 4000),
        timestamp:  Date.now(),
        taskIds:    extractTaskIds(output),
      })
    } catch (e) {
      err(`Watcher "${agent.name}" failed: ${e}`)
      await postToFeed(agent.id, `❌ **${agent.name}** watcher error: ${e}`)
    } finally {
      // Success or failure, what the run used counts against the agent's budget. A run that
      // reported nothing (a failed or timed-out Claude run) is estimated, not counted as free.
      if (started && usage.input === 0 && usage.output === 0) {
        usage.input  = estimateTokens(watcherSystemPrompt + enrichedPrompt)
        usage.output = estimateTokens(output)
      }
      await budget?.finish(usage.input, usage.output, modelId)
      // Update lastRun even on error, so a failing watcher respects its interval
      // instead of retrying every 60s until it succeeds. A run the budget check
      // skipped leaves it alone, and writes nothing unless it posted a notice.
      // BUG 6 fix: `agent.metadata` here is a snapshot from the START of this
      // watcher run, which can take minutes. Whole-object writing that stale
      // snapshot back would silently clobber any concurrent edit made during
      // the run (archiving, prompt change, etc). Re-fetch immediately before
      // the write and merge into THAT fresh copy to narrow the race window
      // from minutes to milliseconds.
      if (!skipped || budgetNotice) {
        const freshAgent = await prisma.agent.findUnique({
          where: { id: agent.id },
          select: { metadata: true },
        }).catch(() => null)
        const stored = ((freshAgent?.metadata ?? agent.metadata) ?? {}) as Record<string, unknown>
        await prisma.agent.update({
          where: { id: agent.id },
          data: {
            metadata: {
              ...stored,
              ...(!skipped && { watcherLastRun: Date.now() }),
              ...(budgetNotice && { watcherBudgetNotice: { ...(stored.watcherBudgetNotice as object | undefined), ...budgetNotice } }),
            }
          }
        }).catch(() => { /* non-critical — next run will re-calculate from old lastRun */ })
      }
      runningWatchers.delete(agent.id)
    }
  }
}
