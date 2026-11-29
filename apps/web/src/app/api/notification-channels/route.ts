import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import {
  eventsTypeError, maskUrl, parseMinSeverity, publicChannel, removeWebhookUrl, storeWebhookUrl, validateWebhookUrl,
  vaultWriteErrorMessage,
} from '@/lib/notification-secrets'

export async function GET() {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const channels = await prisma.notificationChannel.findMany({
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  return NextResponse.json(channels.map(publicChannel))
}

export async function POST(req: NextRequest) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  const body = await req.json() as {
    name: string
    type: string
    webhookUrl: string
    events?: string
    agentFilter?: string
    minSeverity?: number | null
    enabled?: boolean
  }

  if (!body.name || !body.type || !body.webhookUrl) {
    return NextResponse.json({ error: 'name, type, and webhookUrl are required' }, { status: 400 })
  }
  const typeError = eventsTypeError(body.type, body.events)
  if (typeError) return NextResponse.json({ error: typeError }, { status: 400 })
  const urlError = await validateWebhookUrl(body.type, body.webhookUrl)
  if (urlError) return NextResponse.json({ error: urlError }, { status: 400 })
  const minSeverity = parseMinSeverity(body.minSeverity)
  if (body.minSeverity !== undefined && minSeverity === undefined) {
    return NextResponse.json({ error: 'minSeverity must be an integer 0-100' }, { status: 400 })
  }

  const channel = await prisma.notificationChannel.create({
    data: {
      name: body.name,
      type: body.type,
      webhookUrl: maskUrl(body.webhookUrl),
      events: body.events ?? '["task_completed","task_failed"]',
      agentFilter: body.agentFilter ?? null,
      minSeverity: minSeverity ?? null,
      enabled: body.enabled ?? true,
    },
  })
  try {
    await storeWebhookUrl(channel.id, body.webhookUrl)
  } catch (e) {
    await prisma.notificationChannel.delete({ where: { id: channel.id } }).catch(() => undefined)
    await removeWebhookUrl(channel.id)
    return NextResponse.json({ error: `${vaultWriteErrorMessage(e)} (channel not created)` }, { status: 502 })
  }

  return NextResponse.json(publicChannel(channel), { status: 201 })
}
