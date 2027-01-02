'use client'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { LayoutDashboard, Settings, Cpu, Users, ShieldCheck, ScrollText, Layers, ShieldAlert, UsersRound, MessageSquare, KeyRound, Shield, Activity, Search, BellRing } from 'lucide-react'
import { usePendingTools } from '@/hooks/usePendingTools'
import { MOVED_TO_SETTINGS } from '@/components/layout/menu'

const adminNav = [
  { href: '/admin',               icon: LayoutDashboard, label: 'Overview'      },
  { href: '/admin/settings',      icon: Settings,        label: 'Settings'      },
  { href: '/admin/discord-settings', icon: BellRing,     label: 'Discord & alerting' },
  { href: '/admin/models',        icon: Cpu,             label: 'Models'        },
  { href: '/admin/users',         icon: Users,           label: 'Users'         },
  { href: '/admin/environments',  icon: Layers,          label: 'Environments'  },
  { href: '/admin/agent-groups',  icon: UsersRound,      label: 'Agent Groups'  },
  { href: '/admin/approvals',     icon: ShieldAlert,     label: 'Approvals'     },
  { href: '/admin/sso',           icon: ShieldCheck,     label: 'SSO'           },
  { href: '/admin/prompts',        icon: MessageSquare,   label: 'Prompts'       },
  { href: '/admin/claude',         icon: KeyRound,        label: 'Claude OAuth'  },
  { href: '/admin/tool-permissions', icon: Shield,        label: 'Tool ACLs'     },
  { href: '/admin/health',        icon: Activity,        label: 'Health'        },
  { href: '/admin/knowledge-search', icon: Search,       label: 'Knowledge Search' },
  { href: '/admin/audit',         icon: ScrollText,      label: 'Audit Log'     },
  ...MOVED_TO_SETTINGS,
]

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const { pendingToolCount, pendingApprovalCount } = usePendingTools()

  return (
    <div className="absolute inset-0 flex overflow-hidden">
      {/* Left sub-nav */}
      <aside className="w-48 shrink-0 bg-bg-sidebar border-r border-border-subtle flex flex-col">
        <div className="px-4 py-3 border-b border-border-subtle flex items-center gap-2 shrink-0">
          <Settings size={15} className="text-accent shrink-0" />
          <span className="text-sm font-semibold text-text-primary">Administration</span>
        </div>
        <nav className="flex-1 py-2 overflow-y-auto">
          {adminNav.map(({ href, icon: Icon, label }) => {
            const active = href === '/admin' ? pathname === '/admin' : pathname.startsWith(href)
            const badge = href === '/admin/environments' ? pendingToolCount : href === '/admin/approvals' ? pendingApprovalCount : 0
            return (
              <Link
                key={href}
                href={href}
                className={`flex items-center gap-2.5 px-4 py-2 text-sm transition-colors ${
                  active
                    ? 'bg-accent/15 text-accent border-r-2 border-accent'
                    : 'text-text-secondary hover:bg-bg-raised hover:text-text-primary'
                }`}
              >
                <Icon size={15} className="shrink-0" />
                <span className="truncate flex-1">{label}</span>
                {badge > 0 && (
                  <span className="min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center bg-orange-500 text-white">
                    {badge}
                  </span>
                )}
              </Link>
            )
          })}
        </nav>
      </aside>

      {/* Page content */}
      <div className="flex-1 overflow-auto relative">
        {children}
      </div>
    </div>
  )
}
