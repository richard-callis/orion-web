/** claude-refresh health check (deploy/claude-refresh/refresh.sh): real auth call, status record, failure path. */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.resolve(__dirname, '../../../../deploy/claude-refresh/refresh.sh')
const TOKEN = 'sk-ant-oat01-refresh-test-0000000000'

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-refresh-')); fs.mkdirSync(path.join(dir, 'bin')); fs.mkdirSync(path.join(dir, 'creds')); fs.mkdirSync(path.join(dir, 'home')) })
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

/** Keep refresh.sh off the machine's real /claude-creds and $HOME. */
const hermetic = () => ({ CLAUDE_CREDS_DIR: path.join(dir, 'creds'), HOME: path.join(dir, 'home') })

function run(claudeStub: string) {
  fs.writeFileSync(path.join(dir, 'bin', 'claude'), `#!/bin/sh\n${claudeStub}\n`, { mode: 0o755 })
  const statusFile = path.join(dir, 'token-status.json')
  const r = spawnSync('sh', [SCRIPT], {
    env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, CLAUDE_REFRESH_ONCE: '1', CLAUDE_TOKEN_STATUS_FILE: statusFile, ANTHROPIC_API_KEY: 'k', ...hermetic() },
    encoding: 'utf8',
  })
  const status = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : null
  return { out: r.stdout + r.stderr, code: r.status, status }
}

