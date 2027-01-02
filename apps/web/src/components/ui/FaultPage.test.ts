/** Not found and something went wrong, through the routes that use them. Server-rendered. */
import { describe, it, expect, vi } from 'vitest'
import { createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/navigation', () => ({ usePathname: () => '/tasks/241' }))

import NotFound from '@/app/not-found'
import AppError from '@/app/(app)/error'
import AdminError from '@/app/(app)/admin/error'
import { FaultPage } from './FaultPage'
import { Button } from './Button'

/** The first Button in an element tree that has not been rendered. */
function findButton(node: ReactNode): { onClick?: unknown } | undefined {
  if (Array.isArray(node)) return node.map(findButton).find(Boolean)
  if (!isValidElement<{ children?: ReactNode; onClick?: unknown }>(node)) return undefined
  return node.type === Button ? node.props : findButton(node.props.children)
}

describe('FaultPage', () => {
  it('not found: a way home, nothing to retry or report', () => {
    const html = renderToStaticMarkup(createElement(NotFound))
    expect(html).toContain('There is no page here')
    expect(html).toContain('href="/"')
    expect(html).not.toMatch(/Try again|bug report|role="alert"/)
  })

  it.each([AppError, AdminError])('broken page: announced, shows the id, never the message or stack', (Boundary) => {
    const error = Object.assign(new Error('secret-message'), { digest: 'e-7f3a91', stack: 'secret-stack' })
    const html = renderToStaticMarkup(createElement(Boundary, { error, retry: () => {} }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('Try again')
    expect(html).toMatch(/page: \/tasks\/241 time: [\d:]+ reference: e-7f3a91/)
    expect(html).not.toContain('secret')
  })

  it('Try again calls the retry it was given', () => {
    const onRetry = () => {}
    expect(findButton(FaultPage({ onRetry }))?.onClick).toBe(onRetry)
  })

  it('leaves the reference out when there is no id', () => {
    const html = renderToStaticMarkup(createElement(AppError, { error: new Error('x'), retry: () => {} }))
    expect(html).not.toContain('reference:')
  })
})
