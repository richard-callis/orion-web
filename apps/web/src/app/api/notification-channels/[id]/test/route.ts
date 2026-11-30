import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAdmin } from '@/lib/auth'
import { isPrivateUrl } from '@/lib/ssrf-guard'
import { resolveWebhookUrl, validateWebhookUrl } from '@/lib/notification-secrets'
import { buildAlertPayload, postDiscordWebhook } from '@/lib/security/discord-alert'
import { isAttestedPrivate } from '@/lib/security/discord-attestation'

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try { await requireAdmin() } catch {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  }

  const channel = await prisma.notificationChannel.findUnique({ where: { id: (await params).id } })
  if (!channel) return NextResponse.json({ ok: false, error: 'Channel not found' }, { status: 404 })

  const url = await resolveWebhookUrl(channel)
  if (!url) return NextResponse.json({ ok: false, error: 'Webhook URL is not available (check Vault)' }, { status: 502 })

  if (channel.type === 'discord') {
    const urlError = await validateWebhookUrl('discord', url)
    if (urlError) return NextResponse.json({ ok: false, error: urlError }, { status: 400 })
  }
  if (await isPrivateUrl(url)) {
    return NextResponse.json({ ok: false, error: 'Webhook URL targets a private/internal address' }, { status: 400 })
  }

  let payload: object

  if (channel.type === 'slack') {
    payload = {
      attachments: [{
        color: 'good',
        title: '✅ ORION Test Notification',
        text: `This is a test from channel *${channel.name}*. Your Slack integration is working!`,
        ts: Math.floor(Date.now() / 1000),
      }],
    }
  } else if (channel.type === 'discord') {
    const base = (process.env.ORION_PUBLIC_URL || process.env.NEXTAUTH_URL || '').replace(/\/$/, '')
    const res = await postDiscordWebhook(url, buildAlertPayload({
      title: '✅ ORION Test Notification',
      body: `This is a test from channel **${channel.name}**. Your Discord integration is working!`,
      severity: 0,
      test: true,
      source: 'orion-test',
      link: base ? `${base}/notification-channels` : undefined,
    }))
    if (!res.ok) return NextResponse.json({ ok: false, error: res.error })
    const attested = await isAttestedPrivate(channel.id, url)
    return NextResponse.json(attested ? { ok: true } : { ok: true, warning: 'Channel not attested private: security alerts are not delivered to it' })
  } else {
    payload = {
      event: 'test',
      channelName: channel.name,
      message: 'This is a test notification from ORION.',
      timestamp: new Date().toISOString(),
    }
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return NextResponse.json({ ok: false, error: `Webhook returned ${res.status}: ${text.slice(0, 200)}` })
    }
    return NextResponse.json({ ok: true })
  } catch (e) {
    return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) })
  }
}
