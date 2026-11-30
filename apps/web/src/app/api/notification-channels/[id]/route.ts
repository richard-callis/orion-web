import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import {
  eventsTypeError, isLegacyUrl, maskUrl, parseMinSeverity, publicChannel, removeWebhookUrl, resolveWebhookUrl,
  storeWebhookUrl, validateWebhookUrl, vaultWriteErrorMessage,
} from '@/lib/notification-secrets'
import { attestationKey, PATH_B_PURPOSE_PREFIX } from '@/lib/security/discord-attestation'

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
  const type = body.type ?? existing.type
  const typeError = eventsTypeError(type, body.events ?? (body.type !== undefined ? existing.events : undefined))
  if (typeError) return NextResponse.json({ error: typeError }, { status: 400 })
  // A new URL, or the legacy URL being moved, ends up in Vault; the DB keeps a masked hint.
  const newUrl = body.webhookUrl?.trim() || (body.moveToVault && isLegacyUrl(existing.webhookUrl) ? existing.webhookUrl.trim() : undefined)
  if (newUrl) {
    const urlError = await validateWebhookUrl(type, newUrl)
    if (urlError) return NextResponse.json({ error: urlError }, { status: 400 })
    try { await storeWebhookUrl(id, newUrl, { purgeOld: !isLegacyUrl(existing.webhookUrl) }) } catch (e) {
      return NextResponse.json({ error: vaultWriteErrorMessage(e) }, { status: 502 })
    }
  } else if (body.type !== undefined && body.type !== existing.type) {
    // Changing the type without a new URL: the current URL must be valid for the new type.
    const current = await resolveWebhookUrl(existing)
    if (!current) return NextResponse.json({ error: 'Webhook URL is not available (check Vault)' }, { status: 502 })
    const urlError = await validateWebhookUrl(body.type, current)
    if (urlError) return NextResponse.json({ error: urlError }, { status: 400 })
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
  if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  await prisma.notificationChannel.delete({ where: { id } })
  // Discord path B leftovers: the dedup placeholder channel (its messages cascade) and the private-channel attestation.
  await prisma.discordChannel.deleteMany({ where: { purposeKey: `${PATH_B_PURPOSE_PREFIX}${id}` } })
  await prisma.systemSetting.deleteMany({ where: { key: attestationKey(id) } })
  if (!isLegacyUrl(existing.webhookUrl)) await removeWebhookUrl(id)
  return new NextResponse(null, { status: 204 })
}
