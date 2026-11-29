import { NextRequest, NextResponse } from 'next/server'
import { hash } from 'bcryptjs'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { logAudit, getClientIp, getUserAgent } from '@/lib/audit'
import { parseBodyOrError, UpdateUserSchema } from '@/lib/validate'
import { Prisma } from '@prisma/client'
import { syncSystemRoomMembership } from '@/lib/seed-system-epic'

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let admin: Awaited<ReturnType<typeof requireAdmin>>
  try { admin = await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const result = await parseBodyOrError(req, UpdateUserSchema)
  if ('error' in result) return result.error
  const { data } = result
  const targetId = (await params).id

  const before = await prisma.user.findUnique({ where: { id: targetId }, select: { role: true, active: true } })
  // Lockout guard: never demote or deactivate the last active admin (incl. yourself).
  if ((data.role !== undefined && data.role !== 'admin') || data.active === false) {
    if (before?.role === 'admin' && before.active) {
      const activeAdmins = await prisma.user.count({ where: { role: 'admin', active: true } })
      if (activeAdmins <= 1) {
        return NextResponse.json({ error: 'Cannot demote or deactivate the last active admin — this would lock out all admin access' }, { status: 400 })
      }
    }
  }

  const updateData: Record<string, unknown> = {}
  if (data.role   !== undefined) updateData.role   = data.role
  if (data.active !== undefined) updateData.active = data.active
  if (data.username !== undefined) updateData.username = data.username
  if (data.email !== undefined) updateData.email = data.email
  if (data.password !== undefined) updateData.passwordHash = await hash(data.password, 14)
  if (data.name !== undefined) updateData.name = data.name

  let user
  try {
    user = await prisma.user.update({
      where: { id: targetId },
      data: updateData,
      select: {
        id: true, username: true, email: true, name: true, provider: true,
        role: true, active: true, createdAt: true, lastSeen: true,
        totpEnabled: true,
        // explicitly exclude: passwordHash, totpSecret, totpSecretEncrypted, totpRecoveryCodes, totpRecoveryCodesEncrypted
      },
    })
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return NextResponse.json({ error: 'Username or email is already in use' }, { status: 409 })
    }
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2025') {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }
    throw e
  }
  // Sync system-room membership only when the active-admin state actually flips.
  const was = before?.role === 'admin' && before.active
  const now = user.role === 'admin' && user.active
  if (was !== now) await syncSystemRoomMembership(user.id, now)

  // SOC2: [M-005] Log user update (non-blocking)
  const detail: Record<string, unknown> = {}
  if (data.role   !== undefined) detail.roleChanged = { to: data.role }
  if (data.active !== undefined) detail.activeChanged = { to: data.active }
  logAudit({
    userId: admin.id,
    action: data.role !== undefined ? 'user_role_change' : 'user_update',
    target: `user:${(await params).id}`,
    detail,
    ipAddress: getClientIp(req),
    userAgent: getUserAgent(req.headers),
  }).catch(() => {})

  // SOC2: log password resets specifically
  if (data.password !== undefined) {
    logAudit({
      userId: admin.id,
      action: 'password_reset',
      target: `user:${(await params).id}`,
      detail: { resetBy: admin.id },
      ipAddress: getClientIp(req),
      userAgent: getUserAgent(req.headers),
    }).catch(() => {})
  }

  return NextResponse.json(user)
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let admin: Awaited<ReturnType<typeof requireAdmin>>
  try { admin = await requireAdmin() } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // BLOCKER fix: prevent deleting the last admin or yourself, causing lockout.
  if ((await params).id === admin.id) {
    return NextResponse.json({ error: 'Cannot delete your own account' }, { status: 400 })
  }
  const adminCount = await prisma.user.count({ where: { role: 'admin', active: true } })
  const targetUser = await prisma.user.findUnique({ where: { id: (await params).id }, select: { role: true, username: true } })
  if (adminCount <= 1 && targetUser?.role === 'admin') {
    return NextResponse.json({ error: 'Cannot delete the last admin account — this would lock out all admin access' }, { status: 400 })
  }
  const user = await prisma.user.findUnique({
    where: { id: (await params).id },
    select: { username: true },
  })
  await prisma.user.delete({ where: { id: (await params).id } })

  // GDPR: anonymize audit log entries referencing the deleted user
  await prisma.auditLog.updateMany({
    where: { userId: (await params).id },
    data: { userId: '[deleted]' },
  })

  // GDPR: anonymize ToolApprovalRequest entries referencing the deleted user
  await prisma.toolApprovalRequest.updateMany({
    where: { userId: (await params).id },
    data: { userId: '[deleted]' },
  })
  await prisma.toolApprovalRequest.updateMany({
    where: { approvedBy: (await params).id },
    data: { approvedBy: '[deleted]' },
  })

  // SOC2: [M-005] Log user deletion (non-blocking)
  logAudit({
    userId: admin.id,
    action: 'user_delete',
    target: `user:${(await params).id}`,
    detail: { username: user?.username },
    ipAddress: getClientIp(_req),
    userAgent: getUserAgent(_req.headers),
  }).catch(() => {})

  return new NextResponse(null, { status: 204 })
}
