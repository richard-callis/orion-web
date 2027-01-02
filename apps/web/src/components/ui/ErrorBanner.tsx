import { AlertCircle, X } from 'lucide-react'
import { cn } from './cn'
import { focusRing } from './screen'

export function ErrorBanner({
  message,
  onDismiss,
  onRetry,
  retryLabel = 'Retry',
  retrying,
  className,
}: {
  message: React.ReactNode
  onDismiss?: () => void
  onRetry?: () => void
  retryLabel?: string
  retrying?: boolean
  className?: string
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2.5 text-xs text-red-300',
        className,
      )}
    >
      <AlertCircle size={14} className="shrink-0 mt-px text-red-400" aria-hidden="true" />
      <div className="flex-1 wrap-break-word">{message}</div>
      {onRetry && (
        <button type="button" onClick={retrying ? undefined : onRetry} aria-disabled={retrying} aria-busy={retrying} className={cn('-my-3.5 inline-flex min-h-11 items-center px-2 text-red-300 underline hover:text-red-200 shrink-0 aria-disabled:opacity-60', focusRing)}>
          {retryLabel}
        </button>
      )}
      {onDismiss && (
        <button type="button" onClick={onDismiss} aria-label="Dismiss error" className="text-red-300 hover:text-red-200 shrink-0">
          <X size={12} />
        </button>
      )}
    </div>
  )
}
