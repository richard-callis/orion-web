'use client'
import { usePathname } from 'next/navigation'
import { cn } from '@/components/ui/cn'
import { useFactoryNav } from '@/hooks/useFeatures'
import { usePendingTools } from '@/hooks/usePendingTools'
import { useUnackAlertCount } from '@/hooks/useSecurityAlerts'

/** What both menus need: where we are, who is looking, and the counts by entry. */
export function useMenu() {
  const pathname = usePathname()
  const { isAdmin, loading, waiting } = useFactoryNav()
  const { count: pendingTools } = usePendingTools()
  const alerts = useUnackAlertCount()
  const counts: Record<string, number> = { '/factory': waiting, '/admin': pendingTools, '/security': alerts }
  return { pathname, isAdmin, loading, counts }
}

/** Filled amber: you must decide. Red outline: alerts to look at. */
export function CountBadge({ href, count, small, className }: { href: string; count?: number; small?: boolean; className?: string }) {
  if (!count) return null
  const alert = href === '/security'
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center justify-center rounded-full',
        small ? 'h-4 min-w-4 px-1 text-[10px]' : 'h-5 min-w-5 px-1.5 text-[11px]',
        alert ? 'border border-status-error bg-bg-sidebar font-semibold text-[#fca5a5]' : 'bg-status-warning font-bold text-on-needs',
        className,
      )}
    >
      {count > 99 ? <><span aria-hidden="true">99+</span><span className="sr-only">{count}</span></> : count}
      <span className="sr-only">{alert ? ` ${count === 1 ? 'alert' : 'alerts'} not looked at` : ' waiting for you'}</span>
    </span>
  )
}
