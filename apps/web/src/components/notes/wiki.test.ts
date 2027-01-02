/** Wiki: page states, list, links and unsaved text. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const swr = vi.hoisted(() => ({ value: {} as { data?: unknown[]; error?: Error } }))
vi.mock('swr', () => ({ default: () => ({ ...swr.value, mutate: vi.fn() }) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }))

import NotesPage from '@/app/(app)/notes/page'
import { WikiEditor, WikiList, WikiPage, type Note } from './wiki'
import { saveQueue } from './save-queue'

const page = (id: string, over: Partial<Note> = {}): Note =>
  ({ id, title: `Page ${id}`, content: '', folder: 'How to', pinned: false, updatedAt: new Date().toISOString(), ...over })
const noop = () => {}
const screen = (value: typeof swr.value) => { swr.value = value; return renderToStaticMarkup(createElement(NotesPage)) }
const list = (notes: Note[], search = '') =>
  renderToStaticMarkup(createElement(WikiList, { notes, selectedId: null, search, onSearch: noop, onSelect: noop }))
const reading = (note: Note | undefined, notes: Note[] = []) =>
  renderToStaticMarkup(createElement(WikiPage, { note, notes, onBack: noop, onOpen: noop, onEdit: noop, onPin: noop, onDelete: noop }))

describe('Wiki', () => {
  it('shows loading, empty and failed-to-load with a retry', () => {
    expect(screen({})).toContain('Loading the wiki')
    expect(screen({ data: [] })).toContain('The wiki is empty')
    const failed = screen({ error: new Error('boom') })
    expect(failed).toContain('role="alert"')
    expect(failed).toMatch(/did not load: boom.*Retry/)
  })

  it('counts pinned pages and folders, and says when a search finds nothing', () => {
    const html = list([page('1', { pinned: true }), page('2'), page('3')])
    expect(html).toMatch(/Pinned<\/span><span[^>]*>1<.*How to<\/span><span[^>]*>2</)
    expect(list([page('1')], 'zzz')).toContain('Nothing found')
  })

  it('shows links both ways, and that a missing page is gone', () => {
    const note = page('1', { content: 'See [[page 2|the other]].' })
    const html = reading(note, [note, page('2'), page('3', { content: '[[Page 1]]' })])
    expect(html).toMatch(/This page points to.*Page 2.*Pages that point here.*Page 3/)
    expect(reading(undefined)).toContain('This page is gone')
  })

  it('keeps the text on screen when saving failed', () => {
    const draft = { id: '1', title: 'Page 1', folder: 'How to', content: 'unsaved words' }
    const html = renderToStaticMarkup(createElement(WikiEditor, { draft, error: 'offline', preview: () => null, onChange: noop, onRetry: noop, onDone: noop }))
    expect(html).toContain('unsaved words</textarea>')
    expect(html).toMatch(/role="alert".*Not saved: offline/)
  })

  it('flushes the pending text in order and reports a failed save', async () => {
    const saved: string[] = []
    const queue = saveQueue<string>(async d => { saved.push(d); return d !== 'bad' })
    queue.change('old'); queue.change('bad')
    expect(await queue.flush()).toBe(false)
    expect(await queue.flush()).toBe(false) // still unsaved: leaving must keep asking
    queue.change('good')
    expect(await queue.flush()).toBe(true)
    expect(saved).toEqual(['bad', 'good'])
  })
})
