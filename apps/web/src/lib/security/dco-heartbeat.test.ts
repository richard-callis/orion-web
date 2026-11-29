import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../../../../../deploy/dco/orion-heartbeat.sh', import.meta.url))
let dir: string
const stub = (name: string, body: string) => { const p = join(dir, 'bin', name); writeFileSync(p, `#!/bin/bash\n${body}\n`); chmodSync(p, 0o755) }
const fail = (what: 'curl' | 'docker', on: boolean) => { const f = join(dir, `${what}.fail`); if (on) writeFileSync(f, ''); else rmSync(f, { force: true }) }
const run = (env: Record<string, string> = {}) => spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, STATE_DIR: join(dir, 'state'), DEPLOY_DIR: '/nonexistent', FAIL_AFTER: '3', REPEAT_EVERY: '4', ...env } })
const decide = (...a: string[]) => spawnSync('bash', ['-c', `source "${SCRIPT}"; FAIL_AFTER=3 REPEAT_EVERY=4; decide ${a.join(' ')}`], { encoding: 'utf8' }).stdout.trim()
const calls = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8').trim().split('\n') : [])

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-'))
  rmSync(join(dir, 'bin'), { recursive: true, force: true }); spawnSync('mkdir', ['-p', join(dir, 'bin')])
  // the health endpoint, the Postgres check and the notification channels, each failing while its marker file exists
  stub('curl', `case "$*" in *3000/api/health) [ -e "${dir}/curl.fail" ] && exit 22;; *) echo "$*" >> "${dir}/ntfy.log"; [ -e "${dir}/ntfy.fail" ] && exit 22;; esac; exit 0`)
  stub('docker', `[ -e "${dir}/docker.fail" ] && exit 1; exit 0`)
  stub('notify', `echo "$@" >> "${dir}/hook.log"`)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('heartbeat decision logic', () => {
  it('alerts on exactly the FAIL_AFTER-th consecutive failure, reminds every REPEAT_EVERY runs after, and says nothing in between', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(n => decide(String(n), '1', 'fail'))).toEqual(['none', 'none', 'alert', 'none', 'none', 'none', 'remind', 'none', 'none'])
  })
  it('an alert that was not delivered (alerted = 0) is retried on every later failed run', () => {
    expect([2, 3, 4, 5].map(n => decide(String(n), '0', 'fail'))).toEqual(['alert', 'alert', 'alert', 'alert'])
  })
  it('an OK run is silent unless an alert had gone out, then it reports recovery', () => {
    expect([decide('0', '0', 'ok'), decide('2', '0', 'ok'), decide('5', '1', 'ok')]).toEqual(['none', 'none', 'recovered'])
  })
})

describe('heartbeat script', () => {
  it('stays quiet through FAIL_AFTER - 1 failures, alerts on the next (journal priority err), and writes no channel when none is configured', () => {
    fail('curl', true)
    expect(run().stderr).toBe(''); expect(run().stderr).toBe('')
    const r = run()
    expect(r.status).toBe(0)
    expect(r.stderr).toMatch(/^<3>orion-heartbeat: Orion is down on .*: Orion \/api\/health is failing; 3 checks in a row failed/)
    expect(run().stderr).toBe('') // already alerted: no repeat until REPEAT_EVERY
    expect(calls('ntfy.log')).toEqual([])
  })

  it('names every failing reason when both checks fail', () => {
    fail('curl', true); fail('docker', true)
    for (let i = 0; i < 2; i++) run()
    expect(run().stderr).toContain("Orion /api/health is failing; Orion's Postgres is not ready; 3 checks")
  })

  it('an alert no external channel received is not recorded as sent and is retried on the next failed run', () => {
    fail('curl', true); writeFileSync(join(dir, 'ntfy.fail'), '')
    const env = { NTFY_URL: 'https://ntfy.example.com' }
    run(env); run(env)
    expect(run(env).stderr).toContain('ntfy notification failed')
    expect(existsSync(join(dir, 'state', 'alerted'))).toBe(false)
    expect(run(env).stderr).toContain('Orion is down on')
    rmSync(join(dir, 'ntfy.fail'))
    run(env)
    expect(existsSync(join(dir, 'state', 'alerted'))).toBe(true)
    expect(run(env).stderr).toBe('')
  })

  it('refuses a FAIL_AFTER or REPEAT_EVERY that is not a positive integer (an inline comment in the env file), with a journal error', () => {
    for (const env of [{ FAIL_AFTER: '3  # x' }, { REPEAT_EVERY: '0' }, { FAIL_AFTER: '0' }]) {
      const r = run(env)
      expect(r.status).not.toBe(0)
      expect(r.stderr).toMatch(/^<3>orion-heartbeat: /)
    }
  })

  it('a Postgres that is not ready counts as down even though /api/health answers', () => {
    fail('docker', true)
    for (let i = 0; i < 2; i++) run()
    expect(run().stderr).toContain("Orion's Postgres is not ready")
  })

  it('one OK run resets the count: failures separated by a success never alert', () => {
    for (const bad of [true, true, false, true, true, false]) { fail('curl', bad); expect(run().stderr).toBe('') }
  })

  it('recovery after an alert is announced once, then nothing', () => {
    fail('curl', true); for (let i = 0; i < 3; i++) run()
    fail('curl', false)
    expect(run().stderr).toContain('Orion recovered on')
    expect(run().stderr).toBe('')
  })

  it('sends the alert to ntfy and NOTIFY_CMD too, with no URL in the message; a failing channel does not lose the journal line or the count', () => {
    fail('curl', true)
    const env = { NTFY_URL: 'https://ntfy.example.com/', NTFY_TOPIC: 'orion-test', NOTIFY_CMD: join(dir, 'bin', 'notify') }
    run(env); run(env)
    writeFileSync(join(dir, 'ntfy.fail'), '')
    const r = run(env)
    expect(r.stderr).toContain('Orion is down on')
    expect(r.stderr).toContain('ntfy notification failed')
    const [ntfy] = calls('ntfy.log')
    expect(ntfy).toContain('https://ntfy.example.com/orion-test')
    expect(ntfy).not.toContain('127.0.0.1') // the health URL stays out of the message
    expect(calls('hook.log')[0]).toMatch(/^Orion is down on .* Orion \/api\/health is failing;/)
    expect(readFileSync(join(dir, 'state', 'fails'), 'utf8').trim()).toBe('3')
  })

  it('reminds after REPEAT_EVERY more failures', () => {
    fail('curl', true)
    const out = Array.from({ length: 7 }, () => run().stderr)
    expect(out.map(s => (s.includes('still down') ? 'remind' : s ? 'alert' : ''))).toEqual(['', '', 'alert', '', '', '', 'remind'])
  })
})
