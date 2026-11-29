/** `claude setup-token` flow (deploy/orion-claude/setup-token.js): the token never appears in poll output. */
import { describe, it, expect } from 'vitest'
import { createRequire } from 'module'

interface Flow {
  start(): { status: string; authUrl: string | null }
  poll(): { status: string; authUrl: string | null }
  code(c: string): { error?: string; status: string | number }
  take(): string | null
  reset(): void
}
const { SetupTokenFlow } = createRequire(import.meta.url)('../../../../deploy/orion-claude/setup-token.js') as { SetupTokenFlow: new (spawn: (a: string[]) => unknown) => Flow }

const TOKEN = 'sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-example'

function fakePty() {
  const p = { data: (_: string) => {}, exit: (_: { exitCode: number }) => {}, written: [] as string[], killed: false,
    onData(cb: (s: string) => void) { p.data = cb }, onExit(cb: (e: { exitCode: number }) => void) { p.exit = cb },
    write(s: string) { p.written.push(s) }, kill() { p.killed = true } }
  return p
}

describe('SetupTokenFlow', () => {
  it('surfaces the URL, takes the code on stdin, and never returns the token from poll', () => {
    const pty = fakePty()
    const flow = new SetupTokenFlow(() => pty)
    expect(flow.start().status).toBe('starting')
    pty.data('\x1b[1mVisit\x1b[0m https://claude.ai/oauth/authorize?code=true&client_id=x\r\n')
    expect(flow.poll()).toEqual({ status: 'waiting', authUrl: 'https://claude.ai/oauth/authorize?code=true&client_id=x' })

    expect(flow.code('abc123#state-9').status).toBe('completing')
    expect(pty.written).toEqual(['abc123#state-9\r'])

    pty.data(`Your token:\n${TOKEN}\n`)
    const mid = JSON.stringify(flow.poll())
    expect(mid).not.toContain('sk-ant')
    pty.exit({ exitCode: 0 })

    const done = flow.poll()
    expect(done.status).toBe('done')
    expect(Object.keys(done).sort()).toEqual(['authUrl', 'status'])
    expect(JSON.stringify(done)).not.toContain(TOKEN)
    expect(flow.take()).toBe(TOKEN)
    flow.reset()
    expect(flow.take()).toBeNull()
  })

  it('does not echo the token even if the CLI prints it on the URL line', () => {
    const pty = fakePty()
    const flow = new SetupTokenFlow(() => pty)
    flow.start()
    pty.data(`${TOKEN} https://claude.ai/oauth/authorize\n`)
    expect(JSON.stringify(flow.poll())).not.toContain(TOKEN)
  })

  it('errors, with no token, when the CLI exits non-zero or prints no token', () => {
    for (const exitCode of [1, 0]) {
      const pty = fakePty()
      const flow = new SetupTokenFlow(() => pty)
      flow.start()
      pty.data(exitCode ? `failed ${TOKEN}\n` : 'done, nothing printed\n')
      pty.exit({ exitCode })
      expect(flow.poll().status).toBe('error')
      expect(flow.take()).toBeNull()
    }
  })

  it('rejects malformed codes and a code with no flow running', () => {
    const flow = new SetupTokenFlow(() => fakePty())
    expect(flow.code('x y; rm').error).toMatch(/Invalid code/)
    expect(flow.code('abcd1234').error).toMatch(/No setup-token flow/)
  })
})
