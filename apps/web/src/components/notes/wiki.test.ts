/** Wiki: page states, list, links, reading and unsaved text. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const swr = vi.hoisted(() => ({ value: {} as { data?: unknown[]; error?: Error } }))
vi.mock('swr', () => ({ default: () => ({ ...swr.value, mutate: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }))

import NotesPage from '@/app/(app)/notes/page'
import { WikiEditor, WikiList, WikiPage, type Note } from './wiki'
import { WikiText } from './WikiText'
import { listenForBack } from '@/lib/hold-back'
import { askDelete, guardLeaving, problem, saveDraft, toDraft, watchLeaving, type Editing } from './editing'

const page = (id: string, over: Partial<Note> = {}): Note =>
  ({ id, title: `Page ${id}`, content: '', folder: 'How to', pinned: false, updatedAt: new Date().toISOString(), ...over })
const noop = () => {}
const screen = (value: typeof swr.value) => { swr.value = value; return renderToStaticMarkup(createElement(NotesPage)) }
const list = (notes: Note[], search = '') =>
  renderToStaticMarkup(createElement(WikiList, { notes, selectedId: null, search, onSearch: noop, onSelect: noop }))
const reading = (note: Note | undefined, notes: Note[] = []) =>
  renderToStaticMarkup(createElement(WikiPage, { note, notes, onBack: noop, onOpen: noop, onEdit: noop, onPin: noop, onDelete: noop }))
const text = (content: string, notes: Note[] = []) =>
  renderToStaticMarkup(createElement(WikiText, { content, notes, onOpen: noop }))
const opened = toDraft(page('1', { content: 'old' }))
const session = (over: Partial<Editing> = {}): Editing => ({ draft: { ...opened, content: 'unsaved words' }, saved: opened, at: '2027-01-01T00:00:00.000Z', ...over })
const editor = (over: Partial<Editing> = {}) => renderToStaticMarkup(createElement(WikiEditor,
  { session: session(over), preview: () => null, onChange: noop, onSave: noop, onCancel: noop }))

describe('Wiki', () => {
  it('shows loading, empty and failed-to-load with a retry', () => {
    expect(screen({})).toContain('Loading the wiki')
    expect(screen({ data: [] })).toContain('The wiki is empty')
    const failed = screen({ error: new Error('boom') })
    expect(failed).toContain('role="alert"')
    expect(failed).toMatch(/did not load: boom.*Retry/)
  })

  it('shows a failed refresh, and never as an empty wiki', () => {
    const stale = screen({ data: [], error: new Error('boom') })
    expect(stale).toMatch(/did not refresh: boom.*Retry/)
    expect(stale).not.toContain('The wiki is empty')
    expect(screen({ data: [page('1')], error: new Error('boom') })).toMatch(/did not refresh.*aria-label="Pages"/)
  })

  it('counts pinned pages and folders, and says when a search finds nothing', () => {
    const html = list([page('1', { pinned: true }), page('2'), page('3')])
    expect(html).toMatch(/Pinned<\/span><span[^>]*>1<.*How to<\/span><span[^>]*>2</)
    expect(list([page('1')], 'zzz')).toContain('Nothing found')
  })

  it('names every folder and row, whatever is stored', () => {
    const html = list([page('1', { folder: ' ' })])
    expect(html).toContain('>General</span>')
    expect(html).toContain('title="Page 1"')
    expect(list([page('1', { folder: 'constructor' }), page('2')])).toMatch(/aria-expanded="false".*constructor/)
  })

  it('shows links both ways, and that a missing page is gone', () => {
    const note = page('1', { content: 'See [[page 2|the other]].' })
    const html = reading(note, [note, page('2'), page('3', { content: '[[Page 1]]' })])
    expect(html).toMatch(/This page points to.*Page 2.*Pages that point here.*Page 3/)
    expect(reading(undefined)).toContain('This page is gone')
  })

  it('links wikilinks, also with hyphens and in a table, and marks a missing page', () => {
    const notes = [page('1', { title: 'talos-cluster' })]
    expect(text('[[Talos-Cluster]]', notes)).toMatch(/<button[^>]*>Talos-Cluster<\/button>/)
    expect(text('| a |\n|---|\n| [[talos-cluster|the cluster]] |', notes)).toMatch(/<td[^>]*><button[^>]*>the cluster<\/button>/)
    expect(text('[[nowhere]]', notes)).toContain('<span title="No such page">nowhere</span>')
  })

  it('leaves code as written', () => {
    const html = text('Run `[[ -d x ]]`:\n\n```bash\nif [[ -f foo ]]; then\n  echo "[[a|b]]"\nfi\n```\n\n    [[indented]]\n')
    const shown = html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"')
    for (const code of ['[[ -d x ]]', 'if [[ -f foo ]]; then', 'echo "[[a|b]]"', '[[indented]]']) expect(shown).toContain(code)
    expect(shown).not.toContain('#wiki:')
  })

  it('leaves code as written around spans, fences and repeats', () => {
    const plain = (content: string) => text(content).replace(/<[^>]+>/g, '')
    expect(plain('Write `[[` to open and `]]` to close.')).toBe('Write [[ to open and ]] to close.')
    for (const code of ['`[[Beta]]` `[[Beta|Beta]]`', '~~~\n[[Beta]] [[Beta|Beta]]\n~~~', '    [[Beta]] [[Beta|Beta]]']) {
      expect(plain(code)).toContain('[[Beta]]')
      expect(plain(code).match(/\[\[Beta\|Beta\]\]/g)).toHaveLength(1)
    }
    expect(plain('    [[ -f a &&\n    -f b ]]')).toContain('\n-f b ]]')
    for (const code of ['- ```bash\n  if [[ -f a &&\n  -f b ]]; then\n  ```', '1. ```bash\n   if [[ -f a &&\n   -f b ]]; then\n   ```', '> ```bash\n> if [[ -f a &&\n> -f b ]]; then\n> ```']) {
      expect(plain(code)).toContain('if [[ -f a &amp;&amp;\n-f b ]]; then')
    }
    expect(plain('| a |\n|---|\n| `[[Beta|b]]` |')).not.toContain('#wiki:')
    expect(plain('<details>\n```bash\nif [[ -f foo ]]; then\n```\n</details>')).toContain('if [[ -f foo ]]; then')
  })

  it('links between code: after a fence with a blank line, beside backticks, in a table', () => {
    const notes = [page('1', { title: 'Beta' })]
    for (const content of ['```\na\n\nb\n```\nSee [[Beta]]:\n```\nc\n```', 'Type \\` then [[Beta]] then \\`', 'A ` alone, then [[Beta]]', '| `a` |\n|---|\n| [[Beta]] `b` |',
      '- Press ` to open\n- See [[Beta]]\n- Press ` again', '| ` |\n|---|\n| [[Beta]] |\n| ` |', '# The ` key\nSee [[Beta]] and `code`', '~~~\n`\n~~~\nSee [[Beta]] and `code`.',
      '|a|\n|-|\n|`|\n|[[Beta]]|\n|`|', '> Run `a\n> b` then [[Beta]] and `c`',
      'Press ` key\n---\nSee [[Beta]] and `code`', 'Press ` key\n===\nSee [[Beta]] and `code`', '- Press ` key\n***\nSee [[Beta]] and `code`',
      '- # The ` key\n  See [[Beta]] and `code`', '> # The ` key\n> See [[Beta]] and `code`', 'a ` b\n#\n[[Beta]] `c`',
      '| a | b | c |\n|---|---|---|\n| ` | [[Beta]] | ` |', '| [[x|y]] |\n|---|\n| ` |\n| [[Beta]] |\n| ` |',
      'Type [[ to start a link, as in `[[Page]]`. See [[Beta]].', 'Type [[ to start. See [[Beta]].']) {
      expect(text(content, notes)).toMatch(/<button[^>]*>Beta<\/button>/)
    }
  })

  it('links a title that wraps or has a double space', () => {
    const target = page('2', { title: 'Restoring the cluster' })
    for (const content of ['[[Restoring the\ncluster]]', '[[Restoring  the cluster]]', '[[Restoring the cluster|how\nto]]']) {
      expect(text(content, [target])).toMatch(/<button/)
      expect(reading(page('1', { content }), [target])).toMatch(/This page points to.*Restoring the cluster/)
    }
  })

  it('renders the headings of the text below the title', () => {
    const html = text('# One\n\n## Two\n\n### Three\n\n#### Four')
    expect(html).toMatch(/<h3[^>]*>One<.*<h4[^>]*>Two<.*<h5[^>]*>Three<.*<h6[^>]*>Four</s)
    expect(html).not.toMatch(/<h[12]/)
  })

  it('keeps the text on screen when saving failed, and marks the wrong field', () => {
    const html = editor({ error: 'offline' })
    expect(html).toContain('unsaved words</textarea>')
    expect(html).toMatch(/role="alert".*Not saved: offline.*Try again.*Changed, not saved yet/)
    expect(html).not.toContain('aria-invalid')
    expect(editor({ error: 'x', draft: { ...opened, title: ' ' } })).toMatch(/aria-invalid="true" aria-describedby="wiki-save-error"[^>]*value=" "/)
    expect(problem({ title: 'a', content: 'x'.repeat(50_001) })?.message).toBe('The text is longer than 50,000 characters')
    expect(problem({ title: 'a', content: 'x'.repeat(50_000) })).toBeUndefined()
  })

  it('offers the choice when the page changed elsewhere, and locks the fields while saving', () => {
    expect(editor({ theirs: page('1', { content: 'their words' }) })).toMatch(/changed elsewhere.*their words.*Save mine over it.*Drop mine/)
    expect(editor({ busy: true })).toMatch(/readOnly="".*aria-disabled="true".*Saving…<\/button>/)
  })

  it('blocks editing and deleting while the page is deleted', () => {
    const note = page('1')
    const html = renderToStaticMarkup(createElement(WikiPage, { note, notes: [note], blocked: true, onBack: noop, onOpen: noop, onEdit: noop, onPin: noop, onDelete: noop }))
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>(<svg.*?<\/svg>)?Edit</)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Move to another folder/)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Delete the page/)
  })
})

/** The parts of the window the guard listens to. */
function watched(answer: boolean, isUnsaved = true) {
  const on = new Map<string, (e: unknown) => void>()
  const history = { state: { __NA: true }, pushState: vi.fn(), back: vi.fn() }
  const location = { href: 'https://example.com/notes', origin: 'https://example.com', pathname: '/notes' }
  const win = { location, history, addEventListener: (type: string, fn: (e: unknown) => void) => on.set(type, fn), removeEventListener: (type: string) => on.delete(type) }
  const ask = vi.fn(async () => answer)
  const drop = vi.fn()
  const push = vi.fn()
  const guard = guardLeaving(() => isUnsaved, ask, drop)
  listenForBack(win as unknown as Window)
  const stop = watchLeaving(win as unknown as Window, () => isUnsaved, guard, push)
  const fire = async (type: string, over: object = {}) => {
    const e = { button: 0, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), ...over }
    on.get(type)!(e)
    await new Promise(r => setTimeout(r))
    return e
  }
  const link = (href: string) => ({ target: { closest: () => ({ origin: location.origin, pathname: href, search: '', hash: '', getAttribute: () => href }) } })
  return { on, history, location, ask, drop, push, guard, stop, fire, link }
}

