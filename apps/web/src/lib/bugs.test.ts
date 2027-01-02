import { describe, it, expect, vi } from 'vitest'

const db = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }))
vi.mock('@/lib/db', () => ({ prisma: { bug: { findUnique: async () => db.row } } }))

import { canGiveToAgent, getBug } from './bugs'

const read = async (status: string, bugStatus?: string) => {
  const task = { title: 't', description: null, status, metadata: { bugStatus }, assignedUserId: null, assignedUser: null, updatedAt: new Date(0) }
  db.row = { id: 'b1', taskId: 'task1', severity: 'low', task }
  return getBug('b1')
}

describe('a bug read from its task', () => {
  it('is flat, in the old shape', async () => {
    expect(await read('pending', 'triaged')).toEqual({
      id: 'b1', severity: 'low', title: 't', description: null, status: 'triaged',
      assignedUserId: null, assignedUser: null, updatedAt: new Date(0),
    })
  })

  it.each([
    ['pending', 'open', 'open'], ['pending', 'triaged', 'triaged'], ['in_progress', 'in_progress', 'in_progress'],
    ['done', 'resolved', 'resolved'], ['done', 'closed', 'closed'], ['done', 'wont_fix', 'wont_fix'],
    // The task was changed without the bug: its status wins over the kept one.
    ['pending', 'closed', 'open'], ['done', 'open', 'resolved'], ['failed', undefined, 'open'],
  ])('task %s with kept state %s reads as %s', async (status, kept, expected) => {
    expect((await read(status, kept))?.status).toBe(expected)
  })
})

describe('canGiveToAgent', () => {
  it.each([
    [null, null, true], ['b1', null, false], ['b1', 'requested', false], ['b1', 'running', false],
    ['b1', 'merged', true], ['b1', 'closed', true], ['b1', 'stuck', true], ['b1', 'superseded', true],
  ])('fix request %s in state %s → %s', (fixRequestRef, fixState, expected) => {
    expect(canGiveToAgent({ fixRequestRef, fixState })).toBe(expected)
  })
})
