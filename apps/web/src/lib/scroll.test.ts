import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { scrollToBottom } from './scroll'

describe('scrollToBottom', () => {
  it('sets scrollTop to scrollHeight for instant scrolls', () => {
    const el = { scrollHeight: 900, scrollTop: 0, scrollTo: vi.fn() }
    scrollToBottom(el)
    expect(el.scrollTop).toBe(900)
    expect(el.scrollTo).not.toHaveBeenCalled()
  })

  it('uses scrollTo on the container for smooth scrolls', () => {
    const el = { scrollHeight: 900, scrollTop: 0, scrollTo: vi.fn() }
    scrollToBottom(el, 'smooth')
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 900, behavior: 'smooth' })
  })

  it('falls back to scrollTop when scrollTo is unavailable', () => {
    const el = { scrollHeight: 500, scrollTop: 0 }
    scrollToBottom(el, 'smooth')
    expect(el.scrollTop).toBe(500)
  })

  it('ignores a missing container', () => {
    expect(() => scrollToBottom(null)).not.toThrow()
  })
})

// scrollIntoView scrolls every scrollable ancestor (the app's <main>, the page), so the
// chat components must scroll their own list container instead.
describe('chat components do not use scrollIntoView', () => {
  const files = [
    'components/messages/RoomChat.tsx',
    'components/chat/ChatWindow.tsx',
    'components/tasks/detail/ChatTab.tsx',
    'components/tasks/team/AgentDialogs.tsx',
  ]
  it.each(files)('%s scrolls its own container', file => {
    const src = readFileSync(path.resolve(__dirname, '..', file), 'utf8')
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    expect(code).not.toMatch(/\.scrollIntoView\s*\(/)
    expect(code).toMatch(/scrollToBottom\(/)
  })
})

// In TaskDetailPanel the chat tab's list must be the bounded scroller, not the panel wrapper.
describe('task chat tab is the bounded scroller', () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, '..', file), 'utf8')
  it('ChatTab root can shrink so its list scrolls', () => {
    expect(read('components/tasks/detail/ChatTab.tsx')).toMatch(/className="flex flex-col flex-1 min-h-0"/)
  })
  it('ChatTab room selector does not shrink when the list fills the panel', () => {
    expect(read('components/tasks/detail/ChatTab.tsx')).toMatch(/overflow-x-auto pb-1 shrink-0" role="tablist"/)
  })
  it('TaskDetailPanel does not scroll its wrapper on the chat tab', () => {
    expect(read('components/tasks/detail/TaskDetailPanel.tsx')).toMatch(
      /flex-1 min-h-0 p-4 \$\{tab === 'chat' \? 'flex flex-col' : 'overflow-y-auto space-y-4'\}/,
    )
  })
})
