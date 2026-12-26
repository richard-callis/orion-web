import { describe, it, expect } from 'vitest'
import { ownSecrets, scrubSecrets } from './redact'

// Synthetic values, joined at run time so no scanner mistakes this file for a leak.
const R = '[REDACTED]'
const body = 'a1B2c3D4'.repeat(5)
const jwt = `eyJ${body}.eyJ${body}.${body}`
const pem = (label: string) => `-----BEGIN ${label}PRIVATE KEY-----\n${body}\n-----END ${label}PRIVATE KEY-----`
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
  ])('leaves %j alone', input => {
    expect(scrubSecrets(input, [])).toEqual({ text: input, count: 0 })
  })

  it("removes Orion's own secret values wherever they appear", () => {
    const secrets = ownSecrets({
      NEXTAUTH_SECRET: 'own-value-long', GATEWAY_TOKEN: 'own-value', ORION_ENCRYPTION_KEY: 'k'.repeat(64),
      DATABASE_URL: 'postgresql://orion:db-pass-word@db:5432/orion', SHORT_TOKEN: 'abc', HOME: '/home/someone',
    })
    expect(secrets).toEqual(['k'.repeat(64), 'own-value-long', 'db-pass-word', 'own-value'])
    expect(scrubSecrets('own-value-long, own-value; db-pass-word /home/someone abc', secrets))
      .toEqual({ text: `${R}, ${R}; ${R} /home/someone abc`, count: 3 })
  })

  it.each([
    'a', 'token', 'token.', 'token= ', 'token="', 'token=\\"', "secret='\\", 'authorization: ', 'bearer ', '://', '://a:', '-eyJ', 'sk-', '-sk-a', 'ghp_', 'hvs.',
    '-----BEGIN PRIVATE KEY-----', '-----BEGIN ', '/api/webhooks/1',
  ])('stays fast on 256k of repeated %j', unit => {
    const started = performance.now()
    for (const input of [unit.repeat(Math.ceil(256_000 / unit.length)), unit + ' '.repeat(256_000), unit + 'a'.repeat(256_000)]) scrub(input)
    expect(performance.now() - started).toBeLessThan(2000)
  })

  // The ingester accepts 16 MB: a pattern that overflows the regex stack there would block it for good.
  it.each([
    '-eyJ', 'ghp_', 'github_pat_', 'glpat-', 'xoxb-', 'hvs.', 'sk_live_', 'orion_ak_', 'mcg_', '/api/webhooks/12345/',
    'sk-', 'bearer ', 'token=', 'token="', "token='", 'token=\\"',
  ])('does not throw on 16 MB after %j', unit => {
    for (const fill of ['a', '\\a']) expect(() => scrub(unit + fill.repeat(16e6 / fill.length))).not.toThrow()
  })
})
