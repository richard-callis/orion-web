/**
 * Redis-backed sliding window rate limiter.
 * SOC2: [M-003] Replaces in-memory Map with Redis for distributed rate limiting.
 * SOC2: [M-006] Provides IP extraction helper that reads x-forwarded-for first
 * so rate limiting works correctly in self-hosted Node deployments behind a proxy.
 *
 * Uses a sorted set per key: timestamps as members scored by epoch_ms.
 * On each request:
 *   1. ZREMRANGEBYSCORE to evict expired entries
 *   2. ZCARD to count entries in window
 *   3. ZADD to record new request
 *   4. EXPIRE for auto-cleanup
 *
 * Configuration:
 *   REDIS_URL — Redis connection string (e.g. "redis://host:6379/0")
 *   UPSTASH_REDIS_URL — Upstash Redis URL (fallback)
 *   REDIS_SENTINEL_MASTER — Redis Sentinel master name (optional, enables Sentinel)
 *   REDIS_SENTINEL_NODES — Comma-separated Sentinel nodes (optional)
 *   REDIS_SENTINEL_PASSWORD — Sentinel password (optional)
 *   REDIS_PASSWORD — Redis password (optional)
 *   If REDIS_URL is not set or Redis is unavailable, falls back to in-memory Map.
 */

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  resetAt: Date
  limit: number
}

// ─── In-memory fallback ───────────────────────────────────────────────────────

const fallbackStore = new Map<string, number[]>()

export function fallbackRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
): RateLimitResult {
  const now = Date.now()
  const windowStart = now - windowMs

  const existing = fallbackStore.get(key) || []
  const recent = existing.filter((t: any) => t > windowStart)

  const allowed = recent.length < maxRequests

  if (allowed) {
    recent.push(now)
  }

  fallbackStore.set(key, recent)

  if (recent.length % 100 === 0) {
    const cutoff = now - windowMs * 2
    for (const [k, timestamps] of fallbackStore) {
      const filtered = timestamps.filter((t: any) => t > cutoff)
      if (filtered.length === 0) {
        fallbackStore.delete(k)
      } else {
        fallbackStore.set(k, filtered)
      }
    }
  }

  const resetAt = new Date(recent.length > 0 ? recent[0] + windowMs : now + windowMs)
  const remaining = Math.max(0, maxRequests - recent.length)

  return { allowed, remaining, resetAt, limit: maxRequests }
}

// ─── Redis implementation ─────────────────────────────────────────────────────

let redisAvailable = false
let Redis: any = null

let redisClient: any = null
const redisUrls = [
  process.env.REDIS_URL,
  process.env.UPSTASH_REDIS_URL,
  'redis://localhost:6379/0',
]

// Fail fast when Redis is unreachable: ioredis' defaults retry/queue commands
// indefinitely, which stalled every rate-limited request during an outage.
const CONNECT_OPTS = { connectTimeout: 2_000, maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: true }
const PING_TIMEOUT_MS = 2_500
// After a failed init, serve from the in-memory fallback for a while instead of
// re-attempting a connection on every request.
const INIT_BACKOFF_MS = 30_000
let nextInitAttempt = 0

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([
    p,
    new Promise<T>((_, reject) => { t = setTimeout(() => reject(new Error('redis ping timed out')), ms) }),
  ]).finally(() => clearTimeout(t))
}