describe('claude-refresh auth check', { timeout: 30_000 }, () => {
  it('logs the error and records ok:false when claude fails (token redacted)', () => {
    const r = run(`echo "Invalid bearer ${TOKEN} — please run /login" >&2; exit 1`)
    expect(r.code).toBe(0)
    expect(r.out).toContain('[claude-refresh] ERROR: Claude auth check failed (source=credentials-file): Invalid bearer [redacted]')
    expect(r.out).not.toContain(TOKEN)
    expect(r.status).toMatchObject({ ok: false, source: 'credentials-file', error: 'Invalid bearer [redacted] — please run /login' })
    expect(new Date(r.status.checkedAt).toISOString()).toBe(r.status.checkedAt)
    expect(JSON.stringify(r.status)).not.toContain(TOKEN)
  })

  it('treats a JSON is_error result as a failure even with exit 0', () => {
    const r = run(`echo '{"is_error":true,"result":"Invalid API key"}'`)
    expect(r.status).toMatchObject({ ok: false, error: 'Invalid API key' })
    expect(r.out).toContain('ERROR: Claude auth check failed')
  })

  it('makes a real authenticated call (not --version) and records ok:true on success', () => {
    const r = run(`echo "$@" > "${path.join(dir, 'args')}"; echo '{"is_error":false,"result":"OK"}'`)
    expect(r.status).toMatchObject({ ok: true, source: 'credentials-file' })
    expect(r.status).not.toHaveProperty('error')
    expect(r.out).toContain('Auth check OK')
    expect(fs.readFileSync(path.join(dir, 'args'), 'utf8')).toContain('-p')
  })

  it('uses the Vault token fetched from Orion, and reports source=vault', async () => {
    let auth = ''
    const srv = http.createServer((req, res) => { auth = String(req.headers.authorization); res.end(JSON.stringify({ token: TOKEN })) })
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
    fs.writeFileSync(path.join(dir, 'bin', 'claude'), `#!/bin/sh\necho "$CLAUDE_CODE_OAUTH_TOKEN" > "${path.join(dir, 'seen')}"; echo "denied" >&2; exit 1\n`, { mode: 0o755 })
    const statusFile = path.join(dir, 'token-status.json')
    const child = spawn('sh', [SCRIPT], { env: {
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, CLAUDE_REFRESH_ONCE: '1', CLAUDE_TOKEN_STATUS_FILE: statusFile, ...hermetic(),
      ORION_URL: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, ORION_MCP_TOKEN: 'mcp-secret',
    } })
    let out = ''
    child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
    await new Promise(r => child.on('close', r))
    srv.close()
    expect(auth).toBe('Bearer mcp-secret')
    expect(fs.readFileSync(path.join(dir, 'seen'), 'utf8').trim()).toBe(TOKEN)
    expect(out).toContain('(source=vault): denied')
    expect(out).not.toContain(TOKEN)
    expect(JSON.parse(fs.readFileSync(statusFile, 'utf8'))).toMatchObject({ ok: false, source: 'vault', error: 'denied' })
  })

  /** Runs the script against an Orion stub (null = a closed port) with fast retries. */
  async function runWithOrion(handler: http.RequestListener | null, extraEnv: Record<string, string> = {}, claudeStub = 'echo "$HOME" > "' + '$SEEN' + '"; exit 1') {
    let url = 'http://127.0.0.1:1'
    let srv: http.Server | null = null
    if (handler) {
      srv = http.createServer(handler)
      await new Promise<void>(r => srv!.listen(0, '127.0.0.1', r))
      url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`
    }
    fs.writeFileSync(path.join(dir, 'bin', 'claude'), `#!/bin/sh\n${claudeStub.replace('$SEEN', path.join(dir, 'ran'))}\n`, { mode: 0o755 })
    const statusFile = path.join(dir, 'token-status.json')
    const child = spawn('sh', [SCRIPT], { env: {
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, CLAUDE_REFRESH_ONCE: '1', CLAUDE_TOKEN_STATUS_FILE: statusFile,
      ...hermetic(), CLAUDE_REFRESH_VAULT_TRIES: '2', CLAUDE_REFRESH_VAULT_DELAY: '0', ORION_URL: url, ORION_MCP_TOKEN: 'mcp-secret', ...extraEnv,
    } })
    let out = ''
    child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
    await new Promise(r => child.on('close', r))
    srv?.close()
    return { out, status: JSON.parse(fs.readFileSync(statusFile, 'utf8')) }
  }

  it('does not fall back to the credentials file when Orion is unreachable', async () => {
    const r = await runWithOrion(null)
    expect(r.out).toContain('[claude-refresh] ERROR: cannot reach Orion for the Vault token')
    expect(r.status).toMatchObject({ ok: false, source: 'orion-unreachable' })
    expect(r.status.error).toContain('Orion')
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false)
  })

  it('does not fall back to the credentials file when Orion answers 401', async () => {
    const r = await runWithOrion((_q, res) => { res.statusCode = 401; res.end('{}') })
    expect(r.status.source).not.toBe('credentials-file')
    expect(r.status).toMatchObject({ ok: false, source: 'orion-unreachable' })
    expect(r.status.error).toContain('Orion')
    expect(r.status.error).toContain('HTTP 401')
  })

  it('does not fall back to the credentials file when Orion answers 503 (Vault sealed)', async () => {
    const r = await runWithOrion((_q, res) => { res.statusCode = 503; res.end('{}') })
    expect(r.status).toMatchObject({ ok: false, source: 'orion-unreachable' })
    expect(r.status.error).toContain('HTTP 503')
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false)
  })

  it('falls back to the credentials file when Vault has no token (404)', async () => {
    const r = await runWithOrion((_q, res) => { res.statusCode = 404; res.end('{}') })
    expect(r.status).toMatchObject({ ok: false, source: 'credentials-file' })
  })

  it('does not reuse a stale credentials copy in $HOME when the volume file is gone', async () => {
    fs.mkdirSync(path.join(dir, 'home', '.claude'))
    fs.writeFileSync(path.join(dir, 'home', '.claude', '.credentials.json'), '{"stale":true}')
    const r = await runWithOrion((_q, res) => { res.statusCode = 404; res.end('{}') }, {},
      `[ -f "$HOME/.claude/.credentials.json" ] || { echo 'not logged in' >&2; exit 1; }; echo '{"is_error":false,"result":"OK"}'`)
    expect(r.status).toMatchObject({ ok: false, source: 'credentials-file', error: 'not logged in' })
  })

  /** Runs the credentials-file path once; the claude stub is the given shell snippet. */
  function runLegacy(stubBody: string) {
    const creds = path.join(dir, 'creds'); const home = path.join(dir, 'home')
    fs.writeFileSync(path.join(creds, '.credentials.json'), '{"legacy":true}')
    fs.writeFileSync(path.join(dir, 'bin', 'claude'), `#!/bin/sh\n${stubBody}\necho '{"is_error":false,"result":"OK"}'\n`, { mode: 0o755 })
    const statusFile = path.join(dir, 'token-status.json')
    const r = spawnSync('sh', [SCRIPT], { encoding: 'utf8', env: {
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, CLAUDE_REFRESH_ONCE: '1', CLAUDE_TOKEN_STATUS_FILE: statusFile, ...hermetic(),
    } })
    return { r, creds, home, statusFile }
  }

  it('copies the legacy credentials in, and writes back what the CLI changed', () => {
    const { r, creds, home, statusFile } = runLegacy(`cp "$HOME/.claude/.credentials.json" "${path.join(dir, 'seen-creds')}"; echo '{"legacy":2}' > "$HOME/.claude/.credentials.json"`)
    expect(fs.readFileSync(path.join(dir, 'seen-creds'), 'utf8')).toBe('{"legacy":true}')
    expect(JSON.parse(fs.readFileSync(statusFile, 'utf8'))).toMatchObject({ ok: true, source: 'credentials-file' })
    expect(r.stdout).toContain(`Credentials written to ${creds}/.credentials.json`)
    expect(fs.readFileSync(path.join(creds, '.credentials.json'), 'utf8').trim()).toBe('{"legacy":2}')
    expect(fs.existsSync(path.join(home, '.claude', '.credentials.json.orig'))).toBe(false)
  })

  it('does not write the credentials back when the CLI left them unchanged', () => {
    const { r, creds } = runLegacy(':')
    expect(r.stdout).not.toContain('Credentials written')
    expect(fs.readFileSync(path.join(creds, '.credentials.json'), 'utf8')).toBe('{"legacy":true}')
  })

  it('does not overwrite a volume file that changed while the CLI ran', () => {
    const { r, creds } = runLegacy(`echo '{"legacy":2}' > "$HOME/.claude/.credentials.json"; echo '{"rotated":true}' > "${path.join(dir, 'creds', '.credentials.json')}"`)
    expect(r.stdout).not.toContain('Credentials written')
    expect(fs.readFileSync(path.join(creds, '.credentials.json'), 'utf8').trim()).toBe('{"rotated":true}')
  })
})
