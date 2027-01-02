/** Wiki: page states, list, links, reading and unsaved text. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const swr = vi.hoisted(() => ({ value: {} as { data?: unknown[]; error?: Error } }))
vi.mock('swr', () => ({ default: () => ({ ...swr.value, mutate: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn(async () => true) }))
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({}) }))
// Static markup drops the handlers: every <button> is noted, so that a test can click it.
const buttons = vi.hoisted(() => [] as { children?: unknown; onClick: () => void }[])
const during = vi.hoisted(() => ({ run: undefined as undefined | ((type: unknown, props: Record<string, (arg?: unknown) => void>) => void) })) // runs while rendering
vi.mock('react/jsx-dev-runtime', async load => {
  const real = await load<{ jsxDEV: (...args: unknown[]) => unknown }>()
  return { ...real, jsxDEV: (...args: unknown[]) => { if (args[0] === 'button') buttons.push(args[1] as typeof buttons[number]); during.run?.(args[0], args[1] as never); return real.jsxDEV(...args) } }
})

import NotesPage from '@/app/(app)/notes/page'
import { WikiEditor, WikiList, WikiPage, type Note } from './wiki'
import { WikiText } from './WikiText'
import { listenForBack } from '@/lib/hold-back'
import { askDelete, editingSession, problem, saveDraft, toDraft, unsaved, watchLeaving, type Draft, type Editing } from './editing'
import { swrFetcher } from '@/lib/api'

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
const editor = (over: Partial<Editing> = {}, on: { onSave?: (at?: string) => void; onCancel?: () => void; onChange?: (d: Draft) => void; blocked?: boolean } = {}) => {
  buttons.length = 0
  return renderToStaticMarkup(createElement(WikiEditor, { session: session(over), folders: ['Services', 'How to'], preview: () => null,
    onChange: noop, onSave: noop, onCancel: noop, onWiki: noop, onDelete: noop, ...on }))
}
const click = (label: string) => buttons.find(b => [b.children].flat().includes(label))!.onClick()
const tick = () => new Promise(r => setTimeout(r))
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const server = (...replies: Response[]) => {
  const send = vi.fn()
  for (const r of replies) send.mockResolvedValueOnce(r)
  vi.stubGlobal('fetch', send)
  return { send, body: (call: number) => JSON.parse(send.mock.calls[call][1].body) }
}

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
    const onOpen = vi.fn()
    buttons.length = 0
    renderToStaticMarkup(createElement(WikiText, { content: '[[talos-cluster]]', notes, onOpen }))
    click('talos-cluster')
    expect(onOpen).toHaveBeenCalledWith('1')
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
    expect(editor({ error: 'Give the page a title', draft: { ...opened, title: ' ' } })).toMatch(/aria-invalid="true" aria-describedby="wiki-save-error"[^>]*value=" "/)
    expect(problem({ title: 'a', content: 'x'.repeat(50_001) })?.message).toBe('The text is longer than 50,000 characters')
    expect(problem({ title: 'a', content: 'x'.repeat(50_000) })).toBeUndefined()
  })

  it('offers the choice when the page changed elsewhere, and locks the fields while saving', () => {
    expect(editor({ theirs: page('1', { content: 'their words' }) })).toMatch(/changed elsewhere.*their words.*Save mine over it.*Drop mine/)
    const onSave = vi.fn()
    const onCancel = vi.fn()
    expect(editor({ theirs: page('1', { updatedAt: 'newer' }) }, { onSave })).toContain('replaces only what you changed: text.')
    click('Save mine over it')
    expect(onSave).toHaveBeenCalledWith('newer')
    expect(editor({ gone: true })).toMatch(/deleted elsewhere.*Save as a new page.*Drop mine/)
    expect(editor({ busy: true }, { onCancel })).toMatch(/readOnly="".*Saving…<\/p>.*aria-disabled="true"[^>]*>Cancel.*aria-disabled="true".*Saving…<\/button>/)
    click('Cancel')
    expect(onCancel).not.toHaveBeenCalled()
    expect(editor({ theirs: page('1', { folder: ' ' }) })).toMatch(/Page 1 · General<\/p><p>Labels: none/)
  })

  it('lays out the editing page, with the folders there are and none that does not exist', () => {
    const html = editor()
    expect(html).toMatch(/You are here.*>Edit<.*>Edit the page<\/h1>.*Title.*Folder.*Labels.*Write.*Preview.*Changed, not saved.*Linking.*Delete the page/)
    expect([...html.matchAll(/<option value="([^"]*)"/g)].map(m => m[1])).toEqual(['General', 'How to', 'Services', ''])
    expect(html).not.toMatch(/No folder|offers pages|when you follow|broken/)
    for (const over of [{ draft: { ...opened, id: '' } }, { gone: true }]) expect(editor(over)).not.toContain('Delete the page')
    expect(editor({ error: 'A page can have 10 labels at most', draft: { ...opened, labels: 'a,b,c,d,e,f,g,h,i,j,k' } })).toContain('aria-invalid="true" aria-describedby="wiki-labels-hint wiki-save-error"'); expect(editor({ error: 'boom', draft: { ...opened, title: ' ' } })).not.toContain('aria-invalid')
  })

  it('passes a chosen folder and typed labels on, and opens the field for a new folder', () => {
    const { draft } = session(), onChange = vi.fn(), fields: Parameters<NonNullable<typeof during.run>>[1][] = []
    during.run = (type, props) => { if (type === 'select' || type === 'input') fields.push(props) }
    editor({}, { onChange })
    for (const value of ['', 'Services']) fields[1].onChange({ target: { value } }) // the folder
    fields[2].onChange({ target: { value: 'lab' } }) // the labels
    expect(onChange.mock.calls).toEqual([[{ ...draft, folder: '' }], [{ ...draft, folder: 'Services' }], [{ ...draft, labels: 'lab' }]])
    during.run = (type, props) => { if (type === 'select') { during.run = (_, next) => { if (String(next['aria-describedby']) === 'wiki-folder-hint') { during.run = undefined; next.onChange({ target: { value: 'Neu' } }) } }; props.onChange({ target: { value: '' } }) } }
    expect(editor({}, { onChange })).toMatch(/New folder<input[^>]*>.*Left blank, the page is saved in General/)
    expect(onChange).toHaveBeenLastCalledWith({ ...draft, folder: 'Neu' })
  })

  it('blocks editing and deleting while the page is deleted', () => {
    const note = page('1')
    const html = renderToStaticMarkup(createElement(WikiPage, { note, notes: [note], blocked: true, onBack: noop, onOpen: noop, onEdit: noop, onPin: noop, onDelete: noop }))
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>(<svg.*?<\/svg>)?Edit</)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Move to another folder/)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Delete the page/)
    const onSave = vi.fn()
    for (const [over, label] of [[{ error: 'x' }, 'Try again'], [{ theirs: page('1') }, 'Save mine over it'], [{ gone: true }, 'Save as a new page']] as const) {
      const shown = editor(over, { onSave, blocked: true })
      if (!over.hasOwnProperty('error')) expect(shown).toContain(`disabled:opacity-60">${label}<`)
      buttons.find(b => [b.children].flat().includes(label))?.onClick()
    }
    expect(onSave).not.toHaveBeenCalled()
  })
})

/** The parts of the window the guard listens to. */
function fakeWindow() {
  const on = new Map<string, (e: unknown) => void>()
  const capture = new Map<string, unknown>()
  const history = { state: { __NA: true }, pushState: vi.fn(), back: vi.fn() }
  const location = { href: 'https://example.com/notes', origin: 'https://example.com', pathname: '/notes' }
  const win = {
    location, history, removeEventListener: (type: string) => on.delete(type),
    addEventListener: (type: string, fn: (e: unknown) => void, phase?: boolean) => { on.set(type, fn); capture.set(type, phase) },
  } as unknown as Window
  listenForBack(win)
  const push = vi.fn()
  const fire = async (type: string, over: object = {}) => {
    const e = { button: 0, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn(), ...over }
    on.get(type)!(e)
    await tick()
    return e
  }
  const link = (href: string, over: object = {}) => ({ target: { closest: () => ({ origin: location.origin, pathname: href, search: '', hash: '', getAttribute: () => href, ...over }) } })
  return { win, on, capture, history, location, push, fire, link }
}