async function initRedisClient(): Promise<boolean> {
  if (redisClient) return true
  if (Date.now() < nextInitAttempt) return false

  try {
    // Lazy-load ioredis to avoid startup cost
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ioredis = await import('ioredis')
    Redis = ioredis.default || ioredis
  } catch {
    return false
  }

  try {
    // Check for Sentinel configuration
    const sentinelMaster = process.env.REDIS_SENTINEL_MASTER
    const sentinelNodes = process.env.REDIS_SENTINEL_NODES

    if (sentinelMaster && sentinelNodes) {
      // Parse Sentinel nodes: "host1:26379,host2:26379"
      const nodes = sentinelNodes.split(',').map((node) => {
        const [host, port] = node.trim().split(':')
        return { host, port: parseInt(port || '26379', 10) }
      })

      redisClient = new Redis({
        sentinels: nodes,
        name: sentinelMaster,
        db: 0,
        // Sentinel connection options
        sentinelPassword: process.env.REDIS_SENTINEL_PASSWORD,
        password: process.env.REDIS_PASSWORD,
        ...CONNECT_OPTS,
      })
    } else {
      const url = redisUrls.find((u: any) => u && u.trim())
      if (!url) return false
      redisClient = new Redis(url, CONNECT_OPTS)
    }
    // Swallow client 'error' events — failures surface via the ping below.
    redisClient.on?.('error', () => {})

    // Test the connection (bounded — never hang the caller)
    await withTimeout(redisClient.connect().then(() => redisClient.ping()), PING_TIMEOUT_MS)
    redisAvailable = true
    // MAJOR fix: clear stale in-memory fallback state on Redis reconnect.
    // Traffic that accumulated in fallbackStore during an outage is not
    // double-counted (each request hit exactly one store), but stale entries
    // linger indefinitely for low-traffic keys that never hit the cleanup
    // threshold, causing a slow memory leak.
    if (fallbackStore.size > 0) fallbackStore.clear()
    return true
  } catch (error) {
    // Tear the failed client down: dropping the reference alone left ioredis
    // reconnecting (and logging) forever, and every later call while Redis was
    // down leaked another such client.
    try { redisClient?.disconnect() } catch { /* already closed */ }
    redisClient = null
    redisAvailable = false
    nextInitAttempt = Date.now() + INIT_BACKOFF_MS
    return false
  }
}

/**
 * Redis-backed sliding window rate limiter.
 * Falls back to in-memory if Redis is unavailable.
 *
 * @param key Unique identifier for the rate limit (e.g., "rate-limit:ip:192.168.1.1:/api/chat")
 * @param maxRequests Maximum requests allowed in the window
 * @param windowMs Time window in milliseconds
 * @returns Rate limit result with allowed status, remaining count, and reset time
 */
export async function rateLimitRedis(
  key: string,
  maxRequests: number,
  windowMs: number,
): Promise<RateLimitResult> {
  if (!redisAvailable) {
    const ok = await initRedisClient()
    if (!ok) return fallbackRateLimit(key, maxRequests, windowMs)
  }

  if (!redisClient) return fallbackRateLimit(key, maxRequests, windowMs)

  try {
    const now = Date.now()
    const luaScript = `
      local key = KEYS[1]
      local now = tonumber(ARGV[1])
      local window_ms = tonumber(ARGV[2])
      local max_requests = tonumber(ARGV[3])

      -- Remove expired entries
      redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window_ms)

      -- Count current entries in window
      local count = redis.call('ZCARD', key)

      if count >= max_requests then
        -- Return: allowed (0), count, oldest timestamp
        local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
        local reset_ts = oldest[2] and (tonumber(oldest[2]) + window_ms) or (now + window_ms)
        return {0, count, reset_ts}
      end

      -- Add current request with a strictly unique member via monotonic INCR.
      -- math.random is NOT safe: Redis deterministically re-seeds Lua's RNG per
      -- EVAL call, so concurrent scripts in the same ms produce identical members.
      -- redis.call('TIME') microseconds are still collision-prone under heavy load.
      -- INCR on a per-key sequence counter is collision-free and replication-safe.
      local seq = redis.call('INCR', key .. ':seq')
      redis.call('EXPIRE', key .. ':seq', math.ceil((window_ms * 2) / 1000))
      redis.call('ZADD', key, now, now .. ':' .. seq)

      -- Set TTL to 2x window for auto-cleanup
      redis.call('EXPIRE', key, math.ceil((window_ms * 2) / 1000))

      -- Return: allowed (1), count after increment, window reset timestamp
      return {1, count + 1, now + window_ms}
    `

    const result = await redisClient.eval(luaScript, 1, key, String(now), String(windowMs), String(maxRequests))

    if (!Array.isArray(result) || result.length < 3) {
      return fallbackRateLimit(key, maxRequests, windowMs)
    }

    const [allowed, count, resetTs] = result as [number, number, number]
    const remaining = Math.max(0, maxRequests - count)
    const resetAt = new Date(resetTs)

    return {
      allowed: allowed === 1,
      remaining,
      resetAt,
      limit: maxRequests,
    }
  } catch (error) {
    try { redisClient?.disconnect() } catch { /* already closed */ }
    redisAvailable = false
    redisClient = null
    return fallbackRateLimit(key, maxRequests, windowMs)
  }
}

