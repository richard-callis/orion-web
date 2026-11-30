/**
 * encryptionExtension (Prisma 7 replacement for the removed `$use` middleware):
 * encrypts secret fields on write and decrypts them on read, only for
 * Environment and ExternalModel.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { randomBytes } from 'node:crypto'

beforeAll(() => {
  process.env.ORION_ENCRYPTION_KEY = randomBytes(32).toString('base64')
})

import { __test } from './encryption-middleware'
import { encrypt, resetPlaintextWarnings } from './encryption'

const { encryptArgs, processResult, hasNestedEnvSecretWrite } = __test

describe('encryptionExtension helpers', () => {
  it('encrypts Environment secrets on create/update/upsert/connectOrCreate', () => {
    const data = { name: 'prod', gatewayToken: 'tok', kubeconfig: 'kc', federationToken: 'ft' }
    const created = encryptArgs({ data }, 'Environment', 'create') as { data: Record<string, string> }
    expect(created.data.name).toBe('prod')
    for (const f of ['gatewayToken', 'kubeconfig', 'federationToken']) expect(created.data[f]).toMatch(/^enc:v1:/)

    const upserted = encryptArgs({ where: { id: 'e1' }, create: { gatewayToken: 'a' }, update: { gatewayToken: 'b' } }, 'Environment', 'upsert') as Record<string, Record<string, string>>
    expect(upserted.create.gatewayToken).toMatch(/^enc:v1:/)
    expect(upserted.update.gatewayToken).toMatch(/^enc:v1:/)

    const coc = encryptArgs({ connectOrCreate: { where: { id: 'e1' }, create: { kubeconfig: 'x' } } }, 'Environment', 'connectOrCreate') as { connectOrCreate: { create: Record<string, string> } }
    expect(coc.connectOrCreate.create.kubeconfig).toMatch(/^enc:v1:/)
  })

  it('does not double-encrypt values that are already encrypted', () => {
    const already = encrypt('secret')
    const out = encryptArgs({ data: { gatewayToken: already } }, 'Environment', 'update') as { data: Record<string, string> }
    expect(out.data.gatewayToken).toBe(already)
  })

  it('encrypts ExternalModel.apiKey and leaves reads/deletes untouched', () => {
    const out = encryptArgs({ data: { apiKey: 'sk-123' } }, 'ExternalModel', 'create') as { data: Record<string, string> }
    expect(out.data.apiKey).toMatch(/^enc:v1:/)
    const args = { where: { id: 'm1' } }
    expect(encryptArgs(args, 'ExternalModel', 'findUnique')).toBe(args)
    expect(encryptArgs(args, 'Environment', 'delete')).toBe(args)
  })

  it('encrypts createMany rows and the explicit { set } update form', () => {
    const many = encryptArgs({ data: [{ gatewayToken: 'a' }, { name: 'x' }] }, 'Environment', 'createMany') as { data: Record<string, string>[] }
    expect(many.data[0].gatewayToken).toMatch(/^enc:v1:/)
    expect(many.data[1]).toEqual({ name: 'x' })
    const set = encryptArgs({ data: { kubeconfig: { set: 'kc' } } }, 'Environment', 'updateManyAndReturn') as { data: { kubeconfig: { set: string } } }
    expect(set.data.kubeconfig.set).toMatch(/^enc:v1:/)
  })

  it('does not warn when reading encrypted values', () => {
    resetPlaintextWarnings()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    processResult({ gatewayToken: encrypt('tok'), kubeconfig: encrypt('kc'), federationToken: null }, 'Environment')
    expect(warn).not.toHaveBeenCalled()
    processResult({ gatewayToken: 'legacy-plain' }, 'Environment')
    expect(String(warn.mock.calls[0][0])).toContain('Environment.gatewayToken')
    warn.mockRestore()
  })

  it('decrypts results (single row and lists); corrupt values become null', () => {
    const row = { id: 'e1', gatewayToken: encrypt('tok'), kubeconfig: 'enc:v1:not-valid-base64!!', name: 'prod' }
    expect(processResult(row, 'Environment')).toEqual({ id: 'e1', gatewayToken: 'tok', kubeconfig: null, name: 'prod' })
    expect(processResult([{ apiKey: encrypt('sk') }], 'ExternalModel')).toEqual([{ apiKey: 'sk' }])
    expect(processResult(null, 'Environment')).toBeNull()
    expect(processResult(3, 'Environment')).toBe(3)
  })

  it.each([
    ['gateway join / rotate-token', 'Environment', 'update', { gatewayToken: 'mcga_fake' }],
    ['kubeconfig import / credentials / preflight', 'Environment', 'update', { kubeconfig: 'a3ViZQ==' }],
    ['environment create (federationToken)', 'Environment', 'create', { name: 'e', federationToken: 'fed' }],
    ['admin model create / setup ai-provider', 'ExternalModel', 'create', { name: 'm', apiKey: 'sk-test' }],
    ['admin model update', 'ExternalModel', 'update', { apiKey: 'sk-test2' }],
  ])('write path "%s" always stores enc:v1:', (_n, model, op, data) => {
    const out = encryptArgs({ data }, model, op) as { data: Record<string, string> }
    for (const [k, v] of Object.entries(data)) {
      if (k === 'name') continue
      expect(out.data[k]).toMatch(/^enc:v1:/)
      expect(out.data[k]).not.toContain(v)
    }
  })

  it('fails closed: with no ORION_ENCRYPTION_KEY a secret write throws instead of storing plaintext', () => {
    const key = process.env.ORION_ENCRYPTION_KEY
    delete process.env.ORION_ENCRYPTION_KEY
    try {
      expect(() => encryptArgs({ data: { gatewayToken: 'tok' } }, 'Environment', 'update')).toThrow(/ORION_ENCRYPTION_KEY/)
      expect(() => encryptArgs({ data: { status: 'connected' } }, 'Environment', 'update')).not.toThrow()
    } finally { process.env.ORION_ENCRYPTION_KEY = key }
  })

  it('detects nested Environment secret writes from other models only', () => {
    expect(hasNestedEnvSecretWrite({ data: { environment: { create: { name: 'e', gatewayToken: 't' } } } })).toBe(true)
    expect(hasNestedEnvSecretWrite({ data: { environment: { update: { kubeconfig: 'k' } } } })).toBe(true)
    expect(hasNestedEnvSecretWrite({ data: { environments: { create: [{ federationToken: 'f' }] } } })).toBe(true)
    expect(hasNestedEnvSecretWrite({ data: { coreDnsEnvironment: { update: { gatewayToken: 't' } } } })).toBe(true)
    expect(hasNestedEnvSecretWrite({ data: { environmentsCreated: { create: [{ kubeconfig: 'k' }] } } })).toBe(true)
    expect(hasNestedEnvSecretWrite([undefined])).toBe(false)
    // select/include/where are not write payloads; the hook passes only data/create/update here
    expect(hasNestedEnvSecretWrite([undefined, undefined, undefined])).toBe(false)
    expect(hasNestedEnvSecretWrite({ data: { environment: { connect: { id: 'e1' } }, name: 'x' } })).toBe(false)
    expect(hasNestedEnvSecretWrite({ data: { gatewayToken: 'top-level-other-model' } })).toBe(false)
  })
})
