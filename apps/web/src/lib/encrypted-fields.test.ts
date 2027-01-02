/**
 * Keeps ENCRYPTED_FIELDS complete, by reading source text:
 *  1. a schema String/Json/Bytes field whose name or comment (same line or directly above) looks secret is
 *     listed here or in NOT_ENCRYPTED;
 *  2. every file calling encrypt*() or putLogObject() is in WRITERS with its number of calls;
 *  3. the Prisma extension's fields are listed.
 * It cannot see: which column a value really lands in (WRITERS is kept by hand), an encrypt call under
 * another name (an aliased import other than encryptFn, a wrapper), encrypt passed as a function
 * (map(encrypt)), a secret-holding column with an innocent name written through an already counted call,
 * values nested inside a JSON object, code outside apps/<workspace>/src, or anything stored outside the database.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENCRYPTED_FIELDS } from './encrypted-fields'
import { __test } from './encryption-middleware'

const APPS = path.resolve(__dirname, '../../..')
const SECRET_NAME = /secret|token|password|api_?key|private_?key|kubeconfig|credential|encrypted|wrapped|recoverycodes/i
const NOT_ENCRYPTED = [
  'EnvironmentJoinToken.token', // SHA-256 (the localhost setup token: as issued)
  'Session.sessionToken', 'VerificationToken.token', // stored as issued
  'User.passwordHash', // bcrypt
  'User.totpSecret', 'User.totpRecoveryCodes', // plain text, still written at enrolment; the *Encrypted columns hold the encrypted copy
  'ManagedSecret.secretStore', 'ManagedSecret.secretStoreKind', 'ManagedSecret.targetSecretName', // names only
]
// file → [calls, the listed columns they write]
const WRITERS: Record<string, [number, ...string[]]> = {
  'web/src/app/api/admin/settings/route.ts': [1, 'SystemSetting.value'],
  'web/src/app/api/agents/[id]/mcp-token/route.ts': [1, 'Agent.mcpToken'],
  'web/src/app/api/auth/mfa/verify/route.ts': [1, 'User.totpRecoveryCodesEncrypted'],
  'web/src/app/api/auth/totp-login/route.ts': [1, 'User.totpRecoveryCodesEncrypted'],
  'web/src/app/api/auth/totp/generate/route.ts': [2, 'User.totpSecretEncrypted', 'User.totpRecoveryCodesEncrypted'],
  'web/src/app/api/auth/totp/recovery/route.ts': [1, 'User.totpRecoveryCodesEncrypted'],
  'web/src/app/api/internal/vault/unseal-keys/route.ts': [4, 'SystemSetting.value'],
  'web/src/app/api/setup/vault/route.ts': [4, 'SystemSetting.value'],
  'web/src/app/api/webhook-triggers/route.ts': [1, 'WebhookTrigger.secret'],
  'web/src/app/api/webhook-triggers/[id]/regenerate-secret/route.ts': [1, 'WebhookTrigger.secret'],
  'web/src/jobs/factory-transcripts.ts': [1, 'FactoryTranscript.wrappedKey'],
  'web/src/lib/auth.ts': [1, 'User.totpRecoveryCodesEncrypted'],
  'web/src/lib/encrypted-settings.ts': [2, 'SystemSetting.value'],
  'web/src/lib/encryption-backfill.ts': [1, 'Environment.gatewayToken', 'Environment.kubeconfig', 'Environment.federationToken', 'ExternalModel.apiKey'],
  'web/src/lib/encryption-middleware.ts': [2, 'Environment.gatewayToken', 'Environment.kubeconfig', 'Environment.federationToken', 'ExternalModel.apiKey'],
  'web/src/lib/environment-git-credentials.ts': [1, 'EnvironmentGitCredential.secret'],
  'web/src/lib/factory-log-store.ts': [2, 'FactoryTranscript.wrappedKey', 'FactoryBuildLog.wrappedKey'],
  'web/src/lib/github.ts': [1, 'User.githubTokenEncrypted'],
  'web/src/lib/seed-system-agents.ts': [3, 'Agent.mcpToken'],
  'web/src/lib/specs/deploy-key.ts': [1, 'FactoryRepoKey.secret'],
  'web/src/lib/totp-migration.ts': [2, 'User.totpSecretEncrypted', 'User.totpRecoveryCodesEncrypted'],
}
// The helper itself, and the rotation route, which only rewrites what is listed.
const SKIPPED = ['web/src/lib/encryption.ts', 'web/src/app/api/internal/encryption/rotate/route.ts']

const schema = readFileSync(path.join(APPS, 'web/prisma/schema.prisma'), 'utf8')
const models = new Map([...schema.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)].map(m => [m[1], m[2]]))
const listed = ENCRYPTED_FIELDS.map(f => `${f.model}.${f.field}`)
const sources = readdirSync(APPS).flatMap(app => {
  const src = path.join(APPS, app, 'src')
  return (readdirSync(src, { recursive: true }) as string[])
    .filter(file => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map(file => [`${app}/src/${file}`, readFileSync(path.join(src, file), 'utf8')])
})
const filesWith = (pattern: RegExp) => Object.fromEntries(sources
  .map(([file, code]) => [file, code.match(pattern)?.length ?? 0] as const).filter(([, calls]) => calls > 0))

describe('ENCRYPTED_FIELDS', () => {
  it('names real columns, with their stored type', () => {
    for (const { model, id, field, format } of ENCRYPTED_FIELDS) {
      expect(models.get(model), model).toMatch(new RegExp(`^\\s+${id}\\s+String\\b.*@id`, 'm'))
      expect(models.get(model), `${model}.${field}`).toMatch(new RegExp(`^\\s+${field}\\s+${format === 'text' ? 'String' : 'Json'}\\b`, 'm'))
      expect(models.get(model), model).not.toContain('@@map')
    }
  })

  it('has every schema field that looks like a secret', () => {
    const found = [...models].flatMap(([model, body]) => [...body.matchAll(/((?:^[ \t]*\/\/.*\n)*)^[ \t]+(\w+)[ \t]+(?:String|Json|Bytes)\b(.*)$/gm)]
      .filter(([, above, name, rest]) => SECRET_NAME.test(name) || /encrypt|enc:v1/i.test(above + rest))
      .map(([, , name]) => `${model}.${name}`))
    expect(found.filter(f => !listed.includes(f)).sort()).toEqual([...NOT_ENCRYPTED].sort())
  })

  it('knows every place that encrypts', () => {
    const calls = filesWith(/\b(encrypt(Json|WithKey|Fn)?|putLogObject)\(/g)
    for (const file of SKIPPED) delete calls[file]
    expect(calls).toEqual(Object.fromEntries(Object.entries(WRITERS).map(([file, [count]]) => [file, count])))
    expect(Object.values(WRITERS).flatMap(([, ...fields]) => fields).filter(f => !listed.includes(f))).toEqual([])
    expect(Object.keys(filesWith(/\bcreateCipher(iv)?\(/g)).sort()).toEqual(['web/src/lib/encryption.ts', 'web/src/lib/factory-log-store.ts'])
  })

  it('has every field the Prisma extension encrypts', () => {
    const extension = [...__test.ENCRYPTED_ENV_FIELDS.map(f => `Environment.${f}`), ...__test.ENCRYPTED_EXT_FIELDS.map(f => `ExternalModel.${f}`)]
    expect(extension.filter(f => !listed.includes(f))).toEqual([])
  })

  it('is what docs/SECURITY.md lists', () => {
    const doc = readFileSync(path.join(APPS, '../docs/SECURITY.md'), 'utf8')
    const rows = [...doc.matchAll(/^\| `(\w+)` \| `(\w+)` \|[^|\n]*\| ([^|\n]*) \|$/gm)].map(([, model, field, rule]) => `${model}.${field}: ${rule}`)
    const rules = { encrypt: 'encrypts it', skip: 'leaves it', report: 'stops, as unreadable' }
    expect(rows.sort()).toEqual(ENCRYPTED_FIELDS.map(f => `${f.model}.${f.field}: ${rules[f.plaintext]}`).sort())
  })
})
