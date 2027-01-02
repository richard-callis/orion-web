/** The one rule for what model usage costs, and the sums of the Costs page. No server imports: the browser shares `usd`. */
export const PERIODS = { month: 'This month', 'last-month': 'Last month', '7d': '7 days', '30d': '30 days', '90d': '90 days' } as const
export type Period = keyof typeof PERIODS
/** The modelId of coding agents' rows (see lib/dispatcher-usage.ts); they are booked under an agent but are not its own work. */
const CODING = 'dispatcher'
const DAY = 86_400_000
export interface Price { id: string; name: string; provider: string; modelId: string; selfHosted: boolean; inputPricePer1M: unknown; outputPricePer1M: unknown }
export interface Usage {
  agentId: string; modelId: string | null; taskId: string | null; inputTokens: number; outputTokens: number; recordedAt: Date
  agent: { name: string; role: string | null; tokenBudgetDay: number | null; tokenBudgetMonth: number | null; hidden?: boolean }
}
const dollar = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })
export const usd = (amount: number) => amount > 0 && amount < 0.005 ? 'less than $0.01' : dollar.format(amount)
export const money = (l: Pick<Line, 'usd' | 'unpriced' | 'input' | 'output'>) => !l.unpriced ? usd(l.usd) : l.unpriced < l.input + l.output ? `at least ${dollar.format(l.usd)}` : 'Not priced'

/** Rows name a model as `ext:<id>`, a bare id, `ollama:<name>` or the model's own name. A name with differing prices matches none; `claude` and `claude:<model>` (Claude sign-in, a subscription) match no price on purpose, and `gemini:<model>` (built in, no price stored) matches none either. */
function findPrice(models: Price[], modelId: string) {
  const ref = modelId.replace(/^ext:/, ''), name = ref.replace(/^ollama:/, '')
  const named = models.filter(m => m.modelId === name && (name === ref || m.provider === 'ollama'))
  const same = new Set(named.map(m => `${m.selfHosted} ${m.inputPricePer1M} ${m.outputPricePer1M}`)).size === 1
  return models.find(m => m.id === ref) ?? (same ? named[0] : undefined)
}

/** Money spent (an estimate from list prices), a self-hosted model's cloud equivalent (never money), or tokens with no price. */
export function priceUsage(model: Price | undefined, input: number, output: number) {
  const side = (tokens: number, price: unknown) => !tokens ? 0 : price == null ? null : tokens * Number(price) / 1e6
  const i = model ? side(input, model.inputPricePer1M) : null, o = model ? side(output, model.outputPricePer1M) : null
  const amount = i === null || o === null ? null : i + o
  if (model?.selfHosted) return { usd: 0, equivalent: amount ?? 0, unpriced: 0 }
  return { usd: amount ?? 0, equivalent: 0, unpriced: amount === null ? input + output : 0 }
}
/** All days are UTC, as the token budgets' are. `since` is the oldest row any part of the page needs. */
export function windows(period: Period, now: Date) {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), today = Date.UTC(y, m, now.getUTCDate()), month = Date.UTC(y, m, 1)
  const from = period === 'month' ? month : period === 'last-month' ? Date.UTC(y, m - 1, 1) : today - (parseInt(period) - 1) * DAY
  return { today, month, from, to: period === 'last-month' ? month : Infinity, since: Math.min(from, month, today - 13 * DAY) }
}
const blank = () => ({ usd: 0, equivalent: 0, unpriced: 0, input: 0, output: 0, runs: 0, taskIds: new Set<string>() })
type Sum = ReturnType<typeof blank>
export type Line = Omit<Sum, 'taskIds'> & { tasks: number }
const done = <T extends Sum>({ taskIds, ...line }: T) => ({ ...line, tasks: taskIds.size })
const bySpend = (a: Sum, b: Sum) => b.usd - a.usd || b.input + b.output - a.input - a.output
export function summarize(rows: Usage[], models: Price[], period: Period, now: Date) {
  const { today, month, from, to } = windows(period, now)
  const total = blank()
  const days = Array.from({ length: 14 }, (_, i) => ({ ...blank(), date: new Date(today - (13 - i) * DAY).toISOString().slice(0, 10) }))
  const who = new Map<string, Sum & { key: string; name: string; note: string | null; coding: boolean; agentId: string; agent: Usage['agent'] }>()
  const byModel = new Map<string, Sum & { key: string; name: string; selfHosted: boolean; configured: boolean }>()
  const shared = new Set<string>() // budgets that coding agents' rows also count against
  const used = new Map<string, { month: number; today: number }>() // per agent, every row: what its budget counts
  const week = new Map<string, number[]>() // tokens of the last 7 days per line, whatever the period
  for (const r of rows) {
    const at = r.recordedAt.getTime(), tokens = r.inputTokens + r.outputTokens, coding = r.modelId === CODING
    const model = coding || !r.modelId ? undefined : findPrice(models, r.modelId)
    const cost = priceUsage(model, r.inputTokens, r.outputTokens)
    const add = (line: Sum) => {
      line.usd += cost.usd; line.equivalent += cost.equivalent; line.unpriced += cost.unpriced
      line.input += r.inputTokens; line.output += r.outputTokens; if (r.taskId) line.taskIds.add(r.taskId)
      if (!coding) line.runs++ // one row is one recorded use (a task attempt, a chat turn, a Dream or embedding call)
    }
    const budget = used.get(r.agentId) ?? { month: 0, today: 0 }
    used.set(r.agentId, { month: budget.month + (at >= month ? tokens : 0), today: budget.today + (at >= today ? tokens : 0) })
    if (coding && at >= month) shared.add(`${r.agentId} this month`); if (coding && at >= today) shared.add(`${r.agentId} today`)
    const key = coding ? CODING : r.agentId
    const line = who.get(key) ?? { ...blank(), key, coding, agentId: r.agentId, agent: r.agent, name: coding ? 'Coding agents' : r.agent.name, note: coding ? 'For the Factory and bug fixes' : r.agent.role }
    const recent = Math.floor((at - today) / DAY) + 6
    const last7 = week.get(key) ?? Array<number>(7).fill(0)
    if (recent >= 0 && recent < 7) week.set(key, last7.with(recent, last7[recent] + tokens))
    const day = days[Math.floor((at - today) / DAY) + 13]
    if (day) add(day)
    if (at < from || at >= to) continue
    const id = model?.id ?? r.modelId ?? ''
    const named = byModel.get(id) ?? { ...blank(), key: id, selfHosted: !!model?.selfHosted, configured: !!model, name: model?.name ?? (coding ? 'Coding agents’ model' : r.modelId ?? 'Model not recorded') }
    who.set(key, line); byModel.set(id, named); add(total); add(line); add(named)
  }
  return {
    total: done(total), days: days.map(done),
    models: [...byModel.values()].sort(bySpend).map(done),
    who: [...who.values()].sort(bySpend).map(({ agent, agentId, ...line }) => ({
      ...done(line),
      bookedTo: agent.name, last7: week.get(line.key) ?? Array<number>(7).fill(0),
      budgets: agent.hidden ? null : ([['this month', agent.tokenBudgetMonth, used.get(agentId)!.month], ['today', agent.tokenBudgetDay, used.get(agentId)!.today]] as const)
        .flatMap(([when, limit, spent]) => limit == null ? [] : [{ when, limit, used: spent, sharesBudget: !line.coding && shared.has(`${agentId} ${when}`) }]),
    })),
  }
}
export type CostSummary = ReturnType<typeof summarize> & { pricesMissing: boolean; period: Period }
