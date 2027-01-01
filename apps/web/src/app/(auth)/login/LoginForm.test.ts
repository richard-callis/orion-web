/** Sign-in states. Server-rendered and called directly (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ query: '', signIn: vi.fn() }))
vi.mock('next-auth/react', () => ({ signIn: h.signIn }))
vi.mock('next/navigation', () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams(h.query) }))

import LoginForm, { attemptSignIn } from './LoginForm'

const render = (authentikEnabled = false) => renderToStaticMarkup(createElement(LoginForm, { authentikEnabled }))

beforeEach(() => { h.query = ''; h.signIn.mockReset() })
afterEach(() => { vi.unstubAllGlobals() })

describe('LoginForm', () => {
  it('first step: labelled fields, one primary button, no error, nothing about single sign-on', () => {
    const html = render()
    expect(html).toContain('for="login-username"')
    expect(html).toContain('for="login-password"')
    expect(html).toMatch(/type="submit"[^>]*bg-accent/)
    expect(html).not.toContain('role="alert"')
    expect(html).not.toContain('sign-in service')
  })

  it('single sign-on configured: it comes first and the password button steps back', () => {
    const html = render(true)
    expect(html.indexOf('Sign in with your sign-in service')).toBeLessThan(html.indexOf('login-username'))
    expect(html).toContain('or with a password')
    expect(html).toMatch(/type="submit"[^>]*bg-bg-raised/)
    expect(html).not.toMatch(/type="submit"[^>]*hover:bg-accent/)
  })

  it('wrong password: announced, tied to both fields', () => {
    h.query = 'error=CredentialsSignin'
    const html = render()
    expect(html).toMatch(/id="login-error" role="alert".*Username or password is not right\./)
    expect(html.match(/aria-invalid="true"/g)).toHaveLength(2)
    expect(html.match(/aria-describedby="login-error"/g)).toHaveLength(2)
  })
})

describe('attemptSignIn', () => {
  it('sends the same request as before and stays quiet on success', async () => {
    h.signIn.mockResolvedValue({ error: null })
    expect(await attemptSignIn('owner', 'pw')).toBe('')
    expect(h.signIn).toHaveBeenCalledWith('credentials', { username: 'owner', password: 'pw', redirect: false })
  })

  it.each([['CredentialsSignin', /not right/], ['MFA_REQUIRED', /second step/], ['db exploded', /^Sign-in failed\. Try again\.$/]])(
    'result %s', async (error, message) => {
      h.signIn.mockResolvedValue({ error })
      expect(await attemptSignIn('owner', 'pw')).toMatch(message)
    })

  it('too many tries: a rate-limit answer without a url', async () => {
    h.signIn.mockImplementation(async () => new URL(String(undefined)))
    expect(await attemptSignIn('owner', 'pw')).toMatch(/Too many tries.*15 minutes/)
  })

  it('server not reachable: the request fails, or the browser is offline and none is made', async () => {
    h.signIn.mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await attemptSignIn('owner', 'pw')).toMatch(/cannot be reached/)
    h.signIn.mockClear()
    vi.stubGlobal('navigator', { onLine: false })
    expect(await attemptSignIn('owner', 'pw')).toMatch(/cannot be reached/)
    expect(h.signIn).not.toHaveBeenCalled()
  })
})
