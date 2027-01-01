'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useState } from 'react'
import {
  Server, MessageSquare, Bot,
  ClipboardList,
  ChevronLeft, ChevronRight, BookOpen, Settings2, Sparkles, Shield, FlaskConical, Coins, BellRing, Zap, Factory,
} from 'lucide-react'
import { usePendingTools } from '@/hooks/usePendingTools'
import { useUnackAlertCount } from '@/hooks/useSecurityAlerts'
import { useFactoryNav } from '@/hooks/useFeatures'

const nav = [
  { href: '/infrastructure', icon: Server,  label: 'Infrastructure' },
  { href: '/messages',       icon: MessageSquare, label: 'Messages' },
  { href: '/tasks',          icon: ClipboardList, label: 'Tasks' },
  { href: '/agents',         icon: Bot,    label: 'Agents' },
  { href: '/security',       icon: Shield, label: 'Security' },
  { href: '/notes',          icon: BookOpen, label: 'Wiki' },
  { href: '/nova',           icon: Sparkles, label: 'Nova' },
  { href: '/evals',          icon: FlaskConical, label: 'Evals' },
  { href: '/cost',                  icon: Coins,    label: 'Usage' },
  { href: '/jobs',                   icon: Zap,      label: 'Jobs' },
  { href: '/notification-channels', icon: BellRing, label: 'Notifications' },
]

export function Sidebar() {
  const pathname = usePathname()
  const [collapsed, setCollapsed] = useState(false)
  const { count: pendingCount } = usePendingTools()
  const unackCount = useUnackAlertCount()
  const factory = useFactoryNav()
  const items = factory.isAdmin
    ? nav.flatMap(item => item.href === '/agents' ? [item, { href: '/factory', icon: Factory, label: 'Factory' }] : [item])
    : nav

  const NavLink = ({ href, icon: Icon, label, badge, amber }: { href: string; icon: React.ElementType; label: string; badge?: number; amber?: boolean }) => {
    const active = href === '/' ? pathname === '/' : pathname.startsWith(href)
    return (
      <Link
        href={href}
        title={collapsed ? label : undefined}
        className={`flex items-center py-2.5 text-sm transition-colors ${
          collapsed ? 'justify-center px-0' : 'gap-3 px-4'
        } ${
          active
            ? 'bg-accent/15 text-accent border-r-2 border-accent'
            : 'text-text-secondary hover:bg-bg-raised hover:text-text-primary'
        }`}
      >
        <Icon size={18} className="shrink-0" />
        {!collapsed && <span className="truncate flex-1">{label}</span>}
        {badge ? (
          <span className={`shrink-0 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center ${amber ? 'bg-status-warning text-on-needs' : 'bg-orange-500 text-white'} ${collapsed ? 'absolute ml-3 -mt-3' : ''}`}>
            {badge}
          </span>
        ) : null}
      </Link>
    )
  }

  return (
    <aside className={`hidden md:flex flex-col bg-bg-sidebar border-r border-border-subtle transition-all duration-200 shrink-0 ${collapsed ? 'w-16' : 'w-56'}`}>
      {/* Nav */}
      <nav className="flex-1 py-2 overflow-y-auto">
        {items.map(item => <NavLink key={item.href} {...item} amber={item.href === '/factory'} badge={({ '/security': unackCount, '/factory': factory.waiting } as Record<string, number>)[item.href] || undefined} />)}
      </nav>

      {/* Divider + Admin link */}
      <div className="border-t border-border-subtle">
        <NavLink href="/admin" icon={Settings2} label="Administration" badge={pendingCount || undefined} />
      </div>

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
