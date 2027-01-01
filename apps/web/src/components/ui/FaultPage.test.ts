/** Not found and something went wrong, through the routes that use them. Server-rendered. */
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/navigation', () => ({ usePathname: () => '/tasks/241' }))

import NotFound from '@/app/not-found'
import AppError from '@/app/(app)/error'
import AdminError from '@/app/(app)/admin/error'

describe('FaultPage', () => {
  it('not found: a way home, nothing to retry or report', () => {
    const html = renderToStaticMarkup(createElement(NotFound))
    expect(html).toContain('There is no page here')
    expect(html).toContain('href="/"')
    expect(html).not.toMatch(/Try again|bug report|role="alert"/)
  })

  it.each([AppError, AdminError])('broken page: announced, shows the id, never the message or stack', (Boundary) => {
    const error = Object.assign(new Error('secret-message'), { digest: 'e-7f3a91', stack: 'secret-stack' })
    const html = renderToStaticMarkup(createElement(Boundary, { error, reset: () => {} }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('Try again')
    expect(html).toMatch(/page: \/tasks\/241 time: [\d:]+ reference: e-7f3a91/)
    expect(html).not.toContain('secret')
  })

  it('leaves the reference out when there is no id', () => {
    const html = renderToStaticMarkup(createElement(AppError, { error: new Error('x'), reset: () => {} }))
    expect(html).not.toContain('reference:')
  })
})
