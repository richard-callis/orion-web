import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../../../../../deploy/dco/notify-discord.sh', import.meta.url))
const URL_OK = 'https://discord.com/api/webhooks/000/example'
let dir: string, hook: string
const stub = (name: string, body: string) => { const p = join(dir, 'bin', name); writeFileSync(p, `#!/bin/bash\n${body}\n`); chmodSync(p, 0o755) }
const writeHook = (content: string, mode = 0o600) => { writeFileSync(hook, content, { mode }); chmodSync(hook, mode) }
// curl stub: records argv and the stdin config, answers with the next code of the `codes` file (default 204), or exits with the code in `curl.exit`
const stubCurl = (codes: string[], body = '', exitCode = 0) => {
  writeFileSync(join(dir, 'codes'), codes.join('\n') + '\n'); writeFileSync(join(dir, 'resp.json'), body)
  stub('curl', `echo "$*" >> "${dir}/argv.log"; cat > "${dir}/stdin.log"
for a in "$@"; do case "$prev" in --data-binary) cp "\${a#@}" "${dir}/body.json";; -o) cp "${dir}/resp.json" "$a";; esac; prev="$a"; done
n=$(cat "${dir}/n" 2>/dev/null || echo 0); echo $((n+1)) > "${dir}/n"
[ ${exitCode} -ne 0 ] && exit ${exitCode}
sed -n "$((n+1))p" "${dir}/codes" | grep . || echo 204`)
  stub('sleep', `echo "$*" >> "${dir}/sleep.log"`)
}
const run = (args: string[] = ['Orion is down', 'health failing'], env: Record<string, string> = {}) =>
  spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, DISCORD_WEBHOOK_FILE: hook, DISCORD_WEBHOOK_OWNER_UID: String(process.getuid!()), ...env } })
const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '')
const noUrlAnywhere = (r: { stdout: string, stderr: string }) => {
  for (const t of [r.stdout, r.stderr, read('argv.log')]) { expect(t).not.toContain('webhooks'); expect(t).not.toContain('example') }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nd-')); mkdirSync(join(dir, 'bin')); hook = join(dir, 'discord-heartbeat')
  writeHook(URL_OK + '\n'); stubCurl([])
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('notify-discord.sh', () => {
  it('posts the subject and message as JSON with no mentions, reading the URL from a curl config on stdin only', () => {
    const r = run(['Orion is down on host', 'Orion /api/health is failing; 3 checks in a row failed.'])
    expect(r.status).toBe(0)
    expect(JSON.parse(read('body.json'))).toEqual({ content: '**Orion is down on host**\nOrion /api/health is failing; 3 checks in a row failed.', allowed_mentions: { parse: [] } })
    expect(read('stdin.log')).toBe(`url = "${URL_OK}"\n`)
    expect(read('argv.log')).toMatch(/^-q -K - /)
    expect(read('argv.log')).toMatch(/--max-time 10 /)
    expect(r.stdout + r.stderr).toBe('')
    noUrlAnywhere(r)
  })

  it('escapes quotes, backslashes, newlines and mention text into valid JSON that still cannot ping', () => {
    const r = run(['a "b" \\ c', 'x\ny\tz @everyone @here <@&123>\u0007'])
    expect(r.status).toBe(0)
    const b = JSON.parse(read('body.json'))
    expect(b.content).toBe('**a "b" \\ c**\nx\ny\tz @everyone @here <@&123>')
    expect(b.allowed_mentions).toEqual({ parse: [] })
  })

  it('accepts discordapp.com and a URL with trailing whitespace or CRLF', () => {
    writeHook('https://discordapp.com/api/webhooks/000/example \r\n')
    expect(run().status).toBe(0)
    expect(read('stdin.log')).toBe('url = "https://discordapp.com/api/webhooks/000/example"\n')
  })

  it('retries once after a 429, waiting the retry_after Discord names', () => {
    stubCurl(['429', '204'], '{"message":"You are being rate limited.","retry_after":0.75,"global":false}')
    const r = run()
    expect(r.status).toBe(0)
    expect(read('n').trim()).toBe('2')
    expect(read('sleep.log').trim()).toBe('0.75')
    noUrlAnywhere(r)
  })

  it('fails after a second 429, and does not wait for a retry_after over 10 s', () => {
    stubCurl(['429', '429'], '{"retry_after":1}')
    expect(run().status).toBe(1); expect(read('n').trim()).toBe('2')
    rmSync(join(dir, 'n')); stubCurl(['429'], '{"retry_after":60}')
    const r = run()
    expect(r.status).toBe(1); expect(read('n').trim()).toBe('1'); expect(read('sleep.log')).not.toContain('60')
    noUrlAnywhere(r)
  })

  it('exits 1 on an HTTP error, a timeout (curl 28) or a network failure, without the URL in any output', () => {
    stubCurl(['404'])
    let r = run(); expect(r.status).toBe(1); expect(r.stderr).toContain('HTTP 404'); noUrlAnywhere(r)
    for (const code of [28, 6, 7]) { stubCurl([], '', code); r = run(); expect(r.status).toBe(1); noUrlAnywhere(r) }
  })

  it('exits 2 for a missing file, a directory, an empty file and a file readable by others, and never calls curl', () => {
    rmSync(hook); expect(run().status).toBe(2)
    mkdirSync(hook); expect(run().status).toBe(2); rmSync(hook, { recursive: true })
    writeHook(''); expect(run().status).toBe(2)
    writeHook(URL_OK + '\n', 0o644)
    const r = run(); expect(r.status).toBe(2); expect(r.stderr).toContain('chmod 600'); noUrlAnywhere(r)
    expect(read('argv.log')).toBe('')
  })

  it('cuts long arguments so the content stays within Discord\'s 2000 characters', () => {
    const r = run(['s'.repeat(1500), 'é'.repeat(1800)])
    expect(r.status).toBe(0)
    const c = JSON.parse(read('body.json')).content as string
    expect(c.length).toBeLessThanOrEqual(2000)
    expect(c).toBe(`**${'s'.repeat(200)}**\n${'é'.repeat(1700)}`)
  })

  it('judges a symlink by its target and refuses a file owned by another user', () => {
    const real = join(dir, 'real'); writeFileSync(real, URL_OK + '\n', { mode: 0o600 }); chmodSync(real, 0o600)
    rmSync(hook); symlinkSync(real, hook)
    expect(run().status).toBe(0)
    const r = run(undefined, { DISCORD_WEBHOOK_OWNER_UID: String(process.getuid!() + 1) })
    expect(r.status).toBe(2); expect(r.stderr).toContain('owned by root'); noUrlAnywhere(r)
  })

  it('refuses anything but an https Discord webhook URL, without echoing it', () => {
    for (const bad of ['http://discord.com/api/webhooks/1/x', 'https://discord.com.evil.example/api/webhooks/1/x', 'https://example.com/api/webhooks/1/x',
      'https://discord.com/api/webhooks/1/x/../y', 'https://discord.com/api/webhooks/abc/x', 'https://discord.com/api/webhooks/1/x?a=b', 'not a url']) {
      writeHook(bad + '\n')
      const r = run(); expect(r.status, bad).toBe(2); expect(r.stdout + r.stderr).not.toContain(bad); noUrlAnywhere(r); expect(read('argv.log')).toBe('')
    }
  })

  it('needs a subject and a message, and reads the target afresh on each call', () => {
    expect(run(['only one']).status).toBe(2)
    run(); expect(read('stdin.log')).toContain('/000/example')
    writeHook('https://discord.com/api/webhooks/111/other\n'); run(); expect(read('stdin.log')).toContain('/111/other')
  })
})
