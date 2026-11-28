/**
 * Room agents act through tools as members (via agentId), not through the
 * session-gated HTTP routes — the members-only change must leave that working.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('./shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shared')>()),
  auditLog: vi.fn(async () => {}),
}))

import { orionSendMessageTool } from './rooms'
import type { ToolExecutionContext } from './registry'

const prisma = {
  chatRoom: { findUnique: vi.fn() },
  chatRoomMember: { findUnique: vi.fn() },
  chatMessage: { create: vi.fn() },
}
const ctx = { agentId: 'agent-1', prisma } as unknown as ToolExecutionContext
const send = () => orionSendMessageTool.handler({ room_id: 'room-1', content: 'status' }, ctx)

beforeEach(() => {
  prisma.chatRoom.findUnique.mockReset().mockResolvedValue({ name: 'ops' })
  prisma.chatRoomMember.findUnique.mockReset()
  prisma.chatMessage.create.mockReset().mockResolvedValue({})
})

describe('orion_send_message (agent member access)', () => {
  it('lets an agent member post', async () => {
    prisma.chatRoomMember.findUnique.mockResolvedValue({ id: 'm1' })
    expect(await send()).toContain('Message posted')
    expect(prisma.chatRoomMember.findUnique.mock.calls[0][0].where)
      .toEqual({ roomId_agentId: { roomId: 'room-1', agentId: 'agent-1' } })
    expect(prisma.chatMessage.create).toHaveBeenCalled()
  })

  it('refuses an agent that is not a member', async () => {
    prisma.chatRoomMember.findUnique.mockResolvedValue(null)
    expect(await send()).toMatch(/not a member/)
    expect(prisma.chatMessage.create).not.toHaveBeenCalled()
  })
})
