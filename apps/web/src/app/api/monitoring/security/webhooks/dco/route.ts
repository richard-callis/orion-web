/**
 * POST /api/monitoring/security/webhooks/dco: signed Vector batches (docs/design/dco-visibility.md §7, §10).
 * Envelope and HMAC are the host-agent route's: { sig: "sha256=<hex>", payload: "<json string>" }, secret FLOW_WEBHOOK_SECRET.
 * Payload: { type: 'flows', batch_id, exporter, records: [...] } or { type: 'heartbeat', batch_id, input, last_line_at }.
 * No replay window (Vector cannot sign a timestamp); a batch_id seen inside the dedup window is refused with 409.
 */
import { NextRequest, NextResponse } from 'next/server'
import { checkWebhookBodySize, shouldAcceptUnauthenticated, verifyWebhookHmac, warnMissingWebhookSecret, WEBHOOK_MAX_BODY_BYTES } from '@/lib/security/webhook-auth'
import { applyHeartbeat, claimBatch, flowBatchSchema, getFlowSettings, ingestFlows, releaseBatch, resolveExporter, touchFlowHealth } from '@/lib/security/dco-flows'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

const fail = (error: string, status: number) => NextResponse.json({ error }, { status })

export async function POST(req: NextRequest) {
  const size = checkWebhookBodySize(req)
  if (!size.ok) return size.reason === 'too_large' ? fail(`Request body exceeds ${WEBHOOK_MAX_BODY_BYTES} bytes`, 413) : fail('Content-Length header required', 411)

  let env: { sig?: string; payload?: string } | null
  try { env = JSON.parse(await req.text()) } catch { return fail('Invalid JSON', 400) }
  if (!env || typeof env !== 'object') return fail('Invalid JSON', 400)

  const secret = process.env.FLOW_WEBHOOK_SECRET
  if (!secret) {
    if (warnMissingWebhookSecret('dco', 'FLOW_WEBHOOK_SECRET')) return fail('Webhook secret not configured (server misconfigured)', 500)
    if (!shouldAcceptUnauthenticated()) return fail('Webhook secret not configured', 403)
  } else if (typeof env.payload !== 'string' || (env.sig !== undefined && typeof env.sig !== 'string') || !env.payload || !verifyWebhookHmac(secret, env.payload, env.sig ?? null)) {
    return fail('Invalid signature', 401)
  }

  let json: unknown
  try { json = JSON.parse(env.payload ?? '') } catch { return fail('Invalid batch format', 400) }
  const parsed = flowBatchSchema.safeParse(json)
  if (!parsed.success) return fail(`Invalid batch format: ${parsed.error.issues.slice(0, 5).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 400)
  const batch = parsed.data

  const now = new Date()
  const settings = await getFlowSettings()
  // An unknown exporter is refused before the batch id is claimed, so nothing is stored or refreshed for it.
  const exporter = batch.type === 'flows' ? await resolveExporter(batch.exporter) : null
  if (batch.type === 'flows' && !exporter) return fail(`Unknown exporter ${batch.exporter} (not a network device or k8s node address in inventory)`, 403)
  if (batch.type === 'heartbeat') {
    if (!(await claimBatch(batch.batch_id, settings.batchDedupHours, now))) return fail('Duplicate batch_id', 409)
    try {
      return NextResponse.json({ received: true, batch_id: batch.batch_id, sources: await applyHeartbeat(batch.input, batch.last_line_at, now) })
    } catch (err) {
      await releaseBatch(batch.batch_id).catch(() => {}) // let Vector's retry through
      console.error('[dco-webhook] heartbeat failed:', err)
      return fail('Batch processing failed', 500)
    }
  }
  // The batch id is claimed inside the rollup transaction: a failed ingest leaves no claim, a committed one is never counted twice.
  let result
  try { result = await ingestFlows(batch, settings) } catch (err) {
    console.error('[dco-webhook] batch failed:', err)
    return fail('Batch processing failed', 500)
  }
  if (result.duplicate) return fail('Duplicate batch_id', 409)
  // Health follows the exporter, never the goflow2 input heartbeat, so a silent gateway goes stale while nodes keep sending.
  // An empty batch proves nothing about the exporter. Best-effort: the rollup is committed, so a failure here must not make Vector retry it.
  if (result.records > 0) await touchFlowHealth(exporter!, now).catch(err => console.error('[dco-webhook] health update failed:', err))
  return NextResponse.json({ received: true, batch_id: batch.batch_id, records: result.records, rows: result.rows })
}
