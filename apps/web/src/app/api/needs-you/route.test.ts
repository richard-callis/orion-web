import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  user: null as null | { id: string; role: string },
  mfaPending: false,
  actionAudit: vi.fn(), containmentRequest: vi.fn(), task: vi.fn(), spec: vi.fn(), mcpTool: vi.fn(), toolApprovalRequest: vi.fn(),
}))
vi.mock('@/lib/db', () => ({ prisma: Object.fromEntries((['actionAudit', 'containmentRequest', 'task', 'spec', 'mcpTool', 'toolApprovalRequest'] as const)
  .map(model => [model, { findMany: (args: unknown) => h[model](args) }])) }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => { if (!h.user) throw new Error('Unauthorized'); return h.user },
  requireAdmin: async () => {
    if (h.user?.role !== 'admin') throw new Error('Unauthorized')
    if (h.mfaPending) throw new Error('MFA verification required')
    return h.user
  },
}))

import { GET } from './route'

const at = (n: number) => new Date(n * 1000)
const task = (id: string, metadata: object, n: number) => ({ id, title: `Task ${id}`, metadata, updatedAt: at(900), events: [{ eventType: 'budget_gate', createdAt: at(n) }] })
const get = async () => { const res = await GET(); return { status: res.status, body: await res.json() } }
const pausedFor = (where: any) => where.AND[0].metadata.equals
const spec = (id: string, status: string, stages: object[] = [], slices: object[] = []) =>
  ({ id, title: id, status, source: 'owner', docsPrUrl: null, updatedAt: at(900), stages, slices })
const stage = (name: string, state: string, n: number) =>
  ({ stage: name, state, gateState: null, prUrl: null, approvedByUserId: state === 'approved' ? 'admin-1' : null, uiApprovedByUserId: null, updatedAt: at(n) })

beforeEach(() => {
  h.user = { id: 'admin-1', role: 'admin' }
  h.mfaPending = false
  vi.stubEnv('ENVIRONMENT_ID', '')
  h.actionAudit.mockReset().mockResolvedValue([{ id: 'a1', actionType: 'firewall_block', proposedBy: 'warden', createdAt: at(50), incident: { severity: 80 } }])
  h.containmentRequest.mockReset().mockResolvedValue([])
  h.task.mockReset().mockImplementation(async ({ where }) => pausedFor(where) === 'plan_approval'
    ? [{ ...task('p1', { planRisk: 'high', planContent: 'PLAN TEXT' }, 20), events: [{ eventType: 'plan_pending_approval', createdAt: at(20) }] }]
    : [task('l1', { budgetReason: 'Daily token budget exceeded (used 12 / limit 10)' }, 40)])
  h.spec.mockReset().mockResolvedValue([
    { id: 's1', title: 'Spec one', status: 'blocked', source: 'owner', docsPrUrl: null, updatedAt: at(10), stages: [], slices: [] },
    { id: 's2', title: 'Nothing owed', status: 'paused', source: 'owner', docsPrUrl: null, updatedAt: at(1), stages: [], slices: [] },
  ])
  h.mcpTool.mockReset().mockResolvedValue([{ id: 't1', name: 'list_things', proposedAt: at(30), createdAt: at(1), environment: { name: 'lab' } }])
  h.toolApprovalRequest.mockReset().mockResolvedValue([{ id: 'r1', toolName: 'restart', createdAt: at(60) }])
})

