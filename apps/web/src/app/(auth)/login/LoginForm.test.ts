/** Sign-in states. Server-rendered and called directly (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ query: '', signIn: vi.fn(), getProviders: vi.fn(), clicks: [] as unknown[] }))
vi.mock('next-auth/react', () => ({ signIn: h.signIn, getProviders: h.getProviders }))
// The real Button, noting each onClick so a test can press it without a DOM.
vi.mock('@/components/ui/Button', async (importOriginal) => {
  const { Button } = await importOriginal<typeof import('@/components/ui/Button')>()
  const { createElement } = await import('react')
  return { Button: (props: ComponentProps<typeof Button>) => { h.clicks.push(props.onClick); return createElement(Button, props) } }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({}), useSearchParams: () => new URLSearchParams(h.query) }))

import LoginForm, { attemptSignIn, startSingleSignOn, submitSignIn, LoginError, SubmitButton } from './LoginForm'
import { loginErrorMessage, signInThrownMessage, UNREACHABLE } from '@/lib/login-helpers'

const render = (authentikEnabled = false) => renderToStaticMarkup(createElement(LoginForm, { authentikEnabled }))

beforeEach(() => {
  h.query = ''
  h.clicks.length = 0
  h.signIn.mockReset()
  h.getProviders.mockReset().mockResolvedValue({ credentials: {} })
})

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

  it('server not reachable: no provider list (so no sign-in call), no result, or a failed request', async () => {
    h.getProviders.mockResolvedValueOnce(null)
    expect(await attemptSignIn('owner', 'pw')).toBe(UNREACHABLE)
    expect(h.signIn).not.toHaveBeenCalled()
    h.signIn.mockResolvedValueOnce(undefined)
    expect(await attemptSignIn('owner', 'pw')).toBe(UNREACHABLE)
    h.signIn.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await attemptSignIn('owner', 'pw')).toBe(UNREACHABLE)
  })

  it('an answer that is not JSON does not blame the connection', () => {
    expect(signInThrownMessage(new SyntaxError('Unexpected token'))).toBe('Sign-in failed. Try again.')
  })
})

describe('states on the page', () => {
  it.each([
    loginErrorMessage('CredentialsSignin'), loginErrorMessage('MFA_REQUIRED'),
    'Too many tries. Wait up to 15 minutes, then try again.', UNREACHABLE,
  ])('announced: %s', (message) => {
    const html = renderToStaticMarkup(createElement(LoginError, { message }))
    expect(html).toMatch(/id="login-error" role="alert"/)
    expect(html).toContain(message)
  })

  it('signing in: the button says so and stays focusable', () => {
    const html = renderToStaticMarkup(createElement(SubmitButton, { loading: true, secondary: false }))
    expect(html).toContain('aria-disabled="true"')
    expect(html).toContain('Signing in…')
    expect(html).not.toMatch(/ disabled=/)
  })
})

describe('submitSignIn', () => {
  const form = { username: 'owner', password: 'pw', callbackUrl: '/tasks', loading: false }
  const ui = () => ({ setError: vi.fn(), setLoading: vi.fn(), push: vi.fn() })

  it('failure: shows the message and stays', async () => {
    h.signIn.mockResolvedValue({ error: 'CredentialsSignin' })
    const u = ui()
    await submitSignIn(form, u)
    expect(u.setError).toHaveBeenLastCalledWith('Username or password is not right.')
    expect(u.setLoading.mock.calls).toEqual([[true], [false]])
    expect(u.push).not.toHaveBeenCalled()
  })

  it('success: goes to the callback path', async () => {
    h.signIn.mockResolvedValue({ error: null })
    const u = ui()
    await submitSignIn(form, u)
    expect(u.push).toHaveBeenCalledWith('/tasks')
  })

  it('a second submit while signing in does nothing', async () => {
    const u = ui()
    await submitSignIn({ ...form, loading: true }, u)
    expect(h.signIn).not.toHaveBeenCalled()
    expect(u.setLoading).not.toHaveBeenCalled()
  })
})

describe('single sign-on', () => {
  it('the button starts it', async () => {
    h.query = 'callbackUrl=/tasks'
    render(true)
    const onClick = h.clicks[0] as () => void
    onClick()
    await vi.waitFor(() => expect(h.signIn).toHaveBeenCalledWith('authentik', { callbackUrl: '/login?oidc=done&next=%2Ftasks' }))
  })

  it('server not reachable: shows the message and stays', async () => {
    h.getProviders.mockResolvedValue(null)
    const setError = vi.fn()
    await startSingleSignOn('/', setError)
    expect(setError.mock.calls).toEqual([[''], [UNREACHABLE]])
    expect(h.signIn).not.toHaveBeenCalled()
  })
})