function watched(answer: boolean, isUnsaved = true) {
  const w = fakeWindow()
  const ask = vi.fn(async () => answer)
  const guard = async (go: () => void) => { if (!isUnsaved || await ask()) go() }
  const stop = watchLeaving(w.win, () => isUnsaved, guard, w.push)
  return { ...w, ask, stop }
}

/** The page's editing session, watching that window. */
function editing(answer = true) {
  const w = fakeWindow()
  let shown: Editing | null = null
  const confirm = vi.fn(async () => answer)
  const spies = { merge: vi.fn(), select: vi.fn(), refresh: vi.fn(), announce: vi.fn() }
  const edits = editingSession({ confirm, ...spies, onChange: next => { shown = next }, watch: (held, guard) => watchLeaving(w.win, held, guard, w.push) })
  const type = (content: string) => edits.change({ ...shown!.draft, content })
  const open = () => { edits.edit(page('1', { content: 'old' })); type('unsaved words') }
  return { ...w, ...spies, edits, confirm, type, open, shown: () => shown }
}

describe('Wiki: unsaved text', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks before Cancel, another page or a new one, and goes only on yes', async () => {
    for (const yes of [false, true]) {
      for (const way of ['cancel', 'go', 'create'] as const) {
        const { edits, open, confirm, select, shown } = editing(yes)
        open()
        if (way === 'go') edits.go('2')
        else edits[way]()
        await tick()
        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('“Page 1”') }))
        expect(shown()?.draft.content).toBe(!yes ? 'unsaved words' : way === 'create' ? '' : undefined)
        if (way === 'go') expect(select.mock.calls.at(-1)).toEqual([yes ? '2' : '1'])
      }
    }
  })

  it('asks before a link such as the menu, and before the tab closes or reloads', async () => {
    const { open, fire, link, confirm, push, on, capture, location } = editing()
    expect(on.has('click')).toBe(false)
    open()
    expect(capture.get('click')).toBe(true)
    for (const e of [{ ...link('/chat'), ctrlKey: true }, link('/chat', { target: '_blank' }), link('/chat', { origin: 'https://other.example.com' }), link('#part')]) {
      expect((await fire('click', e)).preventDefault).not.toHaveBeenCalled()
    }
    expect((await fire('popstate')).stopImmediatePropagation).not.toHaveBeenCalled() // same path
    expect(confirm).not.toHaveBeenCalled()
    expect((await fire('beforeunload')).preventDefault).toHaveBeenCalled()
    const clicked = fire('click', link('/chat'))
    await null
    await null
    expect(confirm).not.toHaveBeenCalled() // only after the click: the phone's menu closes on it
    expect((await clicked).preventDefault).toHaveBeenCalled()
    expect(push).toHaveBeenCalledWith('/chat')
    expect([...on.keys()]).toEqual(['popstate']) // stays, and holds nothing
    location.pathname = '/chat'
    expect((await fire('popstate')).stopImmediatePropagation).not.toHaveBeenCalled()
  })

  it('lets Back go once the watching stops, also with unsaved text', async () => {
    const { fire, location, stop } = watched(true)
    stop()
    location.pathname = '/chat'
    expect((await fire('popstate')).stopImmediatePropagation).not.toHaveBeenCalled()
  })

  it('listens for Back before the router does', async () => {
    const addEventListener = vi.fn()
    vi.stubGlobal('window', { addEventListener })
    await import('@/instrumentation-client')
    expect(addEventListener).toHaveBeenCalledWith('popstate', expect.any(Function))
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

  it('keeps the text after a failed save, and sends the changed fields again on Try again', async () => {
    const { send, body } = server(reply(500, { error: 'down' }), reply(200, page('1', { content: 'unsaved words' })))
    const { edits, open, shown, announce, merge, on } = editing()
    open()
    edits.save()
    await tick()
    expect(shown()).toMatchObject({ error: 'down (500)', busy: false, draft: { content: 'unsaved words' } })
    edits.save()
    await tick()
    expect(body(1)).toEqual({ content: 'unsaved words', ifUpdatedAt: expect.any(String) })
    expect([send.mock.calls.length, merge.mock.calls.length, announce.mock.calls.length, shown(), on.has('click')]).toEqual([2, 1, 1, null, false])
  })

  it('clears the error once a title is typed', async () => {
    const { edits, shown } = editing()
    edits.edit(page('1'))
    edits.change({ ...opened, title: ' ' })
    edits.save()
    await tick()
    expect(shown()?.error).toBe('Give the page a title')
    for (const title of [' ', 'a']) edits.change({ ...opened, title, labels: 'a,b,c,d,e,f,g,h,i,j,k' })
    expect(shown()?.error).toBe('A page can have 10 labels at most')
    edits.change({ ...opened, title: 'a' })
    expect(shown()?.error).toBeUndefined()
  })

  it('writes over a newer page only when asked, with its version', async () => {
    const theirs = page('1', { content: 'their words', updatedAt: '2027-01-02T00:00:00.000Z' })
    const { body } = server(reply(409, { note: theirs }), reply(500, { error: 'down' }), reply(200, page('1')))
    const { edits, open, shown } = editing()
    open()
    edits.save()
    await tick()
    expect(shown()?.theirs?.content).toBe('their words')
    edits.save(shown()!.theirs!.updatedAt)
    await tick()
    edits.save() // Try again, after that save failed
    await tick()
    expect(body(1).ifUpdatedAt).toBe(theirs.updatedAt)
    expect(body(2).ifUpdatedAt).toBe(theirs.updatedAt)
    expect(shown()).toBeNull()
  })

  it('sees no change elsewhere when its own save was stored, or only the version moved', async () => {
    const stored = page('1', { content: 'unsaved words' })
    server(reply(409, { note: stored }))
    expect(await saveDraft(session(), session().at)).toEqual({ note: stored })
    const pinned = page('1', { content: 'old', pinned: true, updatedAt: '2027-01-02T00:00:00.000Z' })
    const { body } = server(reply(409, { note: pinned }), reply(200, stored))
    expect(await saveDraft(session(), session().at)).toEqual({ note: stored })
    expect(body(1).ifUpdatedAt).toBe(pinned.updatedAt)
    const { send } = server(reply(409, { note: pinned }), reply(409, { note: pinned }))
    expect(await saveDraft(session(), session().at)).toEqual({ theirs: pinned })
    expect(send).toHaveBeenCalledTimes(2) // sent again once, not without end
  })

  it('waits for a running save before leaving, and asks about the next page', async () => {
    let done = (_: Response) => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { done = r })))
    const { edits, open, confirm, select, fire, shown } = editing(false)
    edits.create()
    await tick()
    edits.save()
    edits.go('2')
    await tick()
    expect((await fire('beforeunload')).preventDefault).toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    done(reply(200, page('9')))
    await tick()
    expect(select.mock.calls).toEqual([['9'], ['2']])
    expect(confirm).not.toHaveBeenCalled()
    open()
    edits.cancel()
    await tick()
    expect(confirm).toHaveBeenCalled()
    expect(shown()?.draft.content).toBe('unsaved words')
  })

  it('stores the text of a page deleted elsewhere as a new page', async () => {
    const { send, body } = server(reply(404, null), reply(500, { error: 'down' }), reply(201, page('2')))
    const { edits, open, shown, refresh, select } = editing(false)
    open()
    edits.save()
    await tick()
    expect(shown()?.gone).toBe(true)
    expect(refresh).toHaveBeenCalled()
    edits.change({ ...shown()!.draft, content: 'old' })
    edits.cancel()
    await tick()
    expect(shown()).not.toBeNull() // nothing of it is stored any more
    edits.save()
    await tick()
    expect(shown()).toMatchObject({ gone: true, error: 'down (500)' })
    edits.save()
    await tick()
    expect(send.mock.calls[2][0]).toBe('/api/notes')
    expect(body(2)).toEqual({ title: 'Page 1', content: 'old', folder: 'How to' })
    expect(select).toHaveBeenLastCalledWith('2')
  })

  it('counts a changed folder or label as unsaved, and sends it alone', async () => {
    const labelled = toDraft(page('1', { content: 'old', tags: ['storage', 'lab'] }))
    const of = (over: Partial<Draft>) => session({ saved: labelled, draft: { ...labelled, ...over } })
    for (const [over, sent] of [[{ folder: 'Services' }, { folder: 'Services' }], [{ labels: 'storage, , new, new' }, { tags: ['storage', 'new'] }],
      [{ labels: '' }, { tags: [] }], [{ folder: 'A new folder' }, { folder: 'A new folder' }], [{ folder: ' ' }, { folder: 'General' }],
      [{ content: 'words' }, { content: 'words' }]] as const) {
      expect(unsaved(of(over))).toBe(true)
      const { body } = server(reply(200, page('1')))
      await saveDraft(of(over), 'at') // only a content change leaves the labels as they are stored
      expect(body(0)).toEqual({ ...sent, ifUpdatedAt: 'at' })
    }
    expect(unsaved(of({ labels: 'storage,lab, ' }))).toBe(false)
    for (const folder of ['', 'General ']) expect(unsaved(session({ saved: { ...opened, folder: 'General' }, draft: { ...opened, folder } }))).toBe(false)
    const commas = toDraft(page('1', { tags: ['a,b', 'c', 7] }))
    const { body } = server(reply(200, page('1')))
    await saveDraft(session({ saved: commas, draft: { ...commas, labels: `${commas.labels}, d` } }), 'at')
    expect(body(0).tags).toEqual(['a,b', 'c', '7', 'd'])
  })

  it('refuses too many labels only when they are sent, and keeps them on a new page', async () => {
    const many = toDraft(page('1', { tags: Array.from({ length: 11 }, (_, i) => `l${i}`) }))
    server(reply(200, page('1')))
    expect((await saveDraft(session({ saved: many, draft: { ...many, content: 'words' } }), 'at')).note).toBeDefined()
    expect((await saveDraft(session({ saved: many, draft: { ...many, labels: `${many.labels}, x` } }), 'at')).error).toContain('10 labels')
    expect(problem({ title: 'a', content: '', labels: 'x'.repeat(51) })?.field).toBe('labels')
    const { body } = server(reply(201, page('2')))
    await saveDraft(session({ draft: { ...opened, id: '', labels: 'lab' } }), '')
    expect(body(0).tags).toEqual(['lab'])
  })

  it('does not write over labels changed elsewhere without asking', async () => {
    const theirs = page('1', { content: 'old', tags: ['theirs'], updatedAt: '2027-01-02T00:00:00.000Z' })
    server(reply(409, { note: theirs }))
    expect(await saveDraft(session({ draft: { ...opened, labels: 'mine' } }), 'at')).toEqual({ theirs })
    const { body } = server(reply(409, { note: theirs }), reply(200, page('1')))
    await saveDraft(session(), 'at') // only the text was changed here
    expect(body(1)).toEqual({ content: 'unsaved words', ifUpdatedAt: theirs.updatedAt })
    server(reply(409, { note: theirs }))
    expect(await saveDraft(session({ draft: { ...opened, labels: 'theirs' } }), 'at')).toEqual({ note: theirs })
  })

  it('closes the editor of a page it deletes, also one already deleted elsewhere', async () => {
    for (const status of [204, 404]) {
      const { win, on } = fakeWindow()
      vi.stubGlobal('window', win)
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status })))
      let step = 0, remove: () => void = noop
      during.run = (type, props) => { // chooses the page, presses Edit, and keeps the editor's delete
        if (type === WikiList && step === 0) { step = 1; props.onSelect('1') }
        if (type === WikiPage && step === 1) { step = 2; props.onEdit() }
        if (type === WikiEditor) remove = props.onDelete
      }
      screen({ data: [page('1')] })
      during.run = undefined
      expect(on.has('click')).toBe(true) // the editor is open, and guarded
      remove()
      await tick()
      expect(on.has('click')).toBe(false)
    }
  })

  it('closes the editor of a page deleted here, without a question', () => {
    const { edits, open, shown, confirm } = editing()
    open()
    edits.deleted('2')
    expect(shown()).not.toBeNull()
    edits.deleted('1')
    expect([shown(), confirm.mock.calls.length]).toEqual([null, 0])
  })

  it('takes the login page of an expired session for a failure', async () => {
    const login = () => Object.defineProperties(new Response('<!DOCTYPE html>'), { redirected: { value: true }, url: { value: 'https://example.com/login' } })
    server(login(), login())
    expect((await saveDraft(session(), session().at)).error).toContain('You are signed out')
    await expect(swrFetcher('/api/notes')).rejects.toThrow('You are signed out')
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
