/** Approvals page: what waits for a person is shown, and what a decision sends. Server-rendered (no DOM env in this repo). */
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ swr: {} as Record<string, unknown> }))
vi.mock('swr', () => ({ default: () => h.swr }))
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({}) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }))

import SecurityApprovalsPage from './page'
import { decisionBody, escalationMessage, failureText, needsConfirmation } from './decision'

const row = {
  id: 'a1', actionType: 'wazuh_active_response', target: 'host-1', tier: 'escalate', proposedBy: 'warden',
  incidentId: null, payload: { filler: 'x'.repeat(400), command: 'restart-agent' }, createdAt: '2027-01-01T00:00:00Z',
  environment: 'lab', runnable: true, incident: null,
}
const request = {
  id: 'c1', action: 'isolate_host', justification: 'brute force', requestedBy: 'Warden', incidentId: 'inc-1',
  createdAt: '2027-01-01T00:00:00Z', summary: 'SSH attack', environment: 'lab',
  hostKey: 'host-2', attackerKey: '10.0.0.9', severity: 85, incidentStatus: 'open', run: null, failure: null,
}

const render = (data: unknown, error?: Error) => {
  h.swr = { data, error, isLoading: false, isValidating: false, mutate: vi.fn() }
  return renderToStaticMarkup(createElement(SecurityApprovalsPage))
}
const approveButton = (html: string) => html.match(/<button[^>]*aria-label="Approve [^>]*>/)?.[0] ?? ''

describe('SecurityApprovalsPage', () => {
  it('shows an escalated action with its tier, environment and whole payload', () => {
    const html = render({ pending: [row], containment: [] })
    expect(html).toMatch(/text-red-400">escalate</)
    expect(html).toContain('Environment: </span>lab')
    expect(html).toContain('restart-agent')
    expect(approveButton(html)).toContain('Approve wazuh_active_response on host-1')
    expect(approveButton(html)).not.toContain('disabled=""')
  })

  it('disables Approve and says why when Orion cannot run the action', () => {
    const html = render({ pending: [{ ...row, runnable: false }], containment: [] })
    expect(approveButton(html)).toContain('disabled=""')
    expect(html).toContain('Orion cannot run this: handle it by hand, then deny with a note')
  })

  it('shows what a containment request would contain, with Approve and Reject', () => {
    const html = render({ pending: [], containment: [request] })
    for (const text of ['isolate_host', 'host-2', '10.0.0.9', '85', 'href="/security/incidents/inc-1"',
      'aria-label="I have done this myself: isolate_host for SSH attack"', 'aria-label="Reject isolate_host for SSH attack"',
      'Orion cannot run this: do it by hand']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('all clear')
  })

  it('says what approving a containment request runs, and why the last try failed', () => {
    const run = { actionType: 'crowdsec_decision_create', target: '10.0.0.9', tier: 'approve', duration: '24h' }
    const html = render({ pending: [], containment: [{ ...request, run, failure: 'gateway down', incidentStatus: 'closed' }] })
    for (const text of ['Approving runs Block IP (CrowdSec) on 10.0.0.9 for 24h.', 'Last attempt failed: gateway down',
      'stays closed', 'aria-label="Approve isolate_host for SSH attack"',
      // After a failure it can also be recorded as done by hand.
      'aria-label="I have done this myself: isolate_host for SSH attack"', 'maxLength="2000"']) expect(html).toContain(text)
  })

  it('shows the message of an error body, cut short', () => {
    expect(failureText(JSON.stringify({ error: 'token: expired' }, null, 2))).toBe('token: expired')
    expect(failureText('<html>'.repeat(100))).toHaveLength(300)
  })

  it('says when the list is cut', () => {
    expect(render({ pending: [row], containment: [], truncated: true })).toContain('Showing the oldest 100')
  })

  it('says all clear only when data was loaded, and reports a failed refresh', () => {
    expect(render({ pending: [], containment: [] })).toContain('all clear')
    const failed = render(undefined, new Error('boom'))
    expect(failed).toContain('Failed to load approvals')
    expect(failed).not.toContain('all clear')
    expect(render({ pending: [row], containment: [] }, new Error('boom'))).toContain('Failed to load approvals')
  })
})

describe('approval decision', () => {
  it('confirmation names the action, target and environment', () => {
    expect(escalationMessage(row, 'Active Response')).toBe('Run Active Response (wazuh_active_response) on host-1?\nEnvironment: lab')
  })

  it('sends confirm only when approving an escalated action', () => {
    expect(decisionBody(row, 'approve', 'n')).toEqual({ action: 'approve', note: 'n', confirm: { actionType: row.actionType, target: 'host-1' } })
    for (const [r, action] of [[row, 'deny'], [{ ...row, tier: 'approve' }, 'approve']] as const) {
      expect(needsConfirmation(r, action)).toBe(false)
      expect(decisionBody(r, action, '')).not.toHaveProperty('confirm')
    }
  })
})
