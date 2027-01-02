import { describe, expect, it, vi } from 'vitest'
import { money, priceUsage, summarize, usd, type Price, type Usage } from './costs'

const db = vi.hoisted(() => ({ agentTokenUsage: { findMany: vi.fn() }, externalModel: { findMany: vi.fn() } }))
const auth = vi.hoisted(() => vi.fn())
vi.mock('@/lib/db', () => ({ prisma: db }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: auth }))

const price = (id: string, over: Partial<Price> = {}): Price => ({ id, name: id, provider: 'openai', modelId: `${id}-name`, selfHosted: false, inputPricePer1M: 1, outputPricePer1M: 2, ...over })
const MODELS = [price('paid'), price('local', { provider: 'ollama', selfHosted: true })]
const now = new Date('2027-03-10T12:00:00Z')
const row = (modelId: string | null, over: Partial<Usage> = {}): Usage => ({
  agentId: 'a', modelId, taskId: null, inputTokens: 1e6, outputTokens: 1e6, recordedAt: now, agent: { name: 'Alpha', role: null, tokenBudgetDay: null, tokenBudgetMonth: 9e6 }, ...over,
})

describe('pricing', () => {
  it('counts money, keeps a self-hosted price apart, and never prices the unknown at zero', () => {
    expect(priceUsage(MODELS[0], 1e6, 1e6)).toEqual({ usd: 3, equivalent: 0, unpriced: 0 })
    expect(priceUsage(MODELS[1], 1e6, 1e6)).toEqual({ usd: 0, equivalent: 3, unpriced: 0 })
    expect(priceUsage(undefined, 5, 5)).toEqual({ usd: 0, equivalent: 0, unpriced: 10 })
    expect(priceUsage(price('half', { outputPricePer1M: null }), 5, 5)).toEqual({ usd: 0, equivalent: 0, unpriced: 10 })
    const line = (amount: number, unpriced: number) => money({ usd: amount, unpriced, input: 10, output: 0 })
    expect([usd(0.001), line(12345.678, 0), line(3, 5), line(0, 5), line(0, 10)]).toEqual(['less than $0.01', '$12,345.68', 'at least $3.00', 'at least $0.00', 'Not priced'])
  })

  it.each([['ext:paid', 3], ['paid', 3], ['paid-name', 3], ['ollama:local-name', 0], ['twice', null], ['claude:paid-name', null]])('prices a row of %s', (ref, amount) => {
    const twice = [price('one', { modelId: 'twice' }), price('two', { modelId: 'twice', inputPricePer1M: 5 })]
    expect(summarize([row(ref)], [...MODELS, ...twice], 'month', now).total).toMatchObject(amount === null ? { usd: 0, unpriced: 2e6 } : { usd: amount, unpriced: 0 })
  })
})

describe('summarize', () => {
  const rows = [row('ext:paid', { taskId: 't' }), row('paid-name'), row('ollama:local-name', { agentId: 'b' }), row('dispatcher'), row(null, { recordedAt: new Date('2027-02-28T23:59:59Z') })]
  const s = summarize(rows, MODELS, 'month', now)

  it('makes the total the sum of the lines, each row once', () => {
    expect(s.total).toMatchObject({ usd: 6, equivalent: 3, unpriced: 2e6, input: 4e6, output: 4e6, tasks: 1 })
    for (const lines of [s.who, s.models])
      for (const k of ['usd', 'equivalent', 'unpriced', 'input', 'output'] as const)
        expect(lines.reduce((n, l) => n + l[k], 0)).toBe(s.total[k])
    // The days are always the last 14, so they also hold last month's row.
    expect([s.days.reduce((n, d) => n + d.input, 0), s.days.reduce((n, d) => n + d.usd, 0)]).toEqual([5e6, s.total.usd])
  })

  it('shows coding agents as their own line, counted against the budget they are booked under', () => {
    expect(s.who.map(w => [w.name, w.usd, w.runs])).toEqual([['Alpha', 6, 2], ['Alpha', 0, 1], ['Coding agents', 0, 0]])
    expect(s.who[2].budgets).toMatchObject([{ when: 'this month', limit: 9e6, used: 6e6 }])
    expect(s.who.map(w => w.budgets?.[0].sharesBudget)).toEqual([true, false, false])
    expect(summarize([...rows].reverse(), MODELS, 'month', now).models.map(m => [m.name, m.configured])).toEqual([['paid', true], ['Coding agents’ model', false], ['local', true]])
    const agent = { name: 'Alpha', role: null, tokenBudgetDay: 5e6, tokenBudgetMonth: 9e6 } // one row is from yesterday
    const { who } = summarize([row(null, { agentId: 'b' }), row('paid', { agent, recordedAt: new Date('2027-03-09') }), row('dispatcher', { agent })], MODELS, 'month', now)
    expect(who.map(w => w.key)).toEqual(['a', 'b', 'dispatcher']) // by spend, not as the rows came
    expect(who[0].budgets).toMatchObject([{ used: 4e6, sharesBudget: true }, { used: 2e6, sharesBudget: true }])
  })

  it('cuts periods at UTC midnight', () => {
    expect((['last-month', '7d'] as const).map(p => summarize(rows, MODELS, p, now).total.input)).toEqual([1e6, 4e6])
    expect(s.days.at(-1)?.date).toBe('2027-03-10')
    // The 7 day bars do not depend on the period, nor on the order of the rows.
    const days = ['2027-02-27', '2027-03-02'].map(d => row('paid', { recordedAt: new Date(d) }))
    expect(summarize(days, MODELS, 'month', new Date('2027-03-02')).who[0].last7).toEqual([0, 0, 0, 2e6, 0, 0, 2e6])
  })
})

describe('GET /api/cost/summary', () => {
  it('asks two queries, gives tokens when prices fail, hides others’ budgets and refuses a stranger', async () => {
    const { GET } = await import('@/app/api/cost/summary/route')
    const get = () => GET(new Request('https://example.com/api/cost/summary?period=90d') as never)
    const agent = (createdBy: string | null) => ({ createdBy, name: 'Alpha', role: 'r', tokenBudgetDay: 1, tokenBudgetMonth: 1 })
    db.agentTokenUsage.findMany.mockResolvedValue(['someone', null, 'me'].map(by => row('paid', { agentId: `${by}`, agent: agent(by), recordedAt: new Date() })))
    db.externalModel.findMany.mockRejectedValue(new Error('down'))
    auth.mockResolvedValueOnce({ id: 'me', role: 'user' }).mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'me', role: 'admin' }).mockRejectedValueOnce(new Error('Unauthorized'))
    expect(await (await get()).json()).toMatchObject({ pricesMissing: true, period: '90d', total: { usd: 0, unpriced: 6e6 }, who: [{ note: null, budgets: null }, { note: 'r' }, { note: 'r' }] })
    expect([db.agentTokenUsage.findMany.mock.calls.length, db.externalModel.findMany.mock.calls.length]).toEqual([1, 1])
    expect(Date.now() - db.agentTokenUsage.findMany.mock.calls[0][0].where.recordedAt.gte.getTime()).toBeGreaterThan(89 * 86_400_000)
    for (const _ of ['service', 'admin']) expect((await (await get()).json()).who[0]).toMatchObject({ note: 'r' }) // both see all
    expect([(await get()).status, db.agentTokenUsage.findMany.mock.calls.length]).toEqual([401, 3])
  })
})
