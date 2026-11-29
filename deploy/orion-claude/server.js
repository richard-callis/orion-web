/**
 * orion-claude — persistent Claude Code sidecar for ORION
 *
 * All Claude Code SDK calls go through this service. The OAuth token
 * never leaves this container — ORION sends prompts here, we run them
 * with the SDK, and stream results back as NDJSON.
 *
 * Endpoints:
 *   GET  /health             — liveness probe
 *   GET  /auth/status        — credential validity + expiry
 *   POST /auth/login         — start claude login, return auth URL when available
 *   POST /auth/code          — send code to running login process via stdin
 *   GET  /auth/poll          — poll login output + status
 *   POST /auth/cancel        — kill any running login process
 *   POST /auth/credentials   — store pasted credentials directly
 *   POST /auth/setup-token[/code|/cancel|/take] + GET /auth/setup-token/poll
 *                            — `claude setup-token` flow; poll is redacted, only
 *                              /take (x-mcp-token gated) returns the token
 *   POST /run                — execute a query(), stream SDK events as NDJSON
 *   POST /run/collect        — execute a query(), return full text (+ usage) as JSON
 *
 * Run requests are structured for prompt caching (see prompt.js):
 *   { system, context?, messages: [{role, content, name?}], transcript?: 'chat'|'room',
 *     model?, maxTurns?, allowedTools?, agentId?, roomId?, mcpToken? }
 * The legacy { prompt, systemPrompt } shape is still accepted.
 */

const http       = require('http')
const fs         = require('fs')
const os         = require('os')
const path       = require('path')
const pty        = require('node-pty')
const { execFile, execFileSync } = require('child_process')
const { resolvePrompt, toolArgs, mcpTokenFor, parseUsage, buildClaudeEnv } = require('./prompt')
const { SetupTokenFlow, tokenMatches } = require('./setup-token')
const { createHash } = require('crypto')

const PORT        = parseInt(process.env.PORT || '3100', 10)
const CLAUDE_HOME = process.env.CLAUDE_HOME || '/root/.claude'
const ORION_URL   = process.env.ORION_URL   || 'http://orion:3000'
const MCP_TOKEN   = process.env.ORION_MCP_TOKEN || ''
const CREDS_PATH = path.join(CLAUDE_HOME, '.credentials.json')

// ── Login state ───────────────────────────────────────────────────────────────

let loginProc   = null   // child_process
let loginOutput = ''     // accumulated stdout+stderr
let loginStatus = 'idle' // idle | starting | waiting | completing | done | error

function resetLogin() {
  if (loginProc) { try { loginProc.kill() } catch {} }
  loginProc   = null
  loginOutput = ''
  loginStatus = 'idle'
}

// `claude setup-token`: long-lived token, handed to the web container, which stores it in Vault
const setupFlow = new SetupTokenFlow((args) => pty.spawn('claude', args, {
  // Very wide terminal so the CLI never hard-wraps the URL or the token
  name: 'xterm-color', cols: 1000, rows: 30,
  env: { ...process.env, HOME: '/root', TERM: 'xterm-color' },
}))

function isWebCaller(req) {
  return tokenMatches(req.headers['x-mcp-token'], MCP_TOKEN)
}

// Strip ANSI escape sequences from PTY output for clean URL extraction
function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
}

function extractUrl(text) {
  const m = text.match(/https:\/\/[^\s\n]+/)
  return m ? m[0] : null
}

// ── Claude CLI subprocess helper ──────────────────────────────────────────────

function sanitizeModel(model) {
  if (typeof model !== 'string') return null
  const trimmed = model.trim()
  // allow common model identifier characters only
  if (!/^[a-zA-Z0-9._:-]{1,100}$/.test(trimmed)) return null
  return trimmed
}

function sanitizeMaxTurns(maxTurns, fallback = 20) {
  const n = Number(maxTurns)
  if (!Number.isFinite(n)) return fallback
  const i = Math.trunc(n)
  if (i < 1) return 1
  if (i > 200) return 200
  return i
}

