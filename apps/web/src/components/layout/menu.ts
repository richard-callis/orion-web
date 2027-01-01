/** The one list behind the desktop menu, the phone tabs and the phone's More sheet. */
import {
  BellRing, BookOpen, Bot, ClipboardList, Coins, Factory, FlaskConical, MessageSquare, Server, Settings2, Shield, Sparkles, Zap,
  type LucideIcon,
} from 'lucide-react'

export interface MenuEntry { href: string; label: string; icon: LucideIcon; adminOnly?: boolean }

const CHAT: MenuEntry = { href: '/messages', label: 'Chat', icon: MessageSquare }
const TASKS: MenuEntry = { href: '/tasks', label: 'Tasks', icon: ClipboardList }
const FACTORY: MenuEntry = { href: '/factory', label: 'Factory', icon: Factory, adminOnly: true }
const INFRASTRUCTURE: MenuEntry = { href: '/infrastructure', label: 'Infrastructure', icon: Server }
export const SETTINGS: MenuEntry = { href: '/admin', label: 'Settings', icon: Settings2 }

const GROUPS: { label?: string; entries: MenuEntry[] }[] = [
  // Home is not built yet: the PR that builds it adds its entry here, before Chat.
  { entries: [CHAT] },
  { label: 'Work', entries: [TASKS, FACTORY, { href: '/agents', label: 'Agents', icon: Bot }, { href: '/cost', label: 'Costs', icon: Coins }] },
  { label: 'Homelab', entries: [INFRASTRUCTURE, { href: '/security', label: 'Security', icon: Shield }, { href: '/notes', label: 'Wiki', icon: BookOpen }] },
]

/** No longer in the menu; linked from the Settings navigation for now. */
export const MOVED_TO_SETTINGS: MenuEntry[] = [
  { href: '/jobs', label: 'Jobs', icon: Zap },
  { href: '/notification-channels', label: 'Notifications', icon: BellRing },
  { href: '/nova', label: 'Nova', icon: Sparkles },
  { href: '/evals', label: 'Evals', icon: FlaskConical },
]

export const menuGroups = (isAdmin: boolean) =>
  GROUPS.map(g => ({ ...g, entries: g.entries.filter(e => isAdmin || !e.adminOnly) }))

export const phoneTabs = (isAdmin: boolean) => [CHAT, TASKS, isAdmin ? FACTORY : INFRASTRUCTURE]

const under = (pathname: string, href: string) => pathname === href || pathname.startsWith(`${href}/`)

/** Settings also owns the pages that moved under it. */
export const isActive = (pathname: string, href: string) =>
  under(pathname, href) || (href === SETTINGS.href && MOVED_TO_SETTINGS.some(e => under(pathname, e.href)))
