/** The dispatcher request variables reach orion-worker and no other service. Skipped without `docker compose`, except in CI, where it must run. */
import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const file = join(__dirname, '../../../../deploy/docker-compose.yml')
const hasCompose = (() => { try { execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' }); return true } catch { return false } })()
const KEYS = ['DISPATCHER_REQUESTS_URL', 'DISPATCHER_REQUESTS_TOKEN', 'DISPATCHER_REQUESTS_REPO']

type Services = Record<string, { environment?: Record<string, string> }>

/** The rendered services, for a .env holding only the required variables plus `extra`. */
function render(extra: Record<string, string> = {}): Services {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ORION_DOMAIN: 'orion.example.com', MANAGEMENT_IP: '10.0.0.2', VAULT_DOMAIN: 'vault.example.com', REDIS_PASSWORD: 'x', ...extra }
  const out = execFileSync('docker', ['compose', '-f', file, '--env-file', '/dev/null', '--profile', '*', 'config', '--format', 'json'],
    { env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 10 * 1024 * 1024 })
  return JSON.parse(out.toString()).services
}

describe.skipIf(!hasCompose && !process.env.CI)('compose wiring of the dispatcher request variables', () => {
  it('starts with a .env that lacks them, and leaves them empty on orion-worker (off)', () => {
    const services = render()
    for (const k of KEYS) expect(services['orion-worker'].environment?.[k]).toBe('')
  }, 30_000)

  it('passes set values to orion-worker only; web never gets the token', () => {
    const values = { DISPATCHER_REQUESTS_URL: 'https://dispatcher.example.com', DISPATCHER_REQUESTS_TOKEN: 'test-request-token', DISPATCHER_REQUESTS_REPO: 'example-org/example-repo' }
    const { 'orion-worker': worker, ...others } = render(values)
    expect(worker.environment).toMatchObject(values)
    expect(others.orion).toBeDefined()
    for (const k of KEYS) expect(others.orion.environment).not.toHaveProperty(k)
    // Nor under another name, in any other service.
    expect(JSON.stringify(others)).not.toContain(values.DISPATCHER_REQUESTS_TOKEN)
  }, 30_000)
})