/**
 * Write a temporary directory containing .mcp.json so the claude CLI can call
 * ORION tools via MCP for this agent. roomId is optional — task runners supply
 * only agentId; chat rooms supply both agentId and roomId.
 * Returns the temp dir path — caller must clean it up after execFile completes.
 */
function writeMcpDir(agentId, roomId, token) {
  const params = new URLSearchParams({ agentId })
  if (roomId) params.set('roomId', roomId)
  const url = `${ORION_URL}/api/mcp?${params.toString()}`
  const config = {
    mcpServers: {
      orion: {
        type: 'http',
        url,
        ...(token ? { headers: { 'x-mcp-token': token } } : {}),
      },
    },
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-mcp-'))
  fs.writeFileSync(path.join(tmpDir, '.mcp.json'), JSON.stringify(config, null, 2))
  return tmpDir
}

// Whether the installed CLI supports a flag (cached; checked lazily on first run).
const _flagSupport = new Map()
function cliSupports(flag) {
  if (!_flagSupport.has(flag)) {
    let help = ''
    try { help = execFileSync('claude', ['--help'], { timeout: 5000, stdio: 'pipe' }).toString() } catch {}
    _flagSupport.set(flag, help.includes(flag))
  }
  return _flagSupport.get(flag)
}

/**
 * Call the `claude` CLI as a subprocess — same approach as the Discord bot.
 * Strips ANTHROPIC_API_KEY and CLAUDECODE from env to force OAuth credential use.
 * When agentId is provided, writes a per-request .mcp.json so Claude can call
 * ORION tools natively via MCP. roomId is optional (chat rooms only).
 * Resolves with the CLI's JSON stdout.
 */
function runClaude(prompt, { systemPrompt, model, maxTurns = 20, timeout = 120000, agentId, roomId, allowedTools, mcpToken, oauthToken } = {}) {
  return new Promise((resolve, reject) => {
    const safeModel       = sanitizeModel(model)
    const useMcp          = !!agentId
    const safeMaxTurns    = sanitizeMaxTurns(maxTurns, useMcp ? 10 : 1)

    const args = ['-p', String(prompt || ''), '--output-format', 'json']
    if (safeModel)    args.push('--model', safeModel)
    if (systemPrompt) args.push('--append-system-prompt', systemPrompt)
    args.push('--max-turns', String(safeMaxTurns))
    // Keep the system prompt identical across requests (MCP runs get a fresh temp cwd each time)
    if (cliSupports('--exclude-dynamic-system-prompt-sections')) args.push('--exclude-dynamic-system-prompt-sections')
    // Variadic --allowedTools goes last so it can't swallow other flags' values
    args.push(...toolArgs(allowedTools))

    const env = buildClaudeEnv(oauthToken)

    // Per-request MCP dir: claude picks up .mcp.json from cwd
    let tmpDir = null
    let cwd    = undefined
    if (useMcp) {
      try {
        tmpDir = writeMcpDir(agentId, roomId, mcpToken || MCP_TOKEN)
        cwd    = tmpDir
        console.log(`[orion-claude] MCP enabled — agent=${agentId}${roomId ? ` room=${roomId}` : ''} url=${ORION_URL}/api/mcp`)
      } catch (e) {
        console.error('[orion-claude] Failed to write MCP config, falling back to no-tools:', e.message)
      }
    }

    const child = execFile('claude', args, { env, timeout, maxBuffer: 10 * 1024 * 1024, cwd }, (err, stdout, stderr) => {
      // Always clean up the temp dir
      if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {} }
      if (err) {
        // Include stderr so callers see the real Claude error (auth failure, bad model, etc.)
        const detail = (stderr?.trim() || err.message).slice(0, 2000)
        console.error('[orion-claude] claude CLI error:', detail.slice(0, 400))
        return reject(new Error(detail))
      }
      resolve(stdout)
    })
    child.unref()
  })
}

// ── Auth helpers ──────────────────────────────────────────────────────────────

let _binaryAvailable = null
let _binaryCheckedAt = 0
const BINARY_RECHECK_NEG_MS = 2 * 60 * 1000  // re-check negatives every 2 min