/** The shared Redis client, or null when Redis is unavailable (callers fall back to their own state). */
export async function getRedisClient(): Promise<any | null> {
  if (!redisAvailable && !(await initRedisClient())) return null
  return redisClient
}

/**
 * Get Redis connection status for health checks.
 */
export async function getRedisStatus(): Promise<{
  available: boolean
  url?: string
  sentinel?: { master: string; nodes: string[] }
}> {
  if (redisAvailable) return { available: true }

  const initOk = await initRedisClient()
  if (initOk) return { available: true }

  const sentinelMaster = process.env.REDIS_SENTINEL_MASTER
  const sentinelNodes = process.env.REDIS_SENTINEL_NODES

  if (sentinelMaster && sentinelNodes) {
    return {
      available: false,
      sentinel: {
        master: sentinelMaster,
        nodes: sentinelNodes.split(',').map((n: any) => n.trim()),
      },
    }
  }

  return {
    available: false,
    url: redisUrls.find((u: any) => u && u.trim()) || undefined,
  }
}

// ─── IP extraction for rate limiting ─────────────────────────────────────────

/**
 * Number of trusted reverse-proxy hops in front of ORION (TRUSTED_PROXY_COUNT,
 * default 1 = Traefik). 0 means ORION is reached directly and x-forwarded-for is
 * entirely client-controlled. Invalid values fall back to 1.
 */
export function getTrustedProxyCount(): number {
  const raw = process.env.TRUSTED_PROXY_COUNT
  if (raw === undefined || raw.trim() === '') return 1
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : 1
}

/**
 * SOC2: [M-006] Extract the real client IP for rate limiting.
 *
 * Next.js only sets req.ip in the Edge runtime. In self-hosted Node.js
 * deployments req.ip is always undefined, so we read x-forwarded-for.
 *
 * SOC2: [H-002] Each trusted proxy APPENDS the address of the peer it received
 * the connection from (Next.js itself only sets x-forwarded-for when absent). So
 * with N trusted proxies the client address is the Nth entry from the right, and
 * everything to its left was supplied by the client and cannot be trusted:
 *
 *   TRUSTED_PROXY_COUNT=1, header "6.6.6.6, 1.2.3.4"
 *     - "1.2.3.4" was appended by Traefik (the real client)
 *     - "6.6.6.6" was sent by the client (spoofed) → ignored
 *
 * The previous implementation took index len - N - 1, i.e. the spoofable entry,
 * and `parseInt(...) || 1` made TRUSTED_PROXY_COUNT=0 impossible to set.
 *
 * With TRUSTED_PROXY_COUNT=0 the header is ignored entirely. Falls back to req.ip
 * (Edge runtime) then 'unknown'.
 */
export function getClientIpForRateLimit(req: import('next/server').NextRequest): string {
  const trustedProxyCount = getTrustedProxyCount()
  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded && trustedProxyCount > 0) {
    const ips = forwarded.split(',').map((s) => s.trim()).filter(Boolean)
    if (ips.length > 0) {
      // Fewer entries than trusted hops means a misconfigured count; the leftmost
      // entry is then the best (proxy-supplied) value available.
      const idx = Math.max(0, ips.length - trustedProxyCount)
      return ips[idx]
    }
  }
  return (req as any).ip ?? 'unknown'
}
