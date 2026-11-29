import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import {
  isLegacyUrl, maskUrl, parseMinSeverity, publicChannel, removeWebhookUrl, storeWebhookUrl, validateWebhookUrl,
} from '@/lib/notification-secrets'

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const channel = await prisma.notificationChannel.findUnique({ where: { id: (await params).id } })
  if (!channel) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json(publicChannel(channel))
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const id = (await params).id
  const body = await req.json() as Partial<{
    name: string
    type: string
    webhookUrl: string
    moveToVault: boolean // move a legacy DB-stored URL into Vault
    events: string
    agentFilter: string | null
    minSeverity: number | null
    enabled: boolean
  }>
  const existing = await prisma.notificationChannel.findUnique({ where: { id } })
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const minSeverity = parseMinSeverity(body.minSeverity)
  if (body.minSeverity !== undefined && minSeverity === undefined) {
    return NextResponse.json({ error: 'minSeverity must be an integer 0-100' }, { status: 400 })
  }
  // A new URL, or the legacy URL being moved, ends up in Vault; the DB keeps a masked hint.
  const newUrl = body.webhookUrl || (body.moveToVault && isLegacyUrl(existing.webhookUrl) ? existing.webhookUrl : undefined)
  if (newUrl) {
    const urlError = await validateWebhookUrl(body.type ?? existing.type, newUrl)
    if (urlError) return NextResponse.json({ error: urlError }, { status: 400 })
    try { await storeWebhookUrl(id, newUrl) } catch {
      return NextResponse.json({ error: 'Could not store the webhook URL in Vault' }, { status: 502 })
    }
  }

  const channel = await prisma.notificationChannel.update({
    where: { id },
    data: {
      name: body.name, type: body.type, events: body.events, agentFilter: body.agentFilter,
      enabled: body.enabled, minSeverity,
      ...(newUrl ? { webhookUrl: maskUrl(newUrl) } : {}),
    },
  })
  return NextResponse.json(publicChannel(channel))
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const id = (await params).id
  const existing = await prisma.notificationChannel.findUnique({ where: { id } })
  await prisma.notificationChannel.delete({ where: { id } })
  if (existing && !isLegacyUrl(existing.webhookUrl)) await removeWebhookUrl(id)
  return new NextResponse(null, { status: 204 })
}