function isBinaryAvailable() {
  const now = Date.now()
  if (_binaryAvailable === true) return true  // permanent positive cache
  if (_binaryAvailable === false && (now - _binaryCheckedAt) < BINARY_RECHECK_NEG_MS) return false
  try {
    execFileSync('claude', ['--version'], { timeout: 1500, stdio: 'pipe' })
    _binaryAvailable = true
  } catch {
    _binaryAvailable = false
  }
  _binaryCheckedAt = now
  return _binaryAvailable
}

/** Live probe cache — valid for 5 minutes to avoid burning Claude credits on every status poll. */
let _probeCache = null  // { ok: boolean, error?: string, checkedAt: number, fp: string } — fp fingerprints the token probed
const PROBE_TTL_MS = 5 * 60 * 1000

let _probeInFlight = null  // single-flight: deduplicate concurrent probe calls

async function runLiveProbe(oauthToken) {
  const now = Date.now()
  const fp  = createHash('sha256').update(oauthToken || '').digest('hex').slice(0, 16)
  if (_probeCache && _probeCache.fp === fp && (now - _probeCache.checkedAt) < PROBE_TTL_MS) return _probeCache
  if (_probeInFlight && _probeInFlight.fp === fp) return _probeInFlight.promise
  const promise = (async () => {
    try {
      const stdout = await runClaude('Reply with exactly: OK', { maxTurns: 1, timeout: 30000, oauthToken })
      let text = stdout.trim()
      try { const p = JSON.parse(stdout); text = p?.result ?? p?.text ?? text } catch {}
      _probeCache = { ok: !!text, checkedAt: Date.now(), fp }
      console.log('[orion-claude] live probe: OK')
    } catch (err) {
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300)
      _probeCache = { ok: false, error: 'Live probe failed', checkedAt: Date.now(), fp }
      console.warn('[orion-claude] live probe failed:', errMsg)
    } finally {
      if (_probeInFlight && _probeInFlight.promise === promise) _probeInFlight = null
    }
    return _probeCache
  })()
  _probeInFlight = { fp, promise }
  return promise
}

function getCredStatus() {
  try {
    const raw    = fs.readFileSync(CREDS_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    const oauth  = parsed?.claudeAiOauth
    const token  = oauth?.accessToken
    const exp    = oauth?.expiresAt

    if (!token) return { authenticated: false, valid: false, reason: 'No access token', binaryAvailable: isBinaryAvailable() }

    const valid = !exp || exp > Date.now()
    return {
      authenticated: true,
      valid,
      expiresAt: exp ? new Date(exp).toISOString() : null,
      reason: valid ? null : 'Token expired',
      binaryAvailable: isBinaryAvailable(),
    }
  } catch {
    return { authenticated: false, valid: false, reason: 'No credentials file', binaryAvailable: isBinaryAvailable() }
  }
}

// ── HTTP server ───────────────────────────────────────────────────────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end',  () => resolve(data))
    req.on('error', reject)
  })
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
  res.end(JSON.stringify(body))
}

