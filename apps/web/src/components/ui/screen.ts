/** Classes shared by the full-screen pages (sign-in, not found, something went wrong). */
export const focusRing =
  'focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent focus-visible:ring-0'

const action = `inline-flex items-center justify-center gap-2 min-h-11 rounded-md border text-sm whitespace-nowrap hover:brightness-110 ${focusRing}`

export const primaryAction = `${action} border-accent bg-accent hover:bg-accent font-semibold text-on-accent`
export const secondaryAction = `${action} border-border-visible bg-bg-raised hover:bg-bg-raised hover:border-border-visible font-medium text-text-primary`
