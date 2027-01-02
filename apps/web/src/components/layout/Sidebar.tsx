'use client'
import Link from 'next/link'
import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { isActive, menuGroups, SETTINGS, type MenuEntry } from './menu'
import { CountBadge, useMenu } from './menu-state'

export function Sidebar({ defaultCollapsed = false }: { defaultCollapsed?: boolean }) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const { pathname, isAdmin, counts } = useMenu()

  const link = ({ href, icon: Icon, label }: MenuEntry) => {
    const active = isActive(pathname, href)
    return (
      <Link
        key={href}
        href={href}
        title={collapsed ? label : undefined}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'relative flex min-h-11 items-center border-r-2 py-2.5 text-sm transition-colors',
          collapsed ? 'justify-center' : 'gap-3 px-4',
          active ? 'border-accent bg-accent/15 text-run-text' : 'border-transparent text-text-secondary hover:bg-bg-raised hover:text-text-primary',
        )}
      >
        <Icon size={18} strokeWidth={1.8} className="shrink-0" />
        <span className={collapsed ? 'sr-only' : 'flex-1 truncate'}>{label}</span>
        <CountBadge href={href} count={counts[href]} small={collapsed} className={collapsed ? 'absolute right-1 top-0.5' : undefined} />
      </Link>
    )
  }

  return (
    <aside className={`hidden md:flex flex-col bg-bg-sidebar border-r border-border-subtle transition-all duration-200 shrink-0 ${collapsed ? 'w-16' : 'w-56'}`}>
      <nav aria-label="Main menu" className="flex flex-1 min-h-0 flex-col">
        <div className="flex-1 overflow-y-auto py-2">
          {menuGroups(isAdmin).map(group => (
            <div key={group.label ?? ''} role={group.label ? 'group' : undefined} aria-label={group.label}>
              {group.label && (collapsed
                ? <div className="mx-3 my-2 border-t border-border-subtle" />
                : <div aria-hidden="true" className="px-4 pt-4 pb-1.5 text-xs font-semibold tracking-[0.02em] text-text-muted">{group.label}</div>)}
              {group.entries.map(link)}
            </div>
          ))}
        </div>
        <div className="border-t border-border-subtle">{link(SETTINGS)}</div>
      </nav>

      {/* Collapse toggle at bottom */}
      <button
        onClick={() => setCollapsed(c => !c)}
        className={`flex items-center py-2.5 text-xs text-text-muted hover:text-text-secondary hover:bg-bg-raised transition-colors shrink-0 border-t border-border-subtle ${
          collapsed ? 'justify-center px-0' : 'gap-2 px-4'
        }`}
        title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        {collapsed ? <ChevronRight size={15} /> : (
          <>
            <ChevronLeft size={15} />
            <span className="text-xs">Collapse</span>
          </>
        )}
      </button>
    </aside>
  )
}