const server = http.createServer(async (req, res) => {
  const url    = req.url.split('?')[0]
  const method = req.method

  // CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Content-Type' })
    return res.end()
  }

  try {
    // ── GET /health ──────────────────────────────────────────────────────────
    if (method === 'GET' && url === '/health') {
      return json(res, 200, { ok: true })
    }

    // ── GET /auth/status ─────────────────────────────────────────────────────
    if (method === 'GET' && url === '/auth/status') {
      return json(res, 200, getCredStatus())
    }

    // ── POST /auth/login ─────────────────────────────────────────────────────
    if (method === 'POST' && url === '/auth/login') {
      // If already running, return current state
      if (loginProc && loginStatus !== 'done' && loginStatus !== 'error') {
        return json(res, 200, {
          status:    loginStatus,
          authUrl:   extractUrl(loginOutput),
          output:    loginOutput,
        })
      }

      resetLogin()
      loginStatus = 'starting'

      console.log('[orion-claude] Starting claude auth login (PTY)...')

      // Use a PTY so claude CLI sees a real terminal and displays the OAuth URL
      loginProc = pty.spawn('claude', ['auth', 'login'], {
        name: 'xterm-color',
        cols: 120,
        rows: 30,
        env: { ...process.env, HOME: '/root', TERM: 'xterm-color', COLORTERM: 'truecolor' },
      })

      loginProc.onData((chunk) => {
        const clean = stripAnsi(chunk)
        loginOutput += clean
        if (loginStatus === 'starting' && extractUrl(loginOutput)) {
          loginStatus = 'waiting'
          console.log('[orion-claude] Auth URL captured, waiting for code')
        }
        process.stdout.write('[pty] ' + clean.trim() + '\n')
      })

      loginProc.onExit(({ exitCode }) => {
        console.log('[orion-claude] claude auth login exited with code', exitCode)
        if (exitCode === 0) {
          loginStatus = 'done'
          // Copy credentials to shared volume path if needed
          const sharedPath = '/claude-creds/.credentials.json'
          try {
            fs.mkdirSync('/claude-creds', { recursive: true })
            fs.copyFileSync(CREDS_PATH, sharedPath)
            console.log('[orion-claude] Credentials copied to shared volume')
          } catch (e) {
            console.log('[orion-claude] Could not copy to shared volume:', e.message)
          }
          _probeCache = null  // force fresh probe after successful login
        } else if (loginStatus !== 'done') {
          loginStatus = 'error'
        }
        loginProc = null
      })

      // Wait up to 5s for the URL to appear before responding
      let waited = 0
      while (!extractUrl(loginOutput) && waited < 5000 && loginStatus !== 'error') {
        await new Promise(r => setTimeout(r, 200))
        waited += 200
      }

      return json(res, 200, {
        status:  loginStatus,
        authUrl: extractUrl(loginOutput),
        output:  loginOutput,
      })
    }

    // ── POST /auth/code ──────────────────────────────────────────────────────
    if (method === 'POST' && url === '/auth/code') {
      const body = await readBody(req)
      const { code } = JSON.parse(body || '{}')
      const normalizedCode = String(code || '').trim()

      if (!normalizedCode) {
        return json(res, 400, { error: 'code is required' })
      }

      // Accept code#state format from the Claude OAuth callback page.
      if (!/^[A-Za-z0-9_#-]{4,256}$/.test(normalizedCode)) {
        return json(res, 400, { error: 'Invalid code format' })
      }

      if (!loginProc) {
        return json(res, 400, { error: 'No login in progress — start one first' })
      }

      console.log('[orion-claude] Sending code to PTY...')
      loginProc.write(normalizedCode + '\r')
      loginStatus = 'completing'

      // Give claude a moment to process
      await new Promise(r => setTimeout(r, 1000))

      return json(res, 200, {
        status: loginStatus,
        output: loginOutput,
      })
    }

    // ── GET /auth/poll ───────────────────────────────────────────────────────
    if (method === 'GET' && url === '/auth/poll') {
      return json(res, 200, {
        status:  loginStatus,
        authUrl: extractUrl(loginOutput),
        output:  loginOutput,
        creds:   getCredStatus(),
      })
    }

    // ── POST /auth/cancel ────────────────────────────────────────────────────
    if (method === 'POST' && url === '/auth/cancel') {
      resetLogin()
      return json(res, 200, { ok: true })
    }

    // ── setup-token flow ─────────────────────────────────────────────────────
    if (url.startsWith('/auth/setup-token')) {
      if (MCP_TOKEN === '') return json(res, 503, { error: 'ORION_MCP_TOKEN is not configured on orion-claude — re-run deploy/bootstrap.sh' })
      if (!isWebCaller(req)) return json(res, 403, { error: 'Forbidden' })
      const sub = url.slice('/auth/setup-token'.length)
      if (method === 'POST' && sub === '') {
        console.log('[orion-claude] Starting claude setup-token (PTY)...')
        const out = setupFlow.start()
        for (let i = 0; i < 25 && out.status === 'starting'; i++) { await new Promise(r => setTimeout(r, 200)); Object.assign(out, setupFlow.poll()) }
        return json(res, 200, out)
      }
      if (method === 'GET' && sub === '/poll') return json(res, 200, setupFlow.poll())
      if (method === 'POST' && sub === '/code') {
        const { code } = JSON.parse((await readBody(req)) || '{}')
        const r = setupFlow.code(code)
        if (r.error) return json(res, r.status, { error: r.error })
        await new Promise(r2 => setTimeout(r2, 1000))
        return json(res, 200, setupFlow.poll())
      }
      if (method === 'POST' && sub === '/cancel') { setupFlow.reset(); return json(res, 200, { ok: true }) }
      if (method === 'POST' && sub === '/take') {
        const token = setupFlow.take()
        if (!token) return json(res, 404, { error: 'No token captured' })
        _probeCache = null  // the next probe should use the new token
        return json(res, 200, { token })
      }
    }

    // ── GET /auth/probe ──────────────────────────────────────────────────────
    // Live end-to-end test: actually invokes the claude CLI and checks it succeeds.
    // Result is cached for 5 min so repeated calls don't burn credits.
    if (method === 'GET' && url === '/auth/probe') {
      if (!isBinaryAvailable()) {
        return json(res, 200, { ok: false, error: 'claude binary not found in PATH', checkedAt: Date.now() })
      }
      const { fp: _fp, ...result } = await runLiveProbe(req.headers['x-claude-oauth-token'])
      return json(res, 200, result)
    }

    // ── POST /auth/credentials ───────────────────────────────────────────────
    // Store pasted credentials directly to /root/.claude/.credentials.json
    if (method === 'POST' && url === '/auth/credentials') {
      const body = await readBody(req)
      const { credentials } = JSON.parse(body || '{}')
      if (!credentials?.claudeAiOauth?.accessToken) {
        return json(res, 400, { error: 'credentials.claudeAiOauth.accessToken required' })
      }
      fs.mkdirSync(CLAUDE_HOME, { recursive: true })
      fs.writeFileSync(CREDS_PATH, JSON.stringify(credentials, null, 2), 'utf8')
      _probeCache = null  // force fresh probe after credential change
      console.log('[orion-claude] Credentials stored via paste')
      return json(res, 200, { ok: true })
    }

    // ── POST /run ────────────────────────────────────────────────────────────
    // Execute a Claude Code query and stream SDK events back as NDJSON.
    // Each line is one JSON-serialised SDK event (assistant / user / result / error).
    if (method === 'POST' && url === '/run') {
      const body = await readBody(req)
      let opts
      try { opts = JSON.parse(body || '{}') } catch { return json(res, 400, { error: 'Invalid JSON' }) }

      res.writeHead(200, {
        'Content-Type': 'application/x-ndjson',
        'Transfer-Encoding': 'chunked',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      })

      try {
        const { prompt, systemPrompt } = resolvePrompt(opts)
        const stdout = await runClaude(prompt, {
          systemPrompt,
          model:        opts.model,
          maxTurns:     opts.maxTurns ?? 20,
          allowedTools: opts.allowedTools,
          oauthToken:   opts.oauthToken,
        })
        // Parse JSON output from claude --output-format json and re-emit as NDJSON events
        try {
          const parsed = JSON.parse(stdout)
          const text = parsed?.result ?? parsed?.text ?? stdout
          const usage = parseUsage(parsed)
          res.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n')
          res.write(JSON.stringify({ type: 'result', subtype: 'success', result: text, ...(usage && { usage }) }) + '\n')
        } catch {
          res.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: stdout }] } }) + '\n')
        }
      } catch (err) {
        try { res.write(JSON.stringify({ type: 'error', error: err instanceof Error ? err.message : String(err) }) + '\n') } catch {}
      }
      return res.end()
    }

    // ── POST /run/collect ────────────────────────────────────────────────────
    // Like /run but buffers the full text and returns it as JSON.
    // Used by the plan-reviewer and conversation summariser.
    if (method === 'POST' && url === '/run/collect') {
      const body = await readBody(req)
      let opts
      try { opts = JSON.parse(body || '{}') } catch { return json(res, 400, { error: 'Invalid JSON' }) }

      try {
        const useMcp = !!opts.agentId
        const { prompt, systemPrompt } = resolvePrompt(opts)
        const stdout = await runClaude(prompt, {
          systemPrompt,
          model:        opts.model,
          maxTurns:     opts.maxTurns ?? (useMcp ? 10 : 1),
          timeout:      useMcp ? 300000 : 120000,
          agentId:      opts.agentId,
          roomId:       opts.roomId,
          allowedTools: opts.allowedTools,
          mcpToken:     mcpTokenFor(opts, ''),
          oauthToken:   opts.oauthToken,
        })
        let text = stdout.trim()
        let usage
        try {
          const parsed = JSON.parse(stdout)
          text = parsed?.result ?? parsed?.text ?? stdout.trim()
          usage = parseUsage(parsed)
        } catch { /* plain text output */ }
        return json(res, 200, { text, ...(usage && { usage }) })
      } catch (err) {
        return json(res, 500, { error: err instanceof Error ? err.message : String(err) })
      }
    }

    json(res, 404, { error: 'Not found' })
  } catch (err) {
    console.error('[orion-claude] Error:', err)
    json(res, 500, { error: err.message })
  }
})

