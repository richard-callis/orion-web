/**
 * The Tasks screens' real request bodies against the API schemas: nothing they
 * send may be refused, or dropped while the API still answers 200.
 *
 * No DOM here: the React hooks are stubbed and the components are called as
 * functions, so their own event handlers build the bodies (bugs and
 * environments: through the components' exported body builders).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { ZodType } from 'zod'

const { apiFetch, mutate, states } = vi.hoisted(() => ({
  apiFetch: vi.fn(async (_url: string, _init?: { method?: string; body?: unknown }) => ({})),
  mutate: vi.fn(async (..._args: any[]) => {}), // eslint-disable-line @typescript-eslint/no-explicit-any
  states: [] as unknown[], // preset useState values, in call order; undefined keeps the initial one
}))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => [states.shift() ?? (typeof initial === 'function' ? initial() : initial), () => {}],
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useId: () => 'id',
}))
vi.mock('react-dom', async importOriginal => ({
  ...await importOriginal<typeof import('react-dom')>(),
  createPortal: (node: unknown) => node,
}))
vi.mock('swr', () => ({ default: () => ({ data: undefined, mutate }) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => async () => false }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ error: () => {} }) }))
vi.mock('@/lib/api', () => ({ apiFetch, errorMessage: () => '' }))

import * as schemas from '@/lib/validate'
import type { Agent, Epic, Feature, Task } from '@/types/tasks'
import { EMPTY_ENV, EnvironmentFormModal, envPayload, formFromEnv } from '../environments/modals/EnvironmentFormModal'
import type { Environment } from '../environments/types'
import { Select } from '../ui/Select'
import { bugTextPatch, newBugBody } from './BugManager'
import { DetailsTab } from './detail/DetailsTab'
import { EpicDetailPanel } from './EpicDetailPanel'
import { FeatureDetailPanel } from './FeatureDetailPanel'
import { planStatusLabels, priorityConfig, priorityInfo } from './task-config'
import { EditAgentDialog } from './team/AgentDialogs'
import { createBody, editPatch, emptyForm } from './team/agent-form'
import { TeamDetailPanel } from './TeamDetailPanel'
// Aliased: it runs outside React here, with the hooks stubbed above.
import { useTaskMutations as taskMutations } from './useTaskMutations'

type Props = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

/** Every element in a rendered (not mounted) tree. */
function elements(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const el = node as ReactElement<Props>
  return [el, ...elements(el.props.children)]
}

/** The body passes the schema and every field in it survives parsing. */
function expectAccepted(schema: ZodType, body: unknown) {
  const sent = JSON.parse(JSON.stringify(body)) as Props
  const parsed = schema.safeParse(sent)
  expect(parsed.error?.issues).toBeUndefined()
  expect(Object.keys(parsed.data as Props)).toEqual(expect.arrayContaining(Object.keys(sent)))
}

const mutations = () => taskMutations({
  initialTasks: [], initialEpics: [], initialAgents: [], setPanel: () => {}, setSelection: () => {},
})
const lastBody = () => apiFetch.mock.lastCall![1]!.body as Props

const row = { id: 'x1', title: 'T', description: null, plan: null, status: 'pending', createdAt: '2026-01-01' }
const task = { ...row, priority: 'critical', assignedAgent: null, assignedUserId: null } as unknown as Task

beforeEach(() => {
  apiFetch.mockClear()
  states.length = 0
})

describe('task detail edits', () => {
  /** Fire one of the tab's handlers, then send the resulting patch the way the page does. */
  async function send(fire: (els: ReactElement<Props>[]) => void) {
    let patch: Partial<Task> = {}
    fire(elements(DetailsTab({
      task, tasks: [], agents: [], columns: ['done'],
      users: [{ id: 'u1', name: null, username: 'user1', email: 'user1@example.com', role: 'user' }],
      onUpdate: p => { patch = p },
    })))
    await mutations().updateTask(task.id, patch)
    expectAccepted(schemas.UpdateTaskSchema, lastBody())
    return lastBody()
  }
  const withValue = (els: ReactElement<Props>[], value: string) => els.filter(e => e.props.value === value && e.props.onChange)

  it('sends the agent as assignedAgentId, and null to clear agent or user', async () => {
    const selects = (els: ReactElement<Props>[]) => withValue(els, '') // agent, then user
    expect(await send(els => selects(els)[0].props.onChange({ target: { value: 'a1' } }))).toEqual({ assignedAgentId: 'a1' })
    expect(await send(els => selects(els)[0].props.onChange({ target: { value: '' } }))).toEqual({ assignedAgentId: null })
    expect(await send(els => selects(els)[1].props.onChange({ target: { value: '' } }))).toEqual({ assignedUserId: null })
  })

  it('saves the title of a row with no description and an old priority', async () => {
    expect(await send(els => withValue(els, 'T')[0].props.onBlur())).toEqual({ title: 'T', description: null })
  })

  it('shows the task\'s own priority, so a rolled-back save shows too', () => {
    states.push(undefined, undefined, undefined, 'low') // a stale copy held by the tab
    const tree = DetailsTab({ task, tasks: [], agents: [], users: [], columns: [], onUpdate: () => {} })
    expect(elements(tree).some(e => e.props.value === task.priority && e.props.onChange)).toBe(true)
  })

  it('offers only priorities the API accepts, and still shows an old one', async () => {
    for (const priority of Object.keys(priorityConfig)) expectAccepted(schemas.UpdateTaskSchema, { priority })
    expect(priorityInfo('critical').label).toBe('Critical')
    const options = elements(DetailsTab({ task, tasks: [], agents: [], users: [], columns: [], onUpdate: () => {} }))
    expect(options.find(e => e.type === 'option' && e.props.value === 'critical')?.props.disabled).toBe(true)
  })
})

