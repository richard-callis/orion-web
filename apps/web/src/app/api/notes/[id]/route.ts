import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { embedNote, computeSemanticEdges } from '@/lib/embeddings'
import { requireServiceAuth, assertCanModify } from '@/lib/auth'
import { parseBodyOrError, UpdateNoteSchema } from '@/lib/validate'

/**
 * Map an assertCanModify rejection to the right HTTP status.
 * Returns null when access is allowed.
 */
async function guardAccess(
  caller: Awaited<ReturnType<typeof requireServiceAuth>>,
  isService: boolean,
  recordCreatedBy: string | null,
): Promise<NextResponse | null> {
  try {
    await assertCanModify(caller, isService, recordCreatedBy)
    return null
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (msg === 'Forbidden') return new NextResponse(null, { status: 403 })
    return new NextResponse(null, { status: 401 })
  }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null
  const note = await prisma.note.findUnique({ where: { id: (await params).id } })
  if (!note) return new NextResponse(null, { status: 404 })
  // Only the creator, admin, or service can read owned notes; shared (createdBy=null) notes are visible to all.
  const denied = await guardAccess(caller, isService, note.createdBy ?? null)
  if (denied) return denied
  return NextResponse.json(note)
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null

  // Check ownership before mutation
  const existing = await prisma.note.findUnique({ where: { id: (await params).id } })
  if (!existing) return new NextResponse(null, { status: 404 })
  const denied = await guardAccess(caller, isService, existing.createdBy ?? null)
  if (denied) return denied

  // SOC2 [INPUT-001]: Validate request body with Zod schema
  const result = await parseBodyOrError(req, UpdateNoteSchema)
  if ('error' in result) return result.error
  const { data } = result

  const updateData: Record<string, unknown> = {}
  const isContentChange = data.content !== undefined
  const isTitleChange = data.title !== undefined

  if (data.title   !== undefined) updateData.title   = data.title
  if (data.content !== undefined) updateData.content = data.content
  if (data.folder  !== undefined) updateData.folder  = data.folder
  if (data.pinned  !== undefined) updateData.pinned  = data.pinned
  if (data.type    !== undefined) updateData.type    = data.type
  if (data.tags    !== undefined) updateData.tags    = data.tags || null

  // With ifUpdatedAt the version check is part of the UPDATE itself: a read before it could be overtaken.
  const id = (await params).id
  const note = data.ifUpdatedAt
    ? (await prisma.note.updateManyAndReturn({ where: { id, updatedAt: data.ifUpdatedAt }, data: updateData }))[0]
    : await prisma.note.update({ where: { id }, data: updateData })
  if (!note) {
    const current = await prisma.note.findUnique({ where: { id } })
    if (!current) return new NextResponse(null, { status: 404 })
    return NextResponse.json({ error: 'The page was changed elsewhere', note: current }, { status: 409 })
  }

  // Re-embed if content or title changed
  if (isContentChange || isTitleChange) {
    // Re-fetch with fresh data (the update may have returned a truncated row)
    const updated = await prisma.note.findUnique({ where: { id: (await params).id } })
    if (updated) {
      const ok = await embedNote(updated).catch(err => { console.error('[embed] failed for updated note:', err); return false })
      if (ok) computeSemanticEdges(updated.id).catch(() => {})
    }
  }

  return NextResponse.json(note)
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const caller = await requireServiceAuth(req)
  const isService = caller === null

  // Check ownership before deletion
  const existing = await prisma.note.findUnique({ where: { id: (await params).id } })
  if (!existing) return new NextResponse(null, { status: 404 })
  const denied = await guardAccess(caller, isService, existing.createdBy ?? null)
  if (denied) return denied

  await prisma.note.delete({ where: { id: (await params).id } })
  return new NextResponse(null, { status: 204 })
}
