'use client'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { ChevronRight, Menu } from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { Dialog } from '@/components/ui/Dialog'
import { isActive, menuGroups, phoneTabs, SETTINGS, type MenuEntry } from './menu'
import { CountBadge, useMenu } from './menu-state'

const TAB = 'flex min-h-14 flex-1 flex-col items-center justify-center gap-1 text-[11px] font-medium transition-colors'

export function BottomNav() {
  const { pathname, isAdmin, loading, counts } = useMenu()
  const [open, setOpen] = useState(false)
  // Any navigation, also Back, closes the sheet.
  useEffect(() => setOpen(false), [pathname])
  // So does the desktop width: hidden there, the dialog would still swallow Tab.
  useEffect(() => {
    const mq = matchMedia('(min-width: 48rem)')
    const close = () => { if (mq.matches) setOpen(false) }
    mq.addEventListener('change', close)
    return () => mq.removeEventListener('change', close)
  }, [])
  const tabs = phoneTabs(isAdmin)
  const inMore = !loading && !tabs.some(t => isActive(pathname, t.href))

  return (
    <nav aria-label="Main menu" className="flex md:hidden shrink-0 border-t border-border-subtle bg-bg-sidebar pb-safe-bottom">
      {tabs.map(({ href, icon: Icon, label }, i) => {
        // The third tab depends on the role: hold its place until the session is known.
        if (loading && i === 2) return <span key="loading" aria-hidden="true" className={TAB} />
        const active = isActive(pathname, href)
        return (
          <Link key={href} href={href} aria-current={active ? 'page' : undefined} className={cn(TAB, 'relative', active ? 'text-run-text' : 'text-text-secondary')}>
            <Icon size={22} strokeWidth={active ? 2 : 1.5} />
            <span>{label}</span>
            <CountBadge href={href} count={counts[href]} small className="absolute top-1.5 left-[calc(50%+6px)]" />
          </Link>
        )
      })}
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-current={inMore ? 'true' : undefined}
        // Safari doesn't focus a tapped button; the dialog returns focus to whatever had it.
        onClick={e => { e.currentTarget.focus(); setOpen(true) }}
        className={cn(TAB, inMore || open ? 'text-run-text' : 'text-text-secondary')}
      >
        <Menu size={22} strokeWidth={inMore || open ? 2 : 1.5} />
        <span>More</span>
      </button>
      {open && <MenuSheet pathname={pathname} isAdmin={isAdmin} counts={counts} onClose={() => setOpen(false)} />}
    </nav>
  )
}

/** The whole menu as a bottom sheet, grouped as on desktop. Dialog traps and returns focus and handles Escape and outside taps. */
export function MenuSheet({ pathname, isAdmin, counts, onClose }: Omit<ReturnType<typeof useMenu>, 'loading'> & { onClose: () => void }) {
  const row = ({ href, icon: Icon, label }: MenuEntry) => {
    const active = isActive(pathname, href)
    return (
      <Link
        key={href}
        href={href}
        onClick={onClose}
        aria-current={active ? 'page' : undefined}
        className={cn('flex min-h-11 items-center gap-3 px-4 text-sm', active ? 'bg-accent/15 text-run-text' : 'text-text-secondary')}
      >
        <Icon size={18} strokeWidth={1.8} className="shrink-0" />
        <span className="flex-1">{label}</span>
        <CountBadge href={href} count={counts[href]} />
        <ChevronRight aria-hidden="true" size={16} strokeWidth={1.8} className="shrink-0 text-text-muted" />
      </Link>
    )
  }

  return (
    <Dialog
      label="Menu"
      onClose={onClose}
      overlayClassName="items-end p-0 pt-8 pb-[calc(3.5rem+env(safe-area-inset-bottom))]"
      className="max-h-full w-full overflow-y-auto overscroll-contain rounded-t-xl border border-border-visible bg-bg-sidebar pt-2 pb-1"
    >
      <div aria-hidden="true" className="mx-auto mb-1.5 h-1 w-9 rounded-xs bg-border-visible" />
      {menuGroups(isAdmin).map(group => (
        <div key={group.label ?? ''} role={group.label ? 'group' : undefined} aria-label={group.label}>
          {group.label && <div aria-hidden="true" className="px-4 pt-3 pb-1 text-xs font-semibold text-text-muted">{group.label}</div>}
          {group.entries.map(row)}
        </div>
      ))}
      {row(SETTINGS)}
      {/* For touch screen readers, which can reach neither the backdrop nor Escape. */}
      <button type="button" onClick={onClose} className="sr-only focus:not-sr-only focus:block focus:w-full focus:px-4 focus:py-3 focus:text-sm focus:text-text-secondary">Close menu</button>
    </Dialog>
  )
}
