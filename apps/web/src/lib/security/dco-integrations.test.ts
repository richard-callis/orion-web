import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ prisma: {} }))

import { prisma } from '@/lib/db'
import { classifyError, classifyStatus, esoProblems, outageMessage, outageReason, probe, withOutageReasons, type FailureClass } from './dco-integrations'

const withCause = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code }) })
const named = (name: string) => Object.assign(new Error('x'), { name })

describe('failure classes', () => {
  it.each<[string, unknown, FailureClass]>([
    ['unresolvable name', withCause('ENOTFOUND'), 'dns'],
    ['temporary resolver failure', withCause('EAI_AGAIN'), 'dns'],
    ['connect timeout (dropped SYN)', withCause('UND_ERR_CONNECT_TIMEOUT'), 'tcp_timeout'],
    ['OS connect timeout', withCause('ETIMEDOUT'), 'tcp_timeout'],
    ['connection refused', withCause('ECONNREFUSED'), 'tcp_refused'],
    ['no route to host', withCause('EHOSTUNREACH'), 'tcp_unreachable'],
    ['connection reset', withCause('ECONNRESET'), 'tcp_unreachable'],
    ['expired or unknown certificate', withCause('CERT_HAS_EXPIRED'), 'tls'],
    ['self-signed certificate', withCause('DEPTH_ZERO_SELF_SIGNED_CERT'), 'tls'],
    ['TLS protocol error', withCause('ERR_TLS_CERT_ALTNAME_INVALID'), 'tls'],
    ['no answer before the deadline', named('TimeoutError'), 'response_timeout'],
    ['aborted request', named('AbortError'), 'response_timeout'],
    ['undici abort wording', new Error('The operation was aborted due to timeout'), 'response_timeout'],
    ['TimeoutError name with a string code', Object.assign(new Error('x'), { name: 'TimeoutError', code: 'ETIMEOUT_X' }), 'response_timeout'],
    ['AbortError name with a node abort code', Object.assign(new Error('x'), { name: 'AbortError', code: 'ABORT_ERR' }), 'response_timeout'],
    ['node:http timeout (Vault client)', new Error('Vault request timed out'), 'response_timeout'],
    ['anything else', new Error('boom'), 'other'],
  ])('%s → %s', (_n, err, want) => { expect(classifyError(err).failure).toBe(want) })

  it('a real AbortSignal.timeout reason (numeric DOMException code 23) is a response timeout', async () => {
    const s = AbortSignal.timeout(1)
    await new Promise(r => setTimeout(r, 20))
    expect(classifyError(s.reason)).toEqual({ failure: 'response_timeout', code: 'TimeoutError' })
  })

  it('keeps the error code, never the message', () => {
    expect(classifyError(withCause('ECONNREFUSED'))).toEqual({ failure: 'tcp_refused', code: 'ECONNREFUSED' })
    expect(JSON.stringify(classifyError(new Error('token tok-secret at http://10.0.0.5')))).not.toMatch(/tok-secret|10\.0\.0\.5/)
  })

  it.each<[number, FailureClass]>([[401, 'auth'], [403, 'auth'], [404, 'http_4xx'], [429, 'http_4xx'], [500, 'http_5xx'], [502, 'http_5xx'], [302, 'other']])('HTTP %i → %s', (s, want) => {
    expect(classifyStatus(s)).toBe(want)
  })

  it('probe maps a refused status and a thrown error, and cancels the body of an answer', async () => {
    const ok = await probe('http://svc.example.com/x', {}, (async () => new Response('x', { status: 200 })) as typeof fetch)
    expect(ok).toMatchObject({ ok: true, status: 200 })
    const bad = await probe('http://svc.example.com/x', {}, (async () => new Response('x', { status: 503 })) as typeof fetch)
    expect(bad).toMatchObject({ ok: false, failure: 'http_5xx', status: 503 })
    const down = await probe('http://svc.example.com/x', {}, (async () => { throw withCause('ENOTFOUND') }) as typeof fetch)
    expect(down).toMatchObject({ ok: false, failure: 'dns', code: 'ENOTFOUND' })
  })
})

describe('esoProblems', () => {
  const NOW = new Date('2026-11-29T10:00:00Z')
  const item = (over: object) => ({ metadata: { namespace: 'a', name: 'n', creationTimestamp: '2026-11-29T09:59:00Z' }, ...over })
  const cond = (status: string, minAgo: number, reason = 'SecretSyncedError') => ({ status: { conditions: [{ type: 'Ready', status, reason, lastTransitionTime: new Date(NOW.getTime() - minAgo * 60_000).toISOString() }] } })
  const run = (items: object[]) => esoProblems('ExternalSecret', JSON.stringify({ items }), NOW)

  it('ignores Ready objects and not-Ready ones inside the grace', () => {
    expect(run([item(cond('True', 300)), item(cond('False', 9))])).toEqual([])
  })
  it('reports not-Ready beyond the grace with only the reason', () => {
    expect(run([item(cond('False', 11))])).toEqual([{ kind: 'ExternalSecret', namespace: 'a', name: 'n', reason: 'SecretSyncedError', since: new Date(NOW.getTime() - 11 * 60_000).toISOString() }])
  })
  it('an object with no Ready condition is judged by its age', () => {
    expect(run([item({})])).toEqual([]) // created a minute ago
    expect(run([item({ metadata: { name: 'old', creationTimestamp: '2026-11-29T08:00:00Z' } })])).toMatchObject([{ name: 'old', reason: 'NoReadyCondition' }])
  })
  it('an empty or item-less list is healthy', () => {
    expect(run([])).toEqual([])
    expect(esoProblems('ClusterSecretStore', '{}', NOW)).toEqual([])
  })
})

