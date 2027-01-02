/** Wiki: page states, list, links, reading and unsaved text. Rendered server-side (no DOM env in this repo). */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const swr = vi.hoisted(() => ({ value: {} as { data?: unknown[]; error?: Error } }))
vi.mock('swr', () => ({ default: () => ({ ...swr.value, mutate: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/ui/ConfirmDialog', () => ({ useConfirm: () => vi.fn() }))

import NotesPage from '@/app/(app)/notes/page'
import { WikiEditor, WikiList, WikiPage, type Draft, type Note } from './wiki'
import { WikiText } from './WikiText'
import { askDelete, mayLeave, problem, saveQueue } from './save-queue'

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
const editor = (draft: Draft, error: string, busy = false) =>
  renderToStaticMarkup(createElement(WikiEditor, { draft, error, busy, preview: () => null, onChange: noop, onRetry: noop, onDone: noop }))
const draft = { id: '1', title: 'Page 1', folder: 'How to', content: 'unsaved words' }

/** A queue whose saves wait until the test answers them. */
function slowQueue() {
  const sent: string[] = []
  const answer: Array<(ok: boolean) => void> = []
  const unsaved = vi.fn()
  const queue = saveQueue<string>(d => { sent.push(d); return new Promise<boolean>(r => answer.push(r)) }, 800, unsaved)
  const reply = async (ok: boolean) => { await vi.waitFor(() => expect(answer.length).toBeGreaterThan(0)); answer.shift()!(ok) }
  return { queue, sent, reply, unsaved }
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
    const html = editor(draft, 'offline')
    expect(html).toContain('unsaved words</textarea>')
    expect(html).toMatch(/role="alert".*Not saved: offline/)
    expect(html).not.toContain('aria-invalid')
    expect(editor({ ...draft, title: ' ' }, 'Give the page a title')).toMatch(/aria-invalid="true" aria-describedby="wiki-save-error"[^>]*value=" "/)
    expect(problem({ title: ' ', content: '' })?.message).toBe('Give the page a title')
    expect(problem({ title: 'a', content: 'x'.repeat(50_001) })?.message).toBe('The text is longer than 50,000 characters')
    expect(problem({ title: 'a', content: 'x'.repeat(50_000) })).toBeUndefined()
  })

  it('locks the fields while the last save runs', () => {
    const html = editor(draft, '', true)
    expect(html.match(/readOnly=""/g)).toHaveLength(3)
    expect(html).toMatch(/aria-disabled="true".*Saving…<\/button>/)
  })

  it('blocks editing and deleting while a new page is created', () => {
    const note = page('1')
    const html = renderToStaticMarkup(createElement(WikiPage, { note, notes: [note], blocked: true, onBack: noop, onOpen: noop, onEdit: noop, onPin: noop, onDelete: noop }))
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>(<svg.*?<\/svg>)?Edit</)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Move to another folder/)
    expect(html).toMatch(/<button aria-disabled="true"[^>]*>Delete the page/)
  })
})

describe('Wiki: unsaved text', () => {
  afterEach(() => { vi.useRealTimers() })

  it('saves by itself after a pause in typing', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => true)
    const queue = saveQueue<string>(save)
    queue.change('a')
    await vi.advanceTimersByTimeAsync(500)
    queue.change('ab')
    await vi.advanceTimersByTimeAsync(799)
    expect(save).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(save.mock.calls).toEqual([['ab']])
  })

  it('sends only the newest text after a slow save, in order', async () => {
    const { queue, sent, reply, unsaved } = slowQueue()
    queue.change('v0'); void queue.flush()
    await vi.waitFor(() => expect(sent).toEqual(['v0']))
    for (const v of ['v1', 'v2', 'v3']) { queue.change(v); void queue.flush() }
    expect(sent).toEqual(['v0'])
    await reply(true)
    await reply(true)
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual(['v0', 'v3'])
    expect(unsaved).toHaveBeenLastCalledWith(false)
  })

  it('keeps a failed draft and sends it again', async () => {
    let up = false
    const sent: string[] = []
    const unsaved = vi.fn()
    const queue = saveQueue<string>(async d => { sent.push(d); return up }, 800, unsaved)
    queue.change('a')
    expect(await queue.flush()).toBe(false)
    expect(queue.pending()).toBe(true)
    expect(unsaved).toHaveBeenLastCalledWith(true)
    up = true
    expect(await queue.flush()).toBe(true)
    expect(sent).toEqual(['a', 'a'])
    expect(unsaved).toHaveBeenLastCalledWith(false)
  })

  it('leaves only when what was typed during a save is saved too', async () => {
    const { queue, sent, reply } = slowQueue()
    const confirm = vi.fn(async () => true)
    queue.change('v1')
    const left = mayLeave(queue, confirm, 'Page 1')
    await vi.waitFor(() => expect(sent).toEqual(['v1']))
    queue.change('v1 plus v2')
    await reply(true)
    await reply(true)
    expect(await left).toBe(true)
    expect(sent).toEqual(['v1', 'v1 plus v2'])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('asks before dropping text that could not be saved', async () => {
    const save = vi.fn(async () => false)
    const queue = saveQueue<string>(save)
    const confirm = vi.fn(async () => false)
    queue.change('a')
    expect(await mayLeave(queue, confirm, 'Page 1')).toBe(false)
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('“Page 1”') }))
    expect(queue.pending()).toBe(true) // cancel keeps the draft
    confirm.mockResolvedValue(true)
    expect(await mayLeave(queue, confirm, 'Page 1')).toBe(true)
    expect(queue.pending()).toBe(false)
    save.mockClear()
    expect(await queue.flush()).toBe(true) // dropped: nothing more is sent
    expect(save).not.toHaveBeenCalled()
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