describe('Wiki: unsaved text', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks before Cancel or another page, and goes only on yes', async () => {
    for (const yes of [false, true]) {
      const { guard, ask, drop } = watched(yes)
      const go = vi.fn()
      await guard(go)
      expect(ask).toHaveBeenCalled()
      expect([drop.mock.calls.length, go.mock.calls.length]).toEqual(yes ? [1, 1] : [0, 0])
    }
  })

  it('asks before a link such as the menu, and before the tab closes or reloads', async () => {
    const { fire, link, ask, push, on, stop } = watched(true)
    expect((await fire('click', link('/chat'))).preventDefault).toHaveBeenCalled()
    expect(push).toHaveBeenCalledWith('/chat')
    expect((await fire('click', { ...link('/chat'), ctrlKey: true })).preventDefault).not.toHaveBeenCalled()
    expect(ask).toHaveBeenCalledTimes(1)
    expect((await fire('beforeunload')).preventDefault).toHaveBeenCalled()
    stop()
    expect([...on.keys()]).toEqual(['popstate']) // stays, and holds nothing
    expect((await fire('popstate')).stopImmediatePropagation).not.toHaveBeenCalled()
  })

  it('holds the page on Back until the answer', async () => {
    for (const yes of [false, true]) {
      const { fire, location, history } = watched(yes)
      location.pathname = '/chat' // where Back has just gone
      expect((await fire('popstate')).stopImmediatePropagation).toHaveBeenCalled()
      expect(history.pushState).toHaveBeenCalledWith({ __NA: true }, '', 'https://example.com/notes')
      expect(history.back).toHaveBeenCalledTimes(yes ? 1 : 0)
    }
  })

  it('leaves without a question when nothing is unsaved', async () => {
    const { fire, link, ask, location } = watched(false, false)
    await fire('click', link('/chat'))
    await fire('beforeunload')
    location.pathname = '/chat'
    expect((await fire('popstate')).stopImmediatePropagation).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  })

  it('sends the changed fields with the version they were made on, and reports a failure or a newer page', async () => {
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const send = vi.fn()
      .mockResolvedValueOnce(reply(500, { error: 'down' }))
      .mockResolvedValueOnce(reply(409, { error: 'changed', note: page('1', { content: 'their words' }) }))
    vi.stubGlobal('fetch', send)
    expect(await saveDraft(session(), session().at)).toEqual({ error: 'down (500)' })
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ content: 'unsaved words', ifUpdatedAt: session().at })
    expect((await saveDraft(session(), session().at)).theirs?.content).toBe('their words')
  })

  it('deletes only on yes, and names the page', async () => {
    const remove = vi.fn(async () => {})
    const confirm = vi.fn(async () => false)
    expect(await askDelete(page('1'), confirm, remove)).toBe(false)
    expect(remove).not.toHaveBeenCalled()
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('“Page 1”') }))
    confirm.mockResolvedValue(true)
    expect(await askDelete(page('1'), confirm, remove)).toBe(true)
    expect(remove).toHaveBeenCalledWith('1')
  })
})
