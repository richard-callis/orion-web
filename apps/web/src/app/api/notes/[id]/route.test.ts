import { describe, it, expect, vi } from 'vitest'
import type { NextRequest } from 'next/server'

const note = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn(), updateManyAndReturn: vi.fn() }))
vi.mock('@/lib/db', () => ({ prisma: { note } }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: async () => null, assertCanModify: async () => {} }))
vi.mock('@/lib/embeddings', () => ({ embedNote: async () => false, computeSemanticEdges: async () => {} }))

import { PUT } from './route'

const ifUpdatedAt = '2027-01-01T00:00:00.000Z'
const put = () => PUT(new Request('https://example.com/api/notes/1', { method: 'PUT', body: JSON.stringify({ content: 'mine', ifUpdatedAt }) }) as NextRequest,
  { params: Promise.resolve({ id: '1' }) })

describe('PUT /api/notes/[id] with ifUpdatedAt', () => {
  it('checks the version in the update itself, and answers 409 with the stored page', async () => {
    note.findUnique.mockResolvedValue({ id: '1', content: 'theirs', createdBy: null })
    note.updateManyAndReturn.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: '1', content: 'mine' }])
    const refused = await put()
    expect(refused.status).toBe(409)
    expect((await refused.json()).note.content).toBe('theirs')
    expect((await put()).status).toBe(200)
    expect(note.updateManyAndReturn).toHaveBeenCalledWith({ where: { id: '1', updatedAt: ifUpdatedAt }, data: { content: 'mine' } })
    expect(note.update).not.toHaveBeenCalled()
  })

  it('answers 404 when the page was deleted before the update', async () => {
    note.findUnique.mockResolvedValueOnce({ id: '1', createdBy: null }).mockResolvedValueOnce(null)
    note.updateManyAndReturn.mockResolvedValueOnce([])
    expect((await put()).status).toBe(404)
  })
})
