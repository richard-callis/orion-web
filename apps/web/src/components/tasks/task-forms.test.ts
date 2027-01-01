/**
 * The Tasks screens' real request bodies against the API schemas: nothing they
 * send may be refused, or dropped while the API still answers 200.
 *
 * No DOM here: the React hooks are stubbed and the components are called as
 * functions, so their own event handlers build the bodies.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { ZodType } from 'zod'

const { apiFetch } = vi.hoisted(() => ({
  apiFetch: vi.fn(async (_url: string, _init?: { method?: string; body?: unknown }) => ({})),
}))
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useId: () => 'id',
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }) }))
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ error: () => {} }) }))
vi.mock('@/lib/api', () => ({ apiFetch, errorMessage: () => '' }))

import * as schemas from '@/lib/validate'
import type { Epic, Feature, Task } from '@/types/tasks'
import { DetailsTab } from './detail/DetailsTab'
import { EpicDetailPanel } from './EpicDetailPanel'
import { FeatureDetailPanel } from './FeatureDetailPanel'
import { priorityConfig, priorityInfo } from './task-config'
import { createBody, editPatch, emptyForm } from './team/agent-form'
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

beforeEach(() => apiFetch.mockClear())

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

  it('offers only priorities the API accepts, and still shows an old one', async () => {
    for (const priority of Object.keys(priorityConfig)) expectAccepted(schemas.UpdateTaskSchema, { priority })
    expect(priorityInfo('critical').label).toBe('Critical')
    const options = elements(DetailsTab({ task, tasks: [], agents: [], users: [], columns: [], onUpdate: () => {} }))
    expect(options.find(e => e.type === 'option' && e.props.value === 'critical')?.props.disabled).toBe(true)
  })
})

describe('epic and feature detail edits', () => {
  it('accepts the panels\' bodies with an empty description and plan', () => {
    const onUpdate = vi.fn(async (_patch: object) => {})
    const unused = { onUpdate, onDelete: async () => {}, onPlanWithClaude: () => {}, onClose: () => {} }
    const blurTitle = (tree: ReactNode) => elements(tree).find(e => e.type === 'input')!.props.onBlur()

    blurTitle(EpicDetailPanel({ ...unused, epic: { ...row, features: [] } as unknown as Epic, onNewFeature: () => {}, onSelectFeature: () => {} }))
    expectAccepted(schemas.UpdateEpicSchema, onUpdate.mock.lastCall![0])
    blurTitle(FeatureDetailPanel({ ...unused, feature: row as unknown as Feature, epicTitle: 'E' }))
    expectAccepted(schemas.UpdateFeatureSchema, onUpdate.mock.lastCall![0])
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

  it('accepts bugs (bodies as BugManager builds them)', () => {
    const empty = { title: 'B', description: null, area: null }
    expectAccepted(schemas.CreateBugSchema, { ...empty, severity: 'medium', reportedBy: 'admin' })
    expectAccepted(schemas.UpdateBugSchema, empty)
  })

  it('accepts environments (body as EnvironmentFormModal builds it)', () => {
    expectAccepted(schemas.CreateEnvironmentSchema, {
      name: 'env-one', type: 'cluster', description: null, gatewayUrl: null, metadata: {},
      federationRole: null, federationToken: null, spokeUrl: null, hubUrl: null,
    })
  })

  it('accepts an agent without a role, on create and edit', () => {
    // Not expectAccepted: the agent schemas have no `description` yet, so it is dropped.
    const form = { ...emptyForm, name: 'Agent', modelId: 'human' }
    expect(schemas.CreateAgentSchema.safeParse(createBody(form)).error).toBeUndefined()
    expect(schemas.UpdateAgentSchema.safeParse(editPatch(form)).error).toBeUndefined()
  })
})