describe('epic and feature detail edits', () => {
  const onUpdate = vi.fn(async (_patch: object) => {})
  const unused = { onUpdate, onDelete: async () => {}, onPlanWithClaude: () => {}, onClose: () => {} }
  const panels = (extra: object) => [
    { schema: schemas.UpdateEpicSchema, tree: EpicDetailPanel({ ...unused, epic: { ...row, ...extra, features: [] } as unknown as Epic, onNewFeature: () => {}, onSelectFeature: () => {} }) },
    { schema: schemas.UpdateFeatureSchema, tree: FeatureDetailPanel({ ...unused, feature: { ...row, ...extra } as unknown as Feature, epicTitle: 'E' }) },
  ]
  const ofType = (tree: ReactNode, type: string) => elements(tree).filter(e => e.type === type)
  const sent = () => onUpdate.mock.lastCall![0]

  it('offers only statuses the API accepts, and still shows another one', () => {
    for (const { schema, tree } of panels({ status: 'completed' })) {
      const options = ofType(tree, 'option')
      const enabled = options.filter(o => !o.props.disabled).map(o => o.props.value)
      expect(enabled).toEqual(Object.keys(planStatusLabels))
      for (const value of enabled) {
        ofType(tree, 'select')[0].props.onChange({ target: { value } })
        expectAccepted(schema, sent())
      }
      expect(options.find(o => o.props.disabled)?.props.value).toBe('completed')
    }
  })

  it('saves a title without resending the status or a long plan, and a cleared plan on its own', () => {
    for (const { schema, tree } of panels({ status: 'completed', plan: 'x'.repeat(10001) })) {
      ofType(tree, 'input')[0].props.onBlur()
      expectAccepted(schema, sent())
    }
    for (const { schema, tree } of panels({})) {
      ofType(tree, 'textarea')[1].props.onBlur()
      expect(sent()).toEqual({ plan: null })
      expectAccepted(schema, sent())
    }
  })
})

describe('create forms with empty optional fields', () => {
  it('accepts a task without a feature, an epic and a feature', async () => {
    const m = mutations()
    await m.createTask({ title: 'T', description: '', priority: 'medium', featureId: null })
    expectAccepted(schemas.CreateTaskSchema, lastBody())
    await m.createEpic({ title: 'E', description: '' })
    expectAccepted(schemas.CreateEpicSchema, lastBody())
    await m.createFeature({ epicId: 'e1', title: 'F', description: '' })
    expectAccepted(schemas.CreateFeatureSchema, lastBody())
  })

  it('accepts bugs', () => {
    expectAccepted(schemas.CreateBugSchema, newBugBody({ title: 'B', description: '', severity: 'medium', area: '' }))
    expectAccepted(schemas.UpdateBugSchema, bugTextPatch('B', '', ''))
  })

  it('accepts environments, on create and edit', () => {
    const env = { name: 'env-one', type: 'cluster', metadata: {} } as unknown as Environment
    expectAccepted(schemas.CreateEnvironmentSchema, envPayload({ ...EMPTY_ENV, name: 'env-one' }, 'create', null))
    expectAccepted(schemas.CreateEnvironmentSchema, envPayload(formFromEnv(env), 'edit', env))
  })

  it('offers only environment types the API accepts, and still shows another one', () => {
    vi.stubGlobal('document', { body: null })
    const env = { name: 'env-one', type: 'remote', metadata: {} } as unknown as Environment
    const tree = EnvironmentFormModal({ mode: 'edit', env, onClose: () => {}, onSaved: () => {}, onDeleted: () => {} })
    const select = elements(tree).find(e => e.type === Select && e.props.value === 'remote')!
    const options = elements(select.props.children).filter(e => e.type === 'option')
    for (const o of options.filter(o => !o.props.disabled)) {
      expectAccepted(schemas.CreateEnvironmentSchema, envPayload({ ...EMPTY_ENV, name: 'env-one', type: o.props.value }, 'create', null))
    }
    expect(options.filter(o => o.props.disabled).map(o => o.props.value)).toEqual(['remote'])
  })

  it('accepts an agent without a role, on create and edit', () => {
    const form = { ...emptyForm, name: 'Agent', description: 'Does things', modelId: 'human' }
    expectAccepted(schemas.CreateAgentSchema, createBody(form))
    expectAccepted(schemas.UpdateAgentSchema, editPatch(form))
  })
})

describe('agent list after an edit', () => {
  it('keeps an agent archived when it is saved as a human', async () => {
    const agent = { id: 'a1', name: 'Agent', type: 'claude', metadata: { archived: true } } as unknown as Agent
    states.push(undefined, undefined, agent) // the agent being edited
    const dialog = elements(TeamDetailPanel({ initialAgents: [agent] })).find(e => e.type === EditAgentDialog)!
    apiFetch.mockResolvedValueOnce({ ...agent, type: 'human' })
    dialog.props.onSave({ ...emptyForm, name: 'Agent', modelId: 'human' })
    const [update, options] = mutate.mock.lastCall!
    expect(options.optimisticData([agent])[0].metadata).toEqual({ archived: true })
    expect((await update([agent]))[0]).toMatchObject({ type: 'human', metadata: { archived: true } })
  })
})
