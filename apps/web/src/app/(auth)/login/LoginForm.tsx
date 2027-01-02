'use client'

import { useState, useEffect, FormEvent } from 'react'
import { getProviders, signIn } from 'next-auth/react'
import { useRouter, useSearchParams } from 'next/navigation'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { cn } from '@/components/ui/cn'
import { focusRing, primaryAction, secondaryAction } from '@/components/ui/screen'
import { safeCallbackPath, loginErrorMessage, signInThrownMessage, UNREACHABLE } from '@/lib/login-helpers'

const field = cn('min-h-11 rounded-md border-gray-500 bg-bg-page text-base md:text-sm', focusRing)
const label = 'text-[13px] font-medium text-text-secondary'

/** Password sign-in. Returns the message to show, or '' when the browser may go on. */
export async function attemptSignIn(username: string, password: string): Promise<string> {
  // signIn() leaves this page when it cannot fetch the provider list, so check that first.
  if (!(await getProviders())) return UNREACHABLE
  try {
    const result = await signIn('credentials', { username, password, redirect: false })
    if (!result) return UNREACHABLE
    return loginErrorMessage(result.error)
  } catch (err) {
    return signInThrownMessage(err)
  }
}

export async function startSingleSignOn(callbackUrl: string, setError: (message: string) => void) {
  setError('')
  if (!(await getProviders())) {
    setError(UNREACHABLE)
    return
  }
  void signIn('authentik', { callbackUrl: `/login?oidc=done&next=${encodeURIComponent(callbackUrl)}` })
}

export async function submitSignIn(
  { username, password, callbackUrl, loading }: { username: string; password: string; callbackUrl: string; loading: boolean },
  { setError, setLoading, push }: { setError: (message: string) => void; setLoading: (loading: boolean) => void; push: (url: string) => void },
) {
  if (loading) return
  setError('')
  setLoading(true)

  const message = await attemptSignIn(username, password)

  setLoading(false)

  if (message) {
    setError(message)
  } else {
    push(callbackUrl)
  }
}

export function LoginError({ message }: { message: string }) {
  return (
    <p id="login-error" role="alert" className="flex items-center gap-1.5 text-[13px] text-red-300">
      <AlertTriangle size={14} strokeWidth={1.8} aria-hidden="true" className="shrink-0" />
      {message}
    </p>
  )
}

export function SubmitButton({ loading, secondary }: { loading: boolean; secondary: boolean }) {
  return (
    // aria-disabled, not disabled: keyboard focus stays on the button while signing in.
    <Button
      type="submit"
      size="md"
      aria-disabled={loading}
      className={cn(secondary ? secondaryAction : primaryAction, 'w-full aria-disabled:cursor-not-allowed aria-disabled:opacity-60')}
    >
      {loading && <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
      {loading ? 'Signing in…' : 'Sign in'}
    </Button>
  )
}

export default function LoginForm({ authentikEnabled = false }: { authentikEnabled?: boolean }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  // After an OIDC round-trip `next` carries the real target (see startSingleSignOn).
  const oidcDone = searchParams.get('oidc') === 'done'
  const callbackUrl = safeCallbackPath(oidcDone ? searchParams.get('next') : searchParams.get('callbackUrl'))

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState(() => loginErrorMessage(searchParams.get('error')))
  const [loading, setLoading] = useState(false)

  // The session cookie is SameSite=Strict, so it is not sent on the server-redirect chain that
  // starts at Authentik. Hop client-side (same-site navigation) so the cookie is attached.
  useEffect(() => {
    if (oidcDone) window.location.replace(callbackUrl)
  }, [oidcDone, callbackUrl])

  async function handleSubmit(e: FormEvent) {
    e.preventDefault()
    await submitSignIn({ username, password, callbackUrl, loading }, { setError, setLoading, push: url => router.push(url) })
  }

  const wrongPassword = error === loginErrorMessage('CredentialsSignin')
  const described = {
    'aria-invalid': wrongPassword || undefined,
    'aria-describedby': error ? 'login-error' : undefined,
  }

  return (
    <div className="m-auto flex w-[400px] max-w-full flex-col gap-5 leading-normal">
      <div className="flex items-center justify-center gap-3">
        <span aria-hidden="true" className="inline-flex h-9 w-9 items-center justify-center rounded-md bg-accent text-[15px] font-bold text-on-accent">O</span>
        <span className="text-xl font-semibold text-text-primary">ORION</span>
      </div>

      <div className="rounded-lg border border-border-subtle bg-bg-card p-6">
        <h1 className="mb-1 text-xl font-semibold text-text-primary">Sign in</h1>
        <p className="mb-3.5 text-[13px] text-text-secondary">Your homelab and your software factory.</p>

        <div className="grid gap-3">
          {authentikEnabled && (
            <>
              <Button size="md" onClick={() => void startSingleSignOn(callbackUrl, setError)} className={cn(primaryAction, 'w-full')}>
                Sign in with your sign-in service
              </Button>
              <div className="flex items-center gap-3 text-xs text-text-muted before:h-px before:flex-1 before:bg-border-subtle after:h-px after:flex-1 after:bg-border-subtle">
                or with a password
              </div>
            </>
          )}

          <form onSubmit={handleSubmit} className="grid gap-3">
            <div className="grid gap-1.5">
              <label htmlFor="login-username" className={label}>Username</label>
              <Input
                id="login-username"
                type="text"
                autoComplete="username"
                value={username}
                onChange={e => setUsername(e.target.value)}
                required
                autoFocus
                className={field}
                {...described}
              />
            </div>

            <div className="grid gap-1.5">
              <label htmlFor="login-password" className={label}>Password</label>
              <Input
                id="login-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                className={field}
                {...described}
              />
              {error && <LoginError message={error} />}
            </div>

            <SubmitButton loading={loading} secondary={authentikEnabled} />
          </form>
        </div>
      </div>
    </div>
  )
}
