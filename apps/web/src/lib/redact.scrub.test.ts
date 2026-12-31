import { describe, it, expect } from 'vitest'
import { ownSecrets, scrubSecrets } from './redact'

// Synthetic values, joined at run time so no scanner mistakes this file for a leak.
const R = '[REDACTED]'
const body = 'a1B2c3D4'.repeat(5)
const jwt = `eyJ${body}.eyJ${body}.${body}`
const pem = (label: string) => `-----BEGIN ${label}PRIVATE KEY-----\n${body}\n-----END ${label}PRIVATE KEY-----`
const cut = `-----BEGIN PRIVATE KEY-----\n${body}\n${body}` // no END line
const encrypted = cut.replace('\n', '\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0F\n\n')
const scrub = (s: string) => scrubSecrets(s, []).text

describe('scrubSecrets', () => {
  it.each([
    'ghp_', 'gho_', 'ghs_', 'github_pat_', 'glpat-', 'xoxb-', 'sk-', 'sk-ant-api03-', 'hvs.', 'npm_', 'sk_live_', 'orion_ak_',
  ])('removes a %s token', prefix => {
    expect(scrubSecrets(`used ${prefix}${body.slice(0, 36)}, ok`, [])).toEqual({ text: `used ${R}, ok`, count: 1 })
  })

  it.each([
    [pem(''), R],
    [`key:\n${pem('RSA ')}\ndone`, `key:\n${R}\ndone`],
    [`cut -----BEGIN OPENSSH PRIVATE KEY-----\n${body}`, `cut ${R}`],
    [`id AKIA${'Q7'.repeat(8)} x`, `id ${R} x`],
    [`AIza${body.slice(0, 35)} and mcg_${'0f'.repeat(32)}`, `${R} and ${R}`],
    [`jwt ${jwt}.`, `jwt ${R}.`],
    [`https://discord.example.com/api/webhooks/123456789/${body}`, `https://discord.example.com/api/webhooks/123456789/${R}`],
    ['Authorization: Bearer abc123', `Authorization: Bearer ${R}`],
    ['-H "authorization: token abc123" x', `-H "authorization: token ${R}" x`],
    [`{"Authorization":"Basic dXNlcjpwYXNz"}`, `{"Authorization":"Basic ${R}"}`],
    [`sent Bearer ${body}`, `sent Bearer ${R}`],
    ['postgres://app:p%40ss@db.example.com:5432/x', `postgres://${R}@db.example.com:5432/x`],
    [`https://${body}@git.example.com/o/r.git`, `https://${R}@git.example.com/o/r.git`],
    ['DB_PASSWORD=hunter2 next', `DB_PASSWORD=${R} next`],
    ['password: 123456', `password: ${R}`],
    [`{"client_secret": "two words", "a": 1}`, `{"client_secret": "${R}", "a": 1}`],
    [`{\\"apiKey\\":\\"abc123\\"}`, `{\\"apiKey\\":\\"${R}\\"}`],
    [`x-api-key: 'abc123'`, `x-api-key: '${R}'`],
    ['/cb?code=1&access_token=abc123', `/cb?code=1&access_token=${R}`],
    ['AWS_SECRET_ACCESS_KEY = abc/def+ghi', `AWS_SECRET_ACCESS_KEY = ${R}`],
    ['client-key-data: LS0tLS1CRUdJTg==', `client-key-data: ${R}`],
    [`{"out":"x\\nghp_${body}"}`, `{"out":"x\\n${R}"}`],
    [`\\nAKIA${'Q7'.repeat(8)}`, `\\n${R}`],
    [`\\tsk-ant-api03-${body}`, `\\t${R}`],
    [`\\nBearer ${body}`, `\\nBearer ${R}`],
    [`\\r\\nAuthorization: Bearer abc123`, `\\r\\nAuthorization: Bearer ${R}`],
    [`\x1b[32mghp_${body}`, `\x1b[32m${R}`],
    [`\\u001b[1;32mghp_${body} \\n${jwt}`, `\\u001b[1;32m${R} \\n${R}`],
    [`\x1b[0mAuthorization: abc123`, `\x1b[0mAuthorization: ${R}`],
    ['Authorization: Negotiate abc123', `Authorization: Negotiate ${R}`],
    [`Authorization: \`Bearer ${body}\``, `Authorization: \`Bearer ${R}\``],
    [`Authorization: Bearer \`abc123\``, `Authorization: Bearer \`${R}\``],
    [`gateway token mcga_${'0f'.repeat(32)} ok`, `gateway token ${R} ok`],
    [`key sk-or-v1-${'0f'.repeat(32)} ok`, `key ${R} ok`],
    ['password: $hunterTwo', `password: ${R}`],
    [`${pem('RSA ').replace(/^/gm, '-')}\nkept`, `-${R}\nkept`],
    [pem('').replace(/^/gm, '2026-12-01 '), `2026-12-01 ${R}`],
    [`-----BEGIN PRIVATE KEY-----\n-${body}\n-${body}`, R],
    [`-----BEGIN RSA PRIVATE KEY-----\\nProc-Type: 4,ENCRYPTED\\nDEK-Info: AES-128-CBC,0F\\n\\n${body}`, R],
    ['Authorization: abc123 then more', `Authorization: ${R} more`],
    [`Authorization: ${body.slice(0, 32)} Accept: */*`, `Authorization: ${R} */*`],
    ...['     2\t', '2→', '> ', '2026-12-01 '].map(p => [cut.replace(/^/gm, p), `${p}${R}`]),
    [cut.replaceAll('\n', '\\\\n'), R],
    ...['[INFO] ', 'web-1  | ', 'key.pem:2:', '\\u001b[32m'].flatMap(p => [cut, encrypted].map(k => [k.replaceAll(body, body.repeat(2)).replace(/^/gm, p), `${p}${R}`])),
    ...['     2\t', '> ', '[INFO] '].map(p => [`${cut.replaceAll(body, body.repeat(2))}\n${body.slice(0, 30)}`.replace(/^/gm, p), `${p}${R}`]),
    [`${cut}\n${body.slice(0, 30)}`.replaceAll('\n', '\\\\n'), R],
    ...['\r\n', '\\r\\n', '\\\\r\\\\n'].flatMap(nl => ['', '> ', '[INFO] ', 'web-1  | '].flatMap(p => [cut, encrypted].map(k => [k.replaceAll(body, body.repeat(2)).replace(/^/gm, p).replaceAll('\n', nl), `${p}${R}`]))),
    ...['> ', 'web-1  | '].map(p => [`${`${cut.replaceAll(body, body.repeat(2))}\n${body.slice(0, 30)}`.replace(/^/gm, p)}\nweb-1  | done`, `${p}${R}\nweb-1  | done`]),
    [encrypted.replace('0F', '0F'.repeat(16)).replaceAll(body, body.repeat(2)).replace(/^/gm, '2026-12-01T10:11:12.123456789Z stdout F '), `2026-12-01T10:11:12.123456789Z stdout F ${R}`],
    ...['     2\t', '> '].map(p => [encrypted.replace(/^/gm, p), `${p}${R}`]),
    [encrypted.replaceAll('\n', '\\\\n'), R],
    [encrypted.replaceAll('\n', ' '), R],
    [cut.replace('\n', '\x1b[0m\n'), R],
    ['config/secrets.yaml:3:password=hunter2', `config/secrets.yaml:3:password=${R}`],
    ['k8s/secret.yml:12:API_KEY=abcdef123', `k8s/secret.yml:12:API_KEY=${R}`],
  ])('scrubs %j, and a second pass changes nothing', (input, expected) => {
    expect(scrub(input)).toBe(expected)
    expect(scrubSecrets(expected, [])).toEqual({ text: expected, count: 0 })
  })

  it.each([
    'commit 4200c59d8f1e2a3b4c5d6e7f8091a2b3c4d5e6f7 on feat/sk-w6a-spec-reader-deploy-key',
    'task 3f2b9c1e-7a4d-4e8b-9c2f-1d5e6a7b8c9d, image sha256:' + '9f'.repeat(32),
    'The token expired; rotate the password and check the secret store. Basic understanding, bearer authentication.',
    'ssh://git@example.com/o/r.git and https://example.com/a@b and mail ops@example.com',
    'input_tokens: 5120, maxTokens=4096, token: null, secret: string, PWD=/work/repo',
    'src/lib/token-budget.ts:123: export function monkey(key: id) { if (token === undefined) return }',
    'PASSWORD=$DB_PASSWORD TOKEN=${TOKEN} risk-assessment-of-the-whole-deployment',
    "['-----BEGIN OPENSSH PRIVATE KEY-----']) and the rest of the line\nmore -----END of it",
    'src/lib/token-budget.ts:123:export function x',
    'Tokens: 45.2k, total_tokens=1_200, tokens: ~5000, {"costTokens": 1.5}',
    'PASSWORD=$DB_PASS2 and Authorization: Bearer $TOKEN',
    "'-----BEGIN PRIVATE KEY-----'\n4200c59d8f1e2a3b4c5d6e7f8091a2b3c4d5e6f7 fix",
    "'-----BEGIN PRIVATE KEY-----'\n" + '9f'.repeat(32),
  ])('leaves %j alone', input => {
    expect(scrubSecrets(input, [])).toEqual({ text: input, count: 0 })
  })

  it.each([
    ['(Authorization: Bearer %s)', `(Authorization: Bearer ${R})`],
    ['`GH_TOKEN=%s`', `\`GH_TOKEN=${R}\``],
  ])('counts a token in %j once and keeps what follows it', (input, expected) => {
    expect(scrubSecrets(input.replace('%s', `ghp_${body}`), [])).toEqual({ text: expected, count: 1 })
  })

  it("removes Orion's own secret values wherever they appear", () => {
    const secrets = ownSecrets({
      NEXTAUTH_SECRET: 'own-value-long', GATEWAY_TOKEN: 'own-value', ORION_ENCRYPTION_KEY: 'k'.repeat(64),
      DATABASE_URL: 'postgresql://orion:db-pass-word@db:5432/orion', SHORT_TOKEN: 'abc', HOME: '/home/someone',
      SSO_HMAC_SECRET_PREVIOUS: 'previous-value', SLACK_WEBHOOK_URL: 'https://hooks.example.com/services/T0/B0/xyz',
      VAULT_CLIENT_KEY: '/vault-proxy-certs/orion-client.key',
    })
    expect(secrets).toEqual(['k'.repeat(64), 'https://hooks.example.com/services/T0/B0/xyz', 'own-value-long', 'previous-value', 'db-pass-word', 'own-value'])
    expect(scrubSecrets('own-value-long, own-value; db-pass-word /home/someone abc', secrets))
      .toEqual({ text: `${R}, ${R}; ${R} /home/someone abc`, count: 3 })
  })

  it.each([
    'a', 'token', 'token.', 'token= ', 'token="', 'token=\\"', "secret='\\", 'authorization: ', 'bearer ', '://', '://a:', '-eyJ', 'sk-', '-sk-a', 'ghp_', 'hvs.',
    '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '/api/webhooks/1', 'authorization: a ', '\\n', '\x1b[1m',
    '-----BEGIN PRIVATE KEY-----Comment',
    '-----BEGIN PRIVATE KEY-----\r\nComment ', '-----BEGIN PRIVATE KEY-----\\r\\nComment ',
  ])('stays fast on 256k of repeated %j', unit => {
    const started = performance.now()
    for (const input of [unit.repeat(Math.ceil(256_000 / unit.length)), unit + ' '.repeat(256_000), unit + 'a'.repeat(256_000)]) scrub(input)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  it.each(['tokens: 1', 'max=~1', 'a.ts: 1'])('stays fast on a long hostile value after %j', head => {
    const started = performance.now()
    for (const fill of ['.', ':', '_', '1', '%']) scrub(`${head}${fill.repeat(256_000)}a`)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  // The ingester accepts 16 MB: a pattern that overflows the regex stack would block it for good. 8 MB is enough to show that.
  it.each([
    '-eyJ', 'ghp_', 'github_pat_', 'glpat-', 'xoxb-', 'hvs.', 'sk_live_', 'orion_ak_', 'mcg_', '/api/webhooks/12345/',
    'sk-', 'bearer ', 'token=', 'token="', "token='", 'token=\\"', '-----BEGIN PRIVATE KEY-----\n',
  ])('does not throw on 8 MB after %j', unit => {
    for (const fill of ['a', '\\a']) expect(() => scrub(unit + fill.repeat(8e6 / fill.length))).not.toThrow()
  }, 60_000)

  it('does not throw on 8 MB of dashed lines in a key block', () => {
    for (const fill of ['a-', `\n-${body}`]) {
      expect(() => scrub(`-----BEGIN PRIVATE KEY-----\n${body}` + fill.repeat(Math.ceil(8e6 / fill.length)))).not.toThrow()
    }
  }, 60_000)
})
