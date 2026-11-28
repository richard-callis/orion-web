/**
 * GET /api/chatrooms/[id]/stream
 *
 * Server-Sent Events (SSE) endpoint for real-time chat messages.
 *
 * Flow:
 * 1. Client opens EventSource connection
 * 2. Server subscribes to Redis pub/sub channel for this room
 * 3. When messages are created, they're published to Redis
 * 4. SSE sends messages to client in real-time
 * 5. Client updates UI without polling
 *
 * Fallback: If Redis is unavailable, SSE still works but client falls back to polling.
 */

import { NextRequest, NextResponse } from 'next/server'
import { getRoomMember, requireRoomMember } from '@/lib/room-access'
import { subscribeToChatRoom } from '@/lib/chat-redis'

export const runtime = 'nodejs' // SSE requires Node.js runtime
export const maxDuration = 60 // 60 second timeout (clients should reconnect)
/** How often an open stream re-checks membership (a kicked/left member is cut off). */
const MEMBERSHIP_RECHECK_MS = 30_000

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id: roomId } = await params

  // B2 fix: membership required (was: any session could subscribe to any room,
  // including the security room's incident feed). No admin bypass.
  const access = await requireRoomMember(roomId)
  if (access instanceof NextResponse) return access

  // Create SSE stream
  const encoder = new TextEncoder()
  let unsubscribe: (() => Promise<void>) | null = null
  let recheck: ReturnType<typeof setInterval> | null = null
  const cleanup = () => {
    if (recheck) clearInterval(recheck)
    recheck = null
    if (unsubscribe) {
      unsubscribe().catch((e) => {
        console.error('[SSE] Error unsubscribing:', e)
      })
      unsubscribe = null
    }
  }

  const stream = new ReadableStream({
    async start(controller) {
      // Membership is re-checked while the stream is open, not only when it opens.
      recheck = setInterval(() => {
        getRoomMember(roomId, access.userId).then((member) => {
          if (member || !recheck) return
          cleanup()
          try { controller.close() } catch { /* already closed */ }
        }).catch(() => { /* transient DB error: keep the stream, retry next tick */ })
      }, MEMBERSHIP_RECHECK_MS)
      try {
        // Send initial connected message
        controller.enqueue(encoder.encode('data: {"type":"connected"}\n\n'))

        // Subscribe to Redis pub/sub
        unsubscribe = await subscribeToChatRoom(roomId, (message) => {
          try {
            const data = JSON.stringify(message)
            controller.enqueue(encoder.encode(`data: ${data}\n\n`))
          } catch (e) {
            console.error('[SSE] Error encoding message:', e)
          }
        })
      } catch (error) {
        console.error('[SSE] Stream start error:', error)
        cleanup()
        controller.error(error)
      }
    },

    cancel() {
      // Cleanup when client disconnects
      cleanup()
    },
  })

  return new NextResponse(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no', // Disable buffering in nginx/proxies
    },
  })
}
