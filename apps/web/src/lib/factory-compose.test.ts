/** The dispatcher request and factory log variables reach only the services meant to have them. Skipped without `docker compose`, except in CI, where it must run. */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const file = join(__dirname, '../../../../deploy/docker-compose.yml')
const hasCompose = (() => { try { execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' }); return true } catch { return false } })()
const KEYS = ['DISPATCHER_REQUESTS_URL', 'DISPATCHER_REQUESTS_TOKEN', 'DISPATCHER_REQUESTS_REPO', 'DISPATCHER_ARCHIVE_TOKEN']

type Services = Record<string, { environment?: Record<string, string> }>

/** The rendered services, for a .env holding only the required variables plus `extra`. */
function render(extra: Record<string, string> = {}): Services {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ORION_DOMAIN: 'orion.example.com', MANAGEMENT_IP: '10.0.0.2', VAULT_DOMAIN: 'vault.example.com', REDIS_PASSWORD: 'x', ...extra }
  const out = execFileSync('docker', ['compose', '-f', file, '--env-file', '/dev/null', '--profile', '*', 'config', '--format', 'json'],
    { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 10 * 1024 * 1024 })
  return JSON.parse(out.toString()).services
}

describe.skipIf(!hasCompose && !process.env.CI)('compose wiring of the dispatcher request and archive variables', () => {
  it('starts with a .env that lacks them, and leaves them empty on orion-worker (off)', () => {
    const services = render()
    for (const k of KEYS) expect(services['orion-worker'].environment?.[k]).toBe('')
  }, 30_000)

  it('passes set values to orion-worker only; web never gets the token', () => {
    const values = { DISPATCHER_REQUESTS_URL: 'https://dispatcher.example.com', DISPATCHER_REQUESTS_TOKEN: 'test-request-token', DISPATCHER_REQUESTS_REPO: 'example-org/example-repo', DISPATCHER_ARCHIVE_TOKEN: 'test-archive-token' }
    const { 'orion-worker': worker, ...others } = render(values)
    expect(worker.environment).toMatchObject(values)
    expect(others.orion).toBeDefined()
    for (const k of KEYS) expect(others.orion.environment).not.toHaveProperty(k)
    // Nor under another name, in any other service.
    expect(JSON.stringify(others)).not.toContain(values.DISPATCHER_REQUESTS_TOKEN)
    expect(JSON.stringify(others)).not.toContain(values.DISPATCHER_ARCHIVE_TOKEN)
  }, 30_000)
})

describe.skipIf(!hasCompose && !process.env.CI)('compose wiring of the factory log store', () => {
  const PUT = { FACTORY_LOGS_S3_ACCESS_KEY_ID: 'test-put-id', FACTORY_LOGS_S3_SECRET_ACCESS_KEY: 'test-put-secret' }
  const GET = { FACTORY_LOGS_S3_READ_ACCESS_KEY_ID: 'test-get-id', FACTORY_LOGS_S3_READ_SECRET_ACCESS_KEY: 'test-get-secret' }
  const STORE = { FACTORY_LOGS_S3_ENDPOINT: 'http://minio:9000', FACTORY_LOGS_S3_BUCKET: 'orion-factory-logs', FACTORY_LOGS_S3_REGION: 'us-east-1' }

  it('starts with a .env that lacks the keys, which leaves them empty (not configured)', () => {
    const services = render()
    for (const name of ['orion', 'orion-worker']) expect(services[name].environment).toMatchObject(STORE)
    for (const k of Object.keys(PUT)) expect(services['orion-worker'].environment?.[k]).toBe('')
    for (const k of Object.keys(GET)) expect(services.orion.environment?.[k]).toBe('')
  }, 30_000)

  it('gives the put key to orion-worker only and the get key to web only', () => {
    const { orion, 'orion-worker': worker, 'minio-init': init, ...others } = render({ ...PUT, ...GET })
    expect(worker.environment).toMatchObject(PUT)
    expect(orion.environment).toMatchObject(GET)
    expect(init.environment).toMatchObject({ ...PUT, ...GET })
    for (const k of Object.keys(PUT)) expect(orion.environment).not.toHaveProperty(k)
    for (const k of Object.keys(GET)) expect(worker.environment).not.toHaveProperty(k)
    for (const secret of ['test-put-secret', 'test-get-secret']) expect(JSON.stringify(others)).not.toContain(secret)
    expect(JSON.stringify(orion)).not.toContain('test-put-secret')
    expect(JSON.stringify(worker)).not.toContain('test-get-secret')
  }, 30_000)

  it('mounts the init script, and keeps the MinIO root password out of the init command line', () => {
    const init = render({ MINIO_ROOT_PASSWORD: 'test-root-password', AUDIT_EXPORT_S3_BUCKET: 'test-audit-bucket' })['minio-init'] as Record<string, unknown>
    expect(init.entrypoint).toEqual(['/bin/sh', '/minio-init.sh'])
    expect(init.volumes).toContainEqual(expect.objectContaining({ target: '/minio-init.sh', read_only: true }))
    expect(init.environment).toMatchObject({ AUDIT_EXPORT_S3_BUCKET: 'test-audit-bucket' })
    expect(JSON.stringify([init.entrypoint, init.command])).not.toContain('test-root-password')
  }, 30_000)
})
