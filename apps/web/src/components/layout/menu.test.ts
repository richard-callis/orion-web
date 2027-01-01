/** The shared menu list, the active entry, the More sheet and the counts. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ path: '/tasks', role: 'admin', status: 'authenticated', waiting: 2, tools: 4, alerts: 3 }))
vi.mock('next/navigation', () => ({ usePathname: () => h.path }))
vi.mock('next-auth/react', () => ({ useSession: () => ({ status: h.status, data: h.status === 'loading' ? null : { user: { role: h.role } } }) }))
vi.mock('swr', () => ({ default: () => ({ data: { specs: Array(h.waiting).fill({ waitingForOwner: { kind: 'blocked' } }) } }) }))
vi.mock('@/hooks/usePendingTools', () => ({ usePendingTools: () => ({ count: h.tools, pendingToolCount: 0, pendingApprovalCount: 0 }) }))
vi.mock('@/hooks/useSecurityAlerts', () => ({ useUnackAlertCount: () => h.alerts }))

import AdminLayout from '@/app/(app)/admin/layout'
import { BottomNav, MenuSheet } from './BottomNav'
import { menuGroups, MOVED_TO_SETTINGS, phoneTabs, SETTINGS } from './menu'
import { Sidebar } from './Sidebar'

const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map(m => m[1])
const current = (html: string) => [...html.matchAll(/<a [^>]*aria-current="page"[^>]*>/g)].flatMap(m => hrefs(m[0]))
const link = (html: string, href: string) => html.match(new RegExp(`<a [^>]*href="${href}".*?</a>`))![0]
const desktop = () => renderToStaticMarkup(createElement(Sidebar))
const phone = () => renderToStaticMarkup(createElement(BottomNav))
const sheet = () => renderToStaticMarkup(createElement(MenuSheet, {
  pathname: h.path, isAdmin: h.role === 'admin', counts: { '/security': h.alerts, '/admin': h.tools }, onClose: () => {},
}))
const ADMIN = ['/messages', '/tasks', '/factory', '/agents', '/cost', '/infrastructure', '/security', '/notes', '/admin']

beforeEach(() => { Object.assign(h, { path: '/tasks', role: 'admin', status: 'authenticated', waiting: 2, tools: 4, alerts: 3 }) })

describe('menu list', () => {
  it('groups the entries, with Factory for admins only and no Home yet', () => {
    expect(menuGroups(true).map(g => [g.label, ...g.entries.map(e => e.label)])).toEqual([
      [undefined, 'Chat'],
      ['Work', 'Tasks', 'Factory', 'Agents', 'Costs'],
      ['Homelab', 'Infrastructure', 'Security', 'Wiki'],
    ])
    expect(hrefs(desktop())).toEqual(ADMIN)
    h.role = 'user'
    expect(hrefs(desktop())).toEqual(ADMIN.filter(x => x !== '/factory'))
  })

  it('gives phones Chat, Tasks and Factory, or Infrastructure for non-admins', () => {
    expect(phoneTabs(true).map(e => e.label)).toEqual(['Chat', 'Tasks', 'Factory'])
    expect(phoneTabs(false).map(e => e.label)).toEqual(['Chat', 'Tasks', 'Infrastructure'])
    expect(phone()).toContain('>More</span>')
    expect(phone()).not.toContain('role="dialog"')
    h.role = 'user'
    expect(hrefs(phone())).toEqual(['/messages', '/tasks', '/infrastructure'])
  })

  it('guesses neither the third tab nor More while the session loads', () => {
    Object.assign(h, { status: 'loading', path: '/factory' })
    expect(hrefs(phone())).toEqual(['/messages', '/tasks'])
    expect(phone()).toMatch(/<span aria-hidden="true" class="[^"]*flex-1[^"]*"><\/span><button/)
    expect(phone()).not.toContain('aria-current')
  })

  it('keeps labels and counts in the collapsed sidebar', () => {
    const html = renderToStaticMarkup(createElement(Sidebar, { defaultCollapsed: true }))
    expect(hrefs(html)).toEqual(ADMIN)
    expect(link(html, '/factory')).toMatch(/<span class="sr-only">Factory<\/span>.*>2<span class="sr-only"> waiting for you</)
    expect(link(html, '/security')).toMatch(/<span class="sr-only">Security<\/span>.*>3<span class="sr-only"> alerts not looked at</)
  })

  it('keeps every entry that left the menu linked from Settings', () => {
    expect(MOVED_TO_SETTINGS.map(e => e.href)).toEqual(['/jobs', '/notification-channels', '/nova', '/evals'])
    const admin = hrefs(renderToStaticMarkup(createElement(AdminLayout, null, null)))
    expect(admin).toEqual(expect.arrayContaining(MOVED_TO_SETTINGS.map(e => e.href)))
  })
})

describe('active entry', () => {
  it('marks the entry owning the page, including its sub-pages', () => {
    h.path = '/infrastructure/hosts/abc'
    expect(current(desktop())).toEqual(['/infrastructure'])
    h.path = '/admin/users'
    expect(current(desktop())).toEqual([SETTINGS.href])
  })

  it('gives Settings the pages that moved under it', () => {
    for (const { href } of MOVED_TO_SETTINGS) {
      h.path = href
      expect(current(desktop())).toEqual([SETTINGS.href])
    }
  })

  it('lights the tab, or More when the page is not a tab', () => {
    expect(current(phone())).toEqual(['/tasks'])
    expect(phone()).not.toContain('aria-current="true"')
    h.path = '/agents'
    expect(current(phone())).toEqual([])
    expect(phone()).toContain('aria-current="true"')
  })
})

describe('More sheet', () => {
  it('is a modal dialog holding the whole menu, grouped as on desktop', () => {
    const html = sheet()
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-label="Menu"/)
    expect(hrefs(html)).toEqual(ADMIN)
    expect(html).toMatch(/aria-label="Work".*href="\/tasks".*aria-label="Homelab".*href="\/infrastructure"/)
    expect(current(html)).toEqual(['/tasks'])
    expect(html).toMatch(/<button type="button" class="sr-only focus:not-sr-only[^"]*">Close menu<\/button>/)
    h.role = 'user'
    expect(hrefs(sheet())).not.toContain('/factory')
  })
})

describe('counts', () => {
  it('fills decisions amber and rings alerts red, each with words for screen readers', () => {
    const html = desktop()
    for (const [href, n] of [['/factory', 2], ['/admin', 4]] as const) {
      expect(link(html, href)).toMatch(new RegExp(`bg-status-warning[^>]*>${n}<span class="sr-only"> waiting for you<`))
    }
    expect(link(html, '/security')).toMatch(/border-status-error[^>]*>3<span class="sr-only"> alerts not looked at</)
    expect(link(html, '/security')).not.toContain('bg-status')
    expect(link(phone(), '/factory')).toContain('waiting for you')
    expect(link(sheet(), '/security')).toContain('alerts not looked at')
  })

  it('caps what is shown at 99+, and still reads out the number', () => {
    h.alerts = 1234
    expect(link(desktop(), '/security')).toContain('<span aria-hidden="true">99+</span><span class="sr-only">1234</span>')
    h.alerts = 99
    expect(link(desktop(), '/security')).not.toContain('99+')
  })

  it('shows nothing for zero, and says "alert" for one', () => {
    Object.assign(h, { waiting: 0, tools: 0, alerts: 0 })
    expect(desktop()).not.toContain('sr-only')
    h.alerts = 1
    expect(desktop()).toContain(' alert not looked at')
  })
})