// ── Token refresh watchdog ────────────────────────────────────────────────────
// Checks every 30 minutes. If the token expires within 2 hours, runs
// `claude auth refresh` to get a fresh token before it goes invalid.

function scheduleTokenRefresh() {
  const CHECK_INTERVAL_MS = 30 * 60 * 1000   // 30 min
  const REFRESH_THRESHOLD_MS = 2 * 60 * 60 * 1000 // refresh if expiry < 2h away

  function check() {
    const status = getCredStatus()
    if (!status.authenticated) {
      console.warn('[orion-claude] token-watchdog: not authenticated, skipping refresh check')
      return
    }
    if (!status.expiresAt) return  // no expiry info — nothing to do

    const expiresAt = new Date(status.expiresAt).getTime()
    const now = Date.now()
    const ttl = expiresAt - now

    if (ttl < REFRESH_THRESHOLD_MS) {
      // Claude CLI has no headless refresh command — log a warning so an admin
      // knows to re-authenticate via the ORION UI (Settings → Claude Auth).
      console.warn(
        `[orion-claude] token-watchdog: token expires in ${Math.round(ttl / 60000)}min — ` +
        'manual re-authentication required via ORION UI (Settings → Claude Auth)'
      )
    }
  }

  // Run once at startup, then on interval
  check()
  setInterval(check, CHECK_INTERVAL_MS)
}

