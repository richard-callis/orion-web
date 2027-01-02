import { AUTH_CREDENTIAL_LIMIT } from './auth-rate-limit'

export const UNREACHABLE = 'Orion cannot be reached. Check your connection, then try again.'

/**
 * Same-origin path check for post-login redirects. Rejects protocol-relative ('//x'),
 * backslash ('/\x', which browsers treat as '//') and control-character ('/\t/x') forms.
 */
export function safeCallbackPath(url: string | null | undefined, fallback = '/'): string {
  if (typeof url !== 'string') return fallback
  return /^\/(?![/\\])/.test(url) && !/[\\\x00-\x1f\x7f]/.test(url) ? url : fallback
}

/** User-facing message for a NextAuth error code (`?error=` or a signIn result). Never echoes the raw value. */
export function loginErrorMessage(code: string | null | undefined): string {
  switch (code) {
    case null:
    case undefined:
    case '':
      return ''
    case 'CredentialsSignin':
      return 'Username or password is not right.'
    case 'MFA_REQUIRED':
      return 'This account asks for a second step, which this page cannot take yet.'
    case 'AccessDenied':
      return 'Your account at the sign-in service is not allowed to sign in to Orion (disabled or linked to another account). Contact an admin.'
    case 'AuthentikDisabled':
      return 'Sign-in with your sign-in service is disabled; use your password.'
    case 'OAuthSignin':
    case 'OAuthCallback':
    case 'Callback':
      return 'Sign-in with your sign-in service failed. Try again or use your password.'
    default:
      return 'Sign-in failed. Try again.'
  }
}

/**
 * Message for a signIn() that threw. The rate limiter's answer has no `url`, so next-auth
 * fails on `new URL(undefined)`: recognise that error as this browser words it.
 */
export function signInThrownMessage(err: unknown): string {
  try {
    new URL(String(undefined))
  } catch (noUrl) {
    if (err instanceof Error && err.message === (noUrl as Error).message) {
      return `Too many tries. Wait up to ${AUTH_CREDENTIAL_LIMIT.windowMs / 60_000} minutes, then try again.`
    }
  }
  // An answer that is not JSON: something replied, so the connection is fine.
  if (err instanceof SyntaxError) return loginErrorMessage('SignInFailed')
  return UNREACHABLE
}
