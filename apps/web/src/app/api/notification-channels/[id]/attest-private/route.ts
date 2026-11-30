import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { resolveWebhookUrl } from '@/lib/notification-secrets'
import { attestChannelPrivate, isAttestedPrivate } from '@/lib/security/discord-attestation'

/** Whether the channel's current webhook is attested private ("attested, not verified": D8 replaces the attestation with a check). */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try { await requireAdmin() } catch { return NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  const ch = await prisma.notificationChannel.findUnique({ where: { id: (await params).id } })
  if (!ch) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (ch.type !== 'discord') return NextResponse.json({ error: 'Only Discord channels are attested' }, { status: 400 })
  const url = await resolveWebhookUrl(ch)
  return NextResponse.json({ attested: !!url && await isAttestedPrivate(ch.id, url) })
}

/** An admin attests that the channel behind this Discord webhook is private to chosen people. Audited; bound to the current webhook. */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  let admin
  try { admin = await requireAdmin() } catch { return NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  const ch = await prisma.notificationChannel.findUnique({ where: { id: (await params).id } })
  if (!ch) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (ch.type !== 'discord') return NextResponse.json({ error: 'Only Discord channels are attested' }, { status: 400 })
  const url = await resolveWebhookUrl(ch)
  if (!url) return NextResponse.json({ error: 'Webhook URL is not available (check Vault)' }, { status: 502 })
  try { await attestChannelPrivate(ch.id, url, { id: admin.id, role: admin.role }) } catch (e) {
    if (e instanceof Error && e.message === 'Not a Discord webhook URL') return NextResponse.json({ error: e.message }, { status: 400 })
    return NextResponse.json({ error: 'Could not record the attestation' }, { status: 500 })
  }
  return NextResponse.json({ ok: true })
}