// ── Bootstrap Claude Code global MCP settings ────────────────────────────────
// Writes ~/.claude.json with the ORION MCP server so Claude Code always has
// ORION as its tool harness — both for task runs and fallback during chat.
// The per-request .mcp.json in chat rooms merges on top with agentId/roomId.

function bootstrapMcpSettings() {
  if (!ORION_URL || !MCP_TOKEN) {
    console.log('[orion-claude] bootstrap-mcp: ORION_URL or ORION_MCP_TOKEN not set — skipping global MCP config')
    return
  }

  const claudeJsonPath = path.join(CLAUDE_HOME, 'claude.json')

  let existing = {}
  try {
    existing = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'))
  } catch { /* first run or missing — start fresh */ }

  // Merge: preserve all existing settings, upsert only the orion MCP entry
  const updated = {
    ...existing,
    mcpServers: {
      ...(existing.mcpServers ?? {}),
      orion: {
        type: 'http',
        url:  `${ORION_URL}/api/mcp`,
        headers: { 'x-mcp-token': MCP_TOKEN },
      },
    },
  }

  fs.mkdirSync(CLAUDE_HOME, { recursive: true })
  fs.writeFileSync(claudeJsonPath, JSON.stringify(updated, null, 2), 'utf8')
  console.log(`[orion-claude] bootstrap-mcp: ORION MCP server registered in ${claudeJsonPath}`)
}

server.listen(PORT, () => {
  console.log(`[orion-claude] Listening on :${PORT}`)
  console.log(`[orion-claude] Credentials path: ${CREDS_PATH}`)
  const status = getCredStatus()
  console.log(`[orion-claude] Auth status: ${JSON.stringify(status)}`)
  bootstrapMcpSettings()
  scheduleTokenRefresh()
})