describe('outageMessage (the Infrastructure page)', () => {
  const now = new Date('2026-11-29T10:00:00Z')
  it('states class, target host, last success and that the reverse direction works', () => {
    const m = outageMessage('tcp_timeout', 'UND_ERR_CONNECT_TIMEOUT', 'http://gw.example.com:8080/tools', new Date(now.getTime() - 600_000), new Date(now.getTime() - 20_000), now)
    expect(m.error).toBe('ORION cannot reach the gateway (tcp_timeout, UND_ERR_CONNECT_TIMEOUT)')
    expect(m.detail).toContain('Target: gw.example.com:8080')
    expect(m.detail).toContain('Last successful call from ORION: 10 min ago')
    expect(m.detail).toContain('gateway → ORION direction works')
    expect(m.detail).not.toContain('/tools')
  })
  it('says the gateway accepted the connection when it did not answer in time', () => {
    const m = outageMessage('response_timeout', 'TimeoutError', 'http://gw.example.com', null, null, now)
    expect(m.error).toBe('The gateway accepted the connection but did not answer in time (response_timeout, TimeoutError)')
  })
  it.each([[30, '30 min ago'], [150, '3 h ago'], [3 * 1440, '3 d ago']])('formats %i minutes of silence as %s', (min, want) => {
    expect(outageMessage('dns', 'ENOTFOUND', 'http://gw.example.com', new Date(now.getTime() - min * 60_000), null, now).detail).toContain(`Last successful call from ORION: ${want}`)
  })
  it('does not claim the reverse direction works without a fresh heartbeat', () => {
    const m = outageMessage('dns', 'ENOTFOUND', 'http://gw.example.com', null, null, now)
    expect(m.detail).toContain('Last successful call from ORION: never')
    expect(m.detail).not.toContain('direction works')
  })
})

describe('outageReason', () => {
  it.each<[FailureClass, string]>([
    ['dns', 'name does not resolve'], ['tcp_timeout', 'connection timed out'], ['tcp_refused', 'connection refused'], ['tcp_unreachable', 'host unreachable or connection reset'], ['tls', 'TLS check failed'],
    ['auth', 'credentials rejected'], ['http_4xx', 'request rejected'], ['http_5xx', 'target failing'], ['response_timeout', 'timeout'], ['other', 'unclassified failure'],
  ])('%s has a fixed phrase', (f, phrase) => { expect(outageReason(f, 'gateway')).toBe(`Orion can't reach the gateway (${phrase})`) })

  it('names the target kind and rejects anything unknown (no raw text passes through)', () => {
    expect(outageReason('dns', 'vault')).toBe("Orion can't reach Vault (name does not resolve)")
    expect(outageReason('dns', 'git server')).toBe("Orion can't reach the Git server (name does not resolve)")
    expect(outageReason('http://10.0.0.5/x', 'gateway')).toBeNull()
    expect(outageReason('dns', 'toString')).toBeNull()
    expect(outageReason(undefined, 'gateway')).toBeNull()
  })

  it('withOutageReasons reads the open gateway outage of error environments only', async () => {
    const findMany = vi.fn(async () => [
      { environmentId: 'e1', rawEvent: { failureClass: 'tls', targetKind: 'gateway' } },
      { environmentId: 'e1', rawEvent: { failureClass: 'tcp_timeout', targetKind: 'gateway', recoveredAt: '2026-01-01T00:00:00Z' } },
      { environmentId: 'e2', rawEvent: { failureClass: 'weird', targetKind: 'gateway' } },
    ])
    Object.assign(prisma, { securityEvent: { findMany } })
    const out = await withOutageReasons([{ id: 'e1', status: 'error' }, { id: 'e2', status: 'error' }, { id: 'e3', status: 'connected' }, { id: 'e4', status: 'error' }])
    expect(out.map(e => e.outageReason)).toEqual(["Orion can't reach the gateway (TLS check failed)", null, null, null])
    expect(findMany).toHaveBeenCalledOnce()
    expect((findMany.mock.calls[0] as any[])[0].where).toEqual({ type: 'dco.integration.down', source: 'gateway_inbound', environmentId: { in: ['e1', 'e2', 'e4'] } })
    findMany.mockClear()
    await withOutageReasons([{ id: 'e3', status: 'connected' }])
    expect(findMany).not.toHaveBeenCalled()
  })

  it('an open event older than a newer recovered one is an orphan and gives no reason', async () => {
    const findMany = vi.fn(async () => [
      { environmentId: 'e1', rawEvent: { failureClass: 'tcp_timeout', targetKind: 'gateway', recoveredAt: '2026-01-01T00:00:00Z' } },
      { environmentId: 'e1', rawEvent: { failureClass: 'tls', targetKind: 'gateway' } },
    ])
    Object.assign(prisma, { securityEvent: { findMany } })
    const out = await withOutageReasons([{ id: 'e1', status: 'error' }])
    expect(out[0].outageReason).toBeNull()
  })

  it('a failing lookup leaves every outageReason null instead of throwing', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    Object.assign(prisma, { securityEvent: { findMany: vi.fn(async () => { throw new Error('db down at 10.0.0.9') }) } })
    const out = await withOutageReasons([{ id: 'e1', status: 'error' }, { id: 'e2', status: 'error' }])
    expect(out.map(e => e.outageReason)).toEqual([null, null])
    expect(err).toHaveBeenCalledWith('[dco-integrations] outage reasons:', 'Error')
    err.mockRestore()
  })
})
