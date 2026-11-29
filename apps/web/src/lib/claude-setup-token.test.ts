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
const req = createRequire(import.meta.url)
const { SetupTokenFlow, tokenMatches } = req('../../../../deploy/orion-claude/setup-token.js') as {
  SetupTokenFlow: new (spawn: (a: string[]) => unknown) => Flow
  tokenMatches: (given: unknown, want: unknown) => boolean
}
const { buildClaudeEnv } = req('../../../../deploy/orion-claude/prompt.js') as { buildClaudeEnv: (t?: string, base?: Record<string, string>) => Record<string, string> }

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

describe('SetupTokenFlow lifecycle', () => {
  it('keeps a captured token when Connect is clicked again', () => {
    const pty = fakePty()
    const flow = new SetupTokenFlow(() => pty)
    flow.start(); pty.data('https://claude.ai/x\n'); flow.code('abcd1234'); pty.data(`${TOKEN}\n`); pty.exit({ exitCode: 0 })
    expect(flow.start().status).toBe('done')
    expect(flow.take()).toBe(TOKEN)
  })

  it('ignores late events from a cancelled process', () => {
    const old = fakePty(), fresh = fakePty()
    const ptys = [old, fresh]
    const flow = new SetupTokenFlow(() => ptys.shift())
    flow.start(); flow.reset(); flow.start()
    old.data('late output https://claude.ai/old\n')
    old.exit({ exitCode: 1 })
    expect(flow.poll()).toEqual({ status: 'starting', authUrl: null })
    expect(flow.code('abcd1234').error).toBeUndefined()
    expect(fresh.written).toEqual(['abcd1234\r'])
  })

  it('goes back to waiting with a fixed message when the CLI rejects the code', () => {
    const pty = fakePty()
    const flow = new SetupTokenFlow(() => pty)
    flow.start(); pty.data('https://claude.ai/x\n'); flow.code('abcd1234')
    pty.data('\x1b[31mInvalid code. Please try again\x1b[0m\n')
    expect(flow.poll()).toEqual({ status: 'waiting', authUrl: 'https://claude.ai/x', error: 'The code was rejected — paste it again' })
    flow.code('efgh5678')
    expect(flow.poll()).not.toHaveProperty('error')
  })
})

describe('x-mcp-token gate', () => {
  it('accepts only the exact token, and nothing when none is configured', () => {
    expect(tokenMatches('secret-1', 'secret-1')).toBe(true)
    expect(tokenMatches('secret-2', 'secret-1')).toBe(false)
    expect(tokenMatches('', 'secret-1')).toBe(false)
    expect(tokenMatches(undefined, 'secret-1')).toBe(false)
    expect(tokenMatches('', '')).toBe(false)
    expect(tokenMatches(undefined, '')).toBe(false)
  })
})

describe('buildClaudeEnv', () => {
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1' }
  it('passes a well-formed token as CLAUDE_CODE_OAUTH_TOKEN and strips the API key', () => {
    const env = buildClaudeEnv(TOKEN, base)
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN)
    expect(env).toMatchObject({ PATH: '/bin' })
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(env).not.toHaveProperty('CLAUDECODE')
  })
  it('ignores a malformed or missing token (the CLI then uses the credentials file)', () => {
    for (const t of [undefined, '', 'sk-ant-short', `${TOKEN}\n`, 'x sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv']) {
      expect(buildClaudeEnv(t, base)).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN')
    }
  })
})
