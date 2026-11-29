import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const LIB = fileURLToPath(new URL('../../../../../deploy/vault-ref-lib.sh', import.meta.url))
const BOOTSTRAP = fileURLToPath(new URL('../../../../../deploy/bootstrap.sh', import.meta.url))
// Fake values only. They must never show up on an argv line.
const TOKEN = 'hvs.test-token-0000'
const SECRET = 'test-secret-value-1111'
let dir: string

// A fake `docker` that records argv, the env the helper hands it, and stdin of `kv put`; it behaves like a Vault
// whose state lives in files: sealed (marker), kv/<path> (stored value), put.fail (marker),
// denied (marker: token lookup and kv get/put exit 2 with "permission denied").
const DOCKER = `#!/bin/bash
echo "$*" >> "$D/argv.log"
echo "token=\${VAULT_TOKEN-unset}" >> "$D/env.log"
case "$*" in
  *" vault vault status"*) if [ -e "$D/sealed" ]; then echo '{"sealed": true}'; exit 2; fi; echo '{"sealed": false}' ;;
  *" vault vault token lookup"*) if [ -e "$D/denied" ]; then echo 'permission denied' >&2; exit 2; fi ;;
  *" vault vault kv get "*) if [ -e "$D/denied" ]; then echo 'permission denied' >&2; exit 2; fi; n="\${@: -1}"; f="$D/kv/\${n//\\//_}"; [ -e "$f" ] || exit 2; cat "$f" ;;
  *" vault vault kv put "*) if [ -e "$D/denied" ]; then echo 'permission denied' >&2; exit 2; fi
    [ -e "$D/put.fail" ] && exit 1
    n="\${@: -2:1}"; f="$D/kv/\${n//\\//_}"; cat > "$f"; echo "\${@: -2:1}" >> "$D/puts.log" ;;
  *) exit 0 ;;
esac
`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vref-'))
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'kv'))
  writeFileSync(join(dir, 'bin', 'docker'), DOCKER); chmodSync(join(dir, 'bin', 'docker'), 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const kvFile = (path: string) => join(dir, 'kv', path.replace(/\//g, '_'))
const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '')
const puts = () => read('puts.log').split('\n').filter(Boolean)

function run(script: string, env: Record<string, string> = { VAULT_TOKEN: TOKEN }) {
  return spawnSync('bash', ['-c', `set -euo pipefail; COMPOSE="docker compose -f x.yml"; source "${LIB}"; ${script}`], {
    encoding: 'utf8',
    env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, D: dir, FALCO_WEBHOOK_SECRET: SECRET, ...env },
  })
}
const reconcile = (env?: Record<string, string>) =>
  run('vault_ref_prepare; vault_put_ref secret/orion/falco webhook_secret FALCO_WEBHOOK_SECRET; vault_put_ref secret/orion/nvd api_key NVD_API_KEY', env)

describe('vault_put_ref', () => {
  it('writes the copy when Vault has none, with the value on stdin only', () => {
    const r = reconcile()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Wrote Vault reference copy secret/orion/falco.')
    expect(puts()).toEqual(['secret/orion/falco'])
    expect(readFileSync(kvFile('secret/orion/falco'), 'utf8')).toBe(SECRET)
  })

  it('passes the token and address with exec -e (token from the environment), never as an argument', () => {
    reconcile()
    const argv = read('argv.log')
    expect(argv).toContain('exec -T -e VAULT_TOKEN -e VAULT_ADDR=http://127.0.0.1:8200 vault vault kv put secret/orion/falco webhook_secret=-')
    expect(read('env.log')).toContain(`token=${TOKEN}`)
    expect(argv).not.toContain(TOKEN)
    expect(argv).not.toContain(SECRET)
  })

  it('skips the write when Vault already holds the same value, rewrites when it differs', () => {
    writeFileSync(kvFile('secret/orion/falco'), SECRET)
    const same = reconcile()
    expect(same.stdout).toContain('secret/orion/falco is up to date.')
    expect(puts()).toEqual([])
    writeFileSync(kvFile('secret/orion/falco'), 'stale-value')
    reconcile()
    expect(puts()).toEqual(['secret/orion/falco'])
    expect(readFileSync(kvFile('secret/orion/falco'), 'utf8')).toBe(SECRET)
  })

  it('skips an unset variable without touching Vault for it', () => {
    reconcile()
    expect(puts()).not.toContain('secret/orion/nvd')
    expect(read('argv.log')).not.toContain('secret/orion/nvd')
  })

  it('warns by path (no value) when the write fails, and does not abort', () => {
    writeFileSync(join(dir, 'put.fail'), '')
    const r = run('vault_ref_prepare; vault_put_ref secret/orion/falco webhook_secret FALCO_WEBHOOK_SECRET; echo still-running')
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('WARNING: could not write Vault reference copy secret/orion/falco')
    expect(r.stdout).toContain('still-running')
    expect(r.stdout + r.stderr).not.toContain(SECRET)
  })

  it('says once that Vault is sealed and writes nothing', () => {
    writeFileSync(join(dir, 'sealed'), '')
    const r = reconcile({ VAULT_TOKEN: TOKEN, NVD_API_KEY: 'test-nvd-key' })
    expect(r.stdout.match(/sealed or unreachable/g)).toHaveLength(1)
    expect(puts()).toEqual([])
  })

  it('says once, naming the token, when Vault rejects it, and writes nothing', () => {
    writeFileSync(join(dir, 'denied'), '')
    const r = reconcile({ VAULT_TOKEN: TOKEN, NVD_API_KEY: 'test-nvd-key' })
    expect(r.status).toBe(0)
    expect(r.stdout.match(/Vault rejected VAULT_TOKEN/g)).toHaveLength(1)
    expect(r.stdout).not.toContain('could not write')
    expect(puts()).toEqual([])
  })

  it('names the token policy when a write is denied after the token was accepted', () => {
    writeFileSync(join(dir, 'put.fail'), '')
    const r = run('vault_ref_prepare; vault_put_ref secret/orion/falco webhook_secret FALCO_WEBHOOK_SECRET')
    expect(r.stdout).toContain("VAULT_TOKEN's policy")
    expect(r.stdout).toContain('secret/orion/falco')
  })

  it('says once that VAULT_TOKEN is missing and never calls docker', () => {
    const r = reconcile({})
    expect(r.stdout.match(/VAULT_TOKEN not set/g)).toHaveLength(1)
    expect(read('argv.log')).toBe('')
  })
})

describe('bootstrap.sh', () => {
  const src = readFileSync(BOOTSTRAP, 'utf8')
  it('parses, and reconciles every reference copy through the helper', () => {
    expect(spawnSync('bash', ['-n', BOOTSTRAP]).status).toBe(0)
    for (const p of ['host-agent', 'falco', 'dco-flows', 'nvd']) expect(src).toContain(`vault_put_ref secret/orion/${p} `)
  })
  // Runs bootstrap.sh's own Vault section (wait loop, reconcile, audit enable, DCO window) under set -euo pipefail.
  const section = src.slice(src.indexOf('# ── Enable Vault file audit device'), src.indexOf('# ── Authentik'))
  const runSection = (env: Record<string, string>) =>
    spawnSync('bash', ['-c', `set -euo pipefail; COMPOSE="docker compose -f x.yml"; source "${LIB}"; sleep() { :; }; hostname() { echo 10.0.0.1; }\n${section}\necho SECTION-END`], {
      encoding: 'utf8',
      env: { PATH: `${join(dir, 'bin')}:${process.env.PATH}`, D: dir, ...env },
    })
  it('extracts the Vault section', () => {
    expect(section).toContain('vault_ref_prepare')
    expect(section).toContain('secret/orion/dco/window')
  })
  for (const [name, env] of [['unset', {}], ['empty', { VAULT_TOKEN: '' }], ['set', { VAULT_TOKEN: TOKEN }]] as const) {
    it(`the Vault section runs to its end with VAULT_TOKEN ${name}`, () => {
      const r = runSection({ ...env, FALCO_WEBHOOK_SECRET: SECRET })
      expect(r.stderr).not.toContain('unbound variable')
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('SECTION-END')
      expect(read('argv.log')).not.toContain(SECRET)
    })
  }
  it('the Vault section keeps going when Vault denies everything', () => {
    writeFileSync(join(dir, 'denied'), '')
    const r = runSection({ VAULT_TOKEN: TOKEN, FALCO_WEBHOOK_SECRET: SECRET })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('Vault rejected VAULT_TOKEN')
    expect(r.stdout).toContain('SECTION-END')
  })
  it('runs vault only through vault_cli and never puts a secret value on a command line', () => {
    expect(src).not.toMatch(/\$COMPOSE exec -T vault/)
    expect(src).not.toMatch(/vault login "/)
    expect(src).not.toMatch(/(webhook_secret|api_key|token)="\$/)
  })
  it('keeps secret values off the argv of the commands it runs (documented exceptions: act_runner register, in-container gitea admin user create)', () => {
    expect(src).not.toMatch(/^\s*--password "\$/m) // the in-container sh -c script is single-quoted
    expect(src).not.toMatch(/-H "Authorization: token/)
    expect(src).not.toMatch(/sed -i "s\|\^[A-Z_]+=/)
    expect(src.match(/^\s*--token "\$/gm)).toHaveLength(1) // act_runner register: only accepts the token as a flag
  })
})
