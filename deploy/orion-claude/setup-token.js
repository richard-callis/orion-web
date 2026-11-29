/**
 * `claude setup-token` flow: spawn the CLI in a PTY, surface the auth URL, take
 * the pasted code on stdin, and capture the long-lived token it prints.
 *
 * The token is held only in memory. poll() returns status and URL, never the
 * CLI output (which contains the token), and nothing here logs PTY output.
 * Only take() returns the token — server.js gates it to the web container.
 */

const { timingSafeEqual } = require('crypto')

const TOKEN_RE = /sk-ant-[A-Za-z0-9_-]{20,}/
const CODE_RE  = /^[A-Za-z0-9_#-]{4,256}$/
const MAX_MS   = 10 * 60 * 1000
const REJECT_RE  = /invalid|error|try again|paste code/i
const REJECT_MSG = 'The code was rejected — paste it again'

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
}
const extractUrl   = (t) => (t.match(/https:\/\/[^\s]+/) || [null])[0]
const extractToken = (t) => (t.match(TOKEN_RE) || [null])[0]

class SetupTokenFlow {
  /** @param spawn (args) => pty-like { onData, onExit, write, kill } */
  constructor(spawn) {
    this.spawn = spawn
    this.reset()
  }

  reset() {
    if (this.proc) { try { this.proc.kill() } catch {} }
    clearTimeout(this.timer)
    this.proc = null; this.output = ''; this.status = 'idle'; this.token = null; this.lastError = null
  }

  start() {
    if (this.status === 'done' && this.token) return this.poll()   // keep a captured token until it is taken
    if (this.proc && this.status !== 'done' && this.status !== 'error') return this.poll()
    this.reset()
    this.status = 'starting'
    // spawn() supplies the PTY (server.js uses a 1000-column terminal so nothing wraps)
    const proc = this.proc = this.spawn(['setup-token'])
    this.timer = setTimeout(() => { if (this.proc === proc) { this.status = 'error'; try { proc.kill() } catch {} } }, MAX_MS)
    proc.onData((chunk) => {
      if (this.proc !== proc) return
      const clean = stripAnsi(chunk)
      this.output += clean
      if (this.status === 'starting' && extractUrl(this.output)) this.status = 'waiting'
      else if (this.status === 'completing' && REJECT_RE.test(clean) && !extractToken(clean)) {
        // Fixed message, never CLI output (which can carry the token)
        this.status = 'waiting'; this.lastError = REJECT_MSG
      }
    })
    proc.onExit(({ exitCode }) => {
      if (this.proc !== proc) return
      clearTimeout(this.timer)
      this.token = exitCode === 0 ? extractToken(this.output) : null
      this.status = this.token ? 'done' : 'error'
      this.output = ''   // the buffer held the token; nothing needs it after exit
      this.proc = null
      // A held token expires too; reset() drops it
      if (this.token) this.timer = setTimeout(() => this.reset(), MAX_MS)
    })
    return this.poll()
  }

  /** Redacted view: status and URL only. */
  poll() {
    return {
      status: this.status,
      authUrl: this.status === 'done' ? null : extractUrl(this.output),
      ...(this.lastError && { error: this.lastError }),
    }
  }

  code(raw) {
    const code = String(raw || '').trim()
    if (!CODE_RE.test(code)) return { error: 'Invalid code format', status: 400 }
    if (!this.proc) return { error: 'No setup-token flow in progress — start one first', status: 400 }
    this.proc.write(code + '\r')
    this.status = 'completing'; this.lastError = null
    return { ...this.poll() }
  }

  take() { return this.status === 'done' ? this.token : null }
}

/** Constant-time check of the x-mcp-token header; an unset server token never matches. */
function tokenMatches(given, want) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(want || ''))
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b)
}

module.exports = { SetupTokenFlow, tokenMatches, extractToken, extractUrl, stripAnsi }