describe('GET /api/needs-you', () => {
  it('lists every source, security first and then the oldest', async () => {
    const { status, body } = await get()
    expect(status).toBe(200)
    expect(body).toMatchObject({ total: 6, failed: [] })
    expect(body.items.map((i: any) => [i.kind, i.id, i.title, i.detail, i.href])).toEqual([
      ['security', 'a1', 'Security action: Firewall Block', 'Proposed by warden. Incident severity 80 of 100.', '/security/approvals'],
      ['factory', 's1', 'Spec one', 'The work is blocked.', '/factory'],
      ['plan', 'p1', 'Task p1', 'A plan with high risk is waiting for approval.', '/tasks'],
      ['tool', 't1', 'New tool: list_things', 'Proposed for environment lab.', '/admin/environments'],
      ['limit', 'l1', 'Task l1', 'Daily token budget exceeded (used 12 / limit 10). Once there is budget again, set its status to Backlog to run it.', '/tasks?taskId=l1'],
      ['tool_request', 'r1', 'Run once: restart', 'Waiting for permission to run this tool one time.', '/admin/approvals'],
    ])
    expect(body.items[2].since).toBe(at(20).toISOString())
  })

  it('reads only what waits, never arguments or payloads', async () => {
    await get()
    expect(h.actionAudit.mock.calls[0][0].where).toEqual({ status: 'pending', tier: { in: ['approve', 'escalate'] } })
    expect(h.actionAudit.mock.calls[0][0].select).not.toHaveProperty('payload')
    expect(h.mcpTool.mock.calls[0][0].where).toEqual({ status: 'pending' })
    expect(h.toolApprovalRequest.mock.calls[0][0].where).toEqual({ status: 'pending', userId: { not: 'admin-1' } })
    expect(h.toolApprovalRequest.mock.calls[0][0].select).not.toHaveProperty('toolArgs')
    const calls = h.task.mock.calls.map(c => c[0])
    expect(calls.map(c => [c.where.status, c.where.OR])).toEqual([['pending_validation', undefined], ['pending_validation', undefined]])
    expect(calls.map(c => c.where.AND)).toEqual([
      [{ metadata: { path: ['pendingReason'], equals: 'plan_approval' } }, { metadata: { path: ['planApproved'], equals: false } }],
      [{ metadata: { path: ['pendingReason'], equals: 'budget_paused' } }],
    ])
    expect(calls.map(c => [c.select.events.where.eventType, c.select.events.orderBy]))
      .toEqual([['plan_pending_approval', { createdAt: 'desc' }], [{ in: ['budget_gate', 'started', 'federated'] }, { createdAt: 'desc' }]])
  })

  it('reads the actions of all environments, whatever ENVIRONMENT_ID is', async () => {
    vi.stubEnv('ENVIRONMENT_ID', 'env-1')
    await get()
    expect(h.actionAudit.mock.calls[0][0].where).not.toHaveProperty('environmentId')
  })

  it('lists a pending containment request as security, without its justification', async () => {
    h.actionAudit.mockResolvedValue([])
    h.containmentRequest.mockResolvedValue([{ id: 'c1', action: 'isolate_host', createdAt: at(70), incident: { severity: 90 } }])
    const { body } = await get()
    expect(body.total).toBe(6)
    expect(body.items[0]).toEqual({
      id: 'c1', kind: 'security', title: 'Containment request: isolate host', detail: 'Incident severity 90 of 100.',
      since: at(70).toISOString(), href: '/security/approvals',
    })
    const { where, select } = h.containmentRequest.mock.calls[0][0]
    expect(where).toEqual({ OR: [{ status: 'pending' }, { status: 'approved', id: { in: [] } }] })
    expect(select).toEqual({ id: true, action: true, status: true, createdAt: true, incident: { select: { severity: true } } })
  })

  it('also lists a request whose run was interrupted, and says so without its result', async () => {
    h.actionAudit.mockImplementation(async ({ where }) => where.status === 'attempting'
      ? [{ id: 'containment-c3', result: 'RAW GATEWAY OUTPUT' }] : [])
    h.containmentRequest.mockResolvedValue([{ id: 'c3', action: 'isolate_host', status: 'approved', createdAt: at(70), incident: { severity: 90 } }])
    const { body } = await get()
    expect(h.containmentRequest.mock.calls[0][0].where.OR).toContainEqual({ status: 'approved', id: { in: ['c3'] } })
    expect(body.items[0]).toMatchObject({ id: 'c3', detail: 'Incident severity 90 of 100. Interrupted, result unknown.' })
    expect(JSON.stringify(body)).not.toContain('RAW GATEWAY OUTPUT')
  })

  it('scrubs secrets from a security title before underscores become spaces', async () => {
    const text = 'rotate api_key=abcdef123456'
    h.actionAudit.mockResolvedValue([{ id: 'a1', actionType: text, proposedBy: 'warden', createdAt: at(50), incident: null }])
    h.containmentRequest.mockResolvedValue([{ id: 'c1', action: text, createdAt: at(70), incident: { severity: 90 } }])
    expect((await get()).body.items.slice(0, 2).map((i: any) => i.title))
      .toEqual(['Security action: rotate api key=[REDACTED]', 'Containment request: rotate api key=[REDACTED]'])
  })

  it('dates a task without a pause event by its last change, and sorts equal dates by id', async () => {
    h.task.mockImplementation(async ({ where }) => pausedFor(where) === 'plan_approval'
      ? ['b', 'a'].map(id => ({ ...task(id, {}, 0), events: [] })) : [])
    h.user = { id: 'u1', role: 'user' }
    expect((await get()).body.items.map((i: any) => [i.id, i.since])).toEqual([['a', at(900).toISOString()], ['b', at(900).toISOString()]])
  })

  it('leaves out a task that ran again after its budget pause', async () => {
    h.user = { id: 'u1', role: 'user' }
    h.task.mockImplementation(async ({ where }) => pausedFor(where) === 'plan_approval' ? []
      : [task('paused', {}, 1), { ...task('no-event', {}, 0), events: [] }, ...['started', 'federated'].map(eventType => ({ ...task(eventType, {}, 2), events: [{ eventType, createdAt: at(2) }] }))])
    const { body } = await get()
    expect([body.items.map((i: any) => i.id), body.total]).toEqual([['paused', 'no-event'], 2])
  })

  it('names each stage and the merge in plain words, dated by the waiting row', async () => {
    const pr = 'https://git.example.com/pr/1'
    const slice = (state: string, n: number, prUrl: string | null = null) => ({ state, gateState: 'approved', prUrl, updatedAt: at(n) })
    h.spec.mockResolvedValue([
      spec('a', 'draft', [stage('spec', 'ready', 1)]),
      spec('b', 'draft', [stage('spec', 'approved', 800), stage('plan', 'ready', 2)]),
      spec('c', 'draft', [stage('spec', 'approved', 800), stage('plan', 'approved', 800), stage('tasks', 'ready', 3)]),
      spec('d', 'in progress', [], [slice('running', 800), slice('in_review', 4, pr)]),
      spec('e', 'in progress', [], [slice('blocked', 5), slice('running', 800)]),
      // Several wait: the oldest counts, whatever the row order.
      spec('f', 'in progress', [], [slice('blocked', 800), slice('blocked', 6)]),
      spec('g', 'in progress', [], [slice('in_review', 800, pr), slice('in_review', 7, `${pr}1`), { ...slice('in_review', 1, `${pr}2`), gateState: null }]),
      spec('h', 'planned', [{ ...stage('tasks', 'approved', 8), prUrl: pr }, stage('spec', 'approved', 800)]),
    ])
    const { body } = await get()
    expect(body.items.filter((i: any) => i.kind === 'factory').map((i: any) => [i.id, i.detail, i.since])).toEqual([
      ['a', 'The description is ready for your approval.', at(1).toISOString()],
      ['b', 'The plan is ready for your approval.', at(2).toISOString()],
      ['c', 'The task list is ready for your approval.', at(3).toISOString()],
      ['d', 'A pull request is ready to merge.', at(4).toISOString()],
      ['e', 'The work is blocked.', at(5).toISOString()],
      ['f', 'The work is blocked.', at(6).toISOString()],
      ['g', 'A pull request is ready to merge.', at(7).toISOString()],
      ['h', 'A pull request is ready to merge.', at(8).toISOString()],
    ])
  })

  it('returns at most 50 items, counts all, and keeps stored text short and clean', async () => {
    h.task.mockImplementation(async () => Array.from({ length: 30 }, (_, n) => ({ ...task(`x${n}`, {}, 100 + n), title: `password=hunter2\n${'x'.repeat(500)}` })))
    const { body } = await get()
    expect([body.items.length, body.total]).toEqual([50, 64])
    expect(body.items[0].kind).toBe('security')
    const { title } = body.items.find((i: any) => i.kind === 'plan')
    expect(title).toHaveLength(120)
    expect(title).not.toMatch(/hunter2|\n/)
  })

  it('scrubs and bounds detail, and does not split an emoji at the cut', async () => {
    const title = `${'x'.repeat(118)}\u{1F600}yz`
    h.task.mockImplementation(async () => [{ ...task('x', { budgetReason: `password=hunter2 ${'y'.repeat(500)}` }, 1), title }])
    const item = (await get()).body.items.find((i: any) => i.kind === 'limit')
    expect(item.title).toBe(`${'x'.repeat(118)}\u{1F600}…`)
    expect(item.detail).toHaveLength(200)
    expect(item.detail).not.toContain('hunter2')
  })

  it('shows a user only their own paused tasks and no admin source', async () => {
    h.user = { id: 'u1', role: 'user' }
    const { body } = await get()
    expect(body.items.map((i: any) => i.kind)).toEqual(['plan', 'limit'])
    expect(h.task.mock.calls[0][0].where.OR).toEqual([{ createdBy: 'u1' }, { createdBy: null, assignedUserId: 'u1' }])
    for (const source of [h.actionAudit, h.containmentRequest, h.spec, h.mcpTool, h.toolApprovalRequest]) expect(source).not.toHaveBeenCalled()
  })

  it('reads no admin source for an admin without verified MFA, and says so', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.mfaPending = true
    const { body } = await get()
    expect(body).toMatchObject({ total: 2, failed: ['security', 'factory', 'tool', 'tool_request'] })
    for (const source of [h.actionAudit, h.containmentRequest, h.spec, h.mcpTool, h.toolApprovalRequest]) expect(source).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('MFA verification required'))
    log.mockRestore()
  })

  it('gives a read-only user nothing and refuses a caller with no session', async () => {
    h.user = { id: 'u2', role: 'readonly' }
    expect((await get()).body).toEqual({ items: [], total: 0, failed: [] })
    h.user = null
    expect((await get()).status).toBe(401)
    expect(h.task).not.toHaveBeenCalled()
  })

  it('keeps the other sources when one fails, and logs the cause', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.spec.mockRejectedValue(new Error('db down'))
    const { body } = await get()
    expect(body).toMatchObject({ total: 5, failed: ['factory'] })
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/could not read factory: [\s\S]*db down/))
    log.mockRestore()
  })
})
