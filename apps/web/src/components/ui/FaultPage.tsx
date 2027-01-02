'use client'

import { useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { AlertTriangle, ChevronDown, RefreshCw, Search } from 'lucide-react'
import { Button } from './Button'
import { cn } from './cn'
import { focusRing, primaryAction, secondaryAction } from './screen'

function BugReport({ reference }: { reference?: string }) {
  const page = usePathname()
  const [time] = useState(() => new Date().toLocaleTimeString('en-GB'))
  return (
    <details className="group mt-0.5">
      <summary className={cn('inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-sm text-[13px] text-run-text [&::-webkit-details-marker]:hidden', focusRing)}>
        <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" className="group-open:rotate-180" />
        Details for a bug report
      </summary>
      <pre className="mt-1 whitespace-pre-wrap wrap-anywhere rounded-md border border-border-subtle bg-bg-page px-3 py-2.5 font-mono text-xs text-text-secondary">
        {`page: ${page} time: ${time}${reference ? ` reference: ${reference}` : ''}`}
      </pre>
    </details>
  )
}

/**
 * "Not found", or with `onRetry`, "this page stopped working". It takes only the
 * error's reference id, so an error message or stack can never be shown.
 */
export function FaultPage({ onRetry, reference }: { onRetry?: () => void; reference?: string }) {
  const Icon = onRetry ? AlertTriangle : Search
  return (
    <div className="min-h-0 w-full flex-1 overflow-auto px-4 pt-4 pb-7 leading-normal md:px-8 md:pt-7 md:pb-14">
      <div className="mx-auto max-w-[1104px]">
        <div className="flex flex-col items-center gap-2 rounded-lg border border-border-subtle bg-bg-card px-3 py-7 text-center">
          <Icon size={30} strokeWidth={1.8} aria-hidden="true" className={onRetry ? 'text-red-400' : 'text-text-muted'} />
          <div role={onRetry ? 'alert' : undefined} className="flex flex-col items-center gap-2">
            <h1 className="text-lg font-semibold text-text-primary">
              {onRetry ? 'This page stopped working' : 'There is no page here'}
            </h1>
            <p className="max-w-[52ch] text-sm text-text-secondary">
              {onRetry
                ? 'The fault is in Orion, not in what you did. Your tasks and the homelab are not affected. Trying again often works.'
                : 'The address may be old or mistyped. Pages that moved send you on by themselves; this one is not known.'}
            </p>
          </div>
          <div className="mt-2.5 flex flex-wrap justify-center gap-2.5">
            {onRetry && (
              <Button size="md" onClick={onRetry} className={cn(primaryAction, 'px-3.5')}>
                <RefreshCw size={16} strokeWidth={1.8} aria-hidden="true" />
                Try again
              </Button>
            )}
            <Link href="/" className={cn(onRetry ? secondaryAction : primaryAction, 'px-3.5')}>Go to Home</Link>
          </div>
        </div>
        {onRetry && <BugReport reference={reference} />}
      </div>
    </div>
  )
}
