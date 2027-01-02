'use client'
import { useState, useEffect, useRef } from 'react'
import Link from 'next/link'
import useSWR from 'swr'
import { apiFetch, errorMessage, swrFetcher } from '@/lib/api'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useToast } from '@/components/ui/Toast'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkEmoji from 'remark-emoji'
import rehypeHighlight from 'rehype-highlight'
import { CodeBlock } from '@/components/notes/CodeBlock'
import { Tabs } from '@/components/notes/Tabs'
import { remarkTabs } from '@/lib/tabs-remark'
import { saveQueue } from '@/components/notes/save-queue'
import { WikiEditor, WikiList, WikiPage, type Draft, type Note } from '@/components/notes/wiki'
import { Plus } from 'lucide-react'

// Remark plugin: transforms > [!NOTE] / [!WARNING] etc. blockquotes into
// callout nodes by stripping the prefix and tagging with data-callout.
function remarkCallouts() {
  return (tree: { children: unknown[] }) => {
    function walk(nodes: unknown[]) {
      for (const node of nodes) {
        const n = node as { type: string; children?: unknown[]; data?: Record<string, unknown> }
        if (n.type === 'blockquote' && n.children?.length) {
          const firstPara = n.children[0] as { type: string; children?: Array<{ type: string; value?: string }> }
          if (firstPara?.type === 'paragraph' && firstPara.children?.length) {
            const firstText = firstPara.children[0]
            const match = /^\[!(NOTE|TIP|WARNING|IMPORTANT|DANGER|CAUTION)\]\s*/i.exec(firstText?.value ?? '')
            if (match) {
              firstText.value = (firstText.value ?? '').slice(match[0].length)
              n.data = {
                ...(n.data ?? {}),
                hProperties: { 'data-callout': match[1].toUpperCase() },
              }
            }
          }
        }
        if (n.children) walk(n.children as unknown[])
      }
    }
    walk(tree.children)
  }
}

const CALLOUT_STYLES: Record<string, { border: string; bg: string; label: string; icon: string }> = {
  NOTE:      { border: 'border-blue-500/50',   bg: 'bg-blue-500/10',   label: 'text-blue-400',   icon: 'ℹ️' },
  TIP:       { border: 'border-green-500/50',  bg: 'bg-green-500/10',  label: 'text-green-400',  icon: '💡' },
  WARNING:   { border: 'border-yellow-500/50', bg: 'bg-yellow-500/10', label: 'text-yellow-400', icon: '⚠️' },
  IMPORTANT: { border: 'border-purple-500/50', bg: 'bg-purple-500/10', label: 'text-purple-400', icon: '📌' },
  DANGER:    { border: 'border-red-500/50',    bg: 'bg-red-500/10',    label: 'text-red-400',    icon: '🔥' },
  CAUTION:   { border: 'border-orange-500/50', bg: 'bg-orange-500/10', label: 'text-orange-400', icon: '⚡' },
}

export default function NotesPage() {
  const toast = useToast()
  const confirm = useConfirm()
  const { data: notes, error, mutate } = useSWR<Note[]>('/api/notes', swrFetcher)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saveError, setSaveError] = useState('')
  const [search, setSearch] = useState('')

  /** PUT a note and merge the server's copy into the list; throws on failure. */
  const put = async (id: string, body: Record<string, unknown>) => {
    const updated = await apiFetch<Note>(`/api/notes/${id}`, { method: 'PUT', body })
    await mutate(prev => prev?.map(n => n.id === id ? updated : n), { revalidate: false })
  }

  const [queue] = useState(() => saveQueue(async ({ id, title, content, folder }: Draft) => {
    try {
      await put(id, { title, content, folder })
      setSaveError('')
      return true
    } catch (e) {
      setSaveError(errorMessage(e))
      return false
    }
  }))
  useEffect(() => () => { void queue.flush() }, [queue])

  /** Saves what is pending and closes the editor; after a failed save it asks before the text is dropped. */
  const leave = async () => {
    if (await queue.flush()) void queue.flush() // also saves what was typed while we waited
    else if (await confirm({
      title: 'Leave without saving?',
      message: `Your changes to “${draft?.title}” are not saved and will be lost.`,
      confirmLabel: 'Lose the changes',
    })) queue.drop()
    else return false
    setSaveError('')
    setDraft(null)
    return true
  }
  const go = async (id: string | null) => { if (await leave()) setSelectedId(id) }
  const edit = ({ id, title, content, folder }: Note, moving?: boolean) => {
    setSelectedId(id)
    setDraft({ id, title, content, folder, moving })
  }

  // Keyboard focus follows the step: to the page (or back to its row) on a phone, and to the title after editing.
  const editing = !!draft
  const last = useRef({ id: selectedId, editing })
  useEffect(() => {
    const was = last.current
    last.current = { id: selectedId, editing }
    if (editing || !(was.editing || window.matchMedia('(max-width: 767px)').matches)) return
    document.getElementById(selectedId ? 'wiki-title' : `wiki-${was.id}`)?.focus()
  }, [selectedId, editing])

  const createNote = async () => {
    if (!(await leave())) return
    try {
      const note = await apiFetch<Note>('/api/notes', { method: 'POST', body: { title: 'Untitled page', content: '', folder: 'General' } })
      await mutate(prev => [note, ...(prev ?? [])], { revalidate: false })
      edit(note)
    } catch (e) {
      toast.error(`Failed to create the page: ${errorMessage(e)}`)
    }
  }

  const deleteNote = async ({ id, title }: Note) => {
    if (!(await confirm({ title: 'Delete the page?', message: `“${title}” will be deleted. This cannot be undone.`, confirmLabel: 'Delete the page' }))) return
    try {
      await apiFetch(`/api/notes/${id}`, { method: 'DELETE' })
      setSelectedId(null)
      await mutate(prev => prev?.filter(n => n.id !== id), { revalidate: false })
    } catch (e) {
      toast.error(`Failed to delete the page: ${errorMessage(e)}`)
    }
  }

  // Preprocess: convert [[Title]] and [[Title|Alias]] to markdown links
  const preprocessContent = (content: string) =>
    content.replace(/\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g, (_, title, alias) =>
      `[${alias || title}](#${title.trim().toLowerCase().replace(/\s+/g, '-')})`)

  const follow = (title: string) => {
    const match = notes?.find(n => n.title.toLowerCase() === title.toLowerCase())
    if (match) void go(match.id)
  }

  // Keyed by content: <Tabs> rewrites the DOM, so React must not patch it in place. Indented as before to keep the diff readable.
  const renderText = (content: string) => (
                  <div key={content} className="max-w-3xl notes-prose">
                    <Tabs>
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm, remarkTabs, remarkCallouts, [remarkEmoji, { accessible: true }]]}
                      rehypePlugins={[rehypeHighlight]}
                      components={{
                        h1: ({ children }) => (
                          <h1 className="text-lg mt-6 first:mt-0 font-semibold text-text-primary mb-1.5">{children}</h1>
                        ),
                        h2: ({ children }) => (
                          <h2 className="text-[15px] mt-[18px] font-semibold text-text-primary mb-1.5">{children}</h2>
                        ),
                        h3: ({ children }) => (
                          <h3 className="text-[15px] mt-[18px] font-semibold text-text-primary mb-1.5">{children}</h3>
                        ),
                        h4: ({ children }) => (
                          <h4 className="text-sm font-semibold text-text-primary mb-1.5 mt-3">{children}</h4>
                        ),
                        p: ({ children }) => (
                          <p className="text-sm text-text-secondary leading-relaxed mb-3">{children}</p>
                        ),
                        ul: ({ children }) => (
                          <ul className="list-disc list-inside text-sm text-text-secondary space-y-1 mb-3 pl-2">{children}</ul>
                        ),
                        ol: ({ children }) => (
                          <ol className="list-decimal list-inside text-sm text-text-secondary space-y-1 mb-3 pl-2">{children}</ol>
                        ),
                        li: ({ children }) => (
                          <li className="text-sm text-text-secondary leading-relaxed">{children}</li>
                        ),
                        blockquote: ({ node, children }) => {
                          const callout = (node as { properties?: Record<string, unknown> })?.properties?.['data-callout'] as string | undefined
                          if (callout && CALLOUT_STYLES[callout]) {
                            const s = CALLOUT_STYLES[callout]
                            return (
                              <div className={`${s.border} ${s.bg} border-l-4 rounded-r px-4 py-3 mb-3`}>
                                <div className={`flex items-center gap-1.5 text-xs font-semibold ${s.label} mb-1.5`}>
                                  <span>{s.icon}</span>
                                  <span>{callout}</span>
                                </div>
                                <div className="text-sm text-text-secondary [&>p:last-child]:mb-0">{children}</div>
                              </div>
                            )
                          }
                          return <blockquote className="border-l-4 border-accent/40 pl-4 my-3 text-text-muted italic">{children}</blockquote>
                        },
                        code: ({ className, children }) => {
                          // Block code (has language class) — let rehype-highlight classes pass through
                          if (className) return <code className={className}>{children}</code>
                          // Inline code
                          return <code className="bg-bg-raised font-mono text-sm rounded-sm px-1 py-0.5 text-text-primary">{children}</code>
                        },
                        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
                        a: ({ href, children }) => {
                          // Handle wikilinks (#[title-slug])
                          if (href?.startsWith('#')) {
                            if (!href) return null
                            const title = decodeURIComponent(href.slice(1)).replace(/-/g, ' ')
                            return (
                              <button
                                onClick={() => follow(title)}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs bg-accent/10 text-accent underline hover:bg-accent/20 transition-colors font-medium"
                              >
                                {children}
                              </button>
                            )
                          }
                          return <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{children}</a>
                        },
                        hr: () => <hr className="border-border-subtle my-4" />,
                        strong: ({ children }) => (
                          <strong className="font-semibold text-text-primary">{children}</strong>
                        ),
                        em: ({ children }) => (
                          <em className="italic text-text-secondary">{children}</em>
                        ),
                        table: ({ children }) => (
                          <div className="overflow-auto mb-3">
                            <table className="w-full text-sm border-collapse">{children}</table>
                          </div>
                        ),
                        thead: ({ children }) => (
                          <thead className="border-b border-border-subtle">{children}</thead>
                        ),
                        th: ({ children }) => (
                          <th className="text-left py-2 px-3 text-text-primary font-semibold">{children}</th>
                        ),
                        td: ({ children }) => (
                          <td className="py-2 px-3 text-text-secondary border-b border-border-subtle/50">{children}</td>
                        ),
                      }}
                    >
                      {preprocessContent(content || '*Nothing written yet.*')}
                    </ReactMarkdown>

                    </Tabs>
                  </div>
  )

  const note = notes?.find(n => n.id === selectedId)
  const onPage = selectedId !== null

  return (
    <div className="px-4 py-4 pb-7 md:px-8 md:pt-7 md:pb-14 [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-accent">
      <div className="mx-auto flex max-w-[1104px] flex-col gap-4 md:gap-6">
        <header className={`${onPage ? 'hidden md:flex' : 'flex'} flex-col gap-3 md:flex-row md:items-start md:justify-between`}>
          <div>
            <h1 className="text-[21px] font-semibold tracking-tight md:text-2xl">Wiki</h1>
            <p className="mt-1.5 max-w-[68ch] text-sm text-text-secondary">What you and Orion know about the homelab. Orion reads it before it answers, and writes to it.</p>
          </div>
          <button onClick={createNote} disabled={!notes} className="disabled:opacity-60 inline-flex min-h-11 items-center justify-center gap-2 whitespace-nowrap rounded-md bg-accent px-3.5 text-sm font-semibold text-on-accent">
            <Plus aria-hidden size={16} />New page
          </button>
        </header>
        <nav aria-label="Parts of the Wiki" className={`${onPage ? 'hidden md:flex' : 'flex'} gap-6 border-b border-border-subtle text-sm`}>
          <span aria-current="page" className="flex min-h-11 items-center gap-2 border-b-2 border-accent font-semibold">
            Pages<span className="font-mono text-xs text-text-muted">{notes?.length}</span>
          </span>
          <Link href="/notes/graph" className="flex min-h-11 items-center font-medium text-text-secondary hover:text-text-primary">Map</Link>
        </nav>
        {!notes ? (error
          ? <ErrorBanner message={`The wiki did not load: ${errorMessage(error)}`} onRetry={() => void mutate()} />
          : <p role="status" className="animate-pulse text-sm text-text-muted">Loading the wiki…</p>
        ) : !notes.length && !onPage ? (
          <p className="text-sm text-text-secondary">The wiki is empty. Write the first page with “New page”.</p>
        ) : (
          <div className="flex flex-col gap-4 md:flex-row md:items-start md:gap-6">
            <div className={`${onPage ? 'hidden md:block' : ''} md:w-[232px] md:shrink-0`}>
              <WikiList notes={notes} selectedId={selectedId} search={search} onSearch={setSearch} onSelect={id => void go(id)} />
            </div>
            <div className={`${onPage ? '' : 'hidden md:block'} min-w-0 flex-1`}>
              {draft ? (
                <WikiEditor draft={draft} error={saveError} preview={renderText} onDone={() => void leave()}
                  onChange={d => { setDraft(d); queue.change(d) }}
                  onRetry={() => { queue.change(draft); void queue.flush() }} />
              ) : onPage ? (
                <WikiPage key={selectedId} note={note} notes={notes} onBack={() => void go(null)} onOpen={id => void go(id)}
                  onEdit={moving => note && edit(note, moving)}
                  onPin={() => note && put(note.id, { pinned: !note.pinned }).catch(e => toast.error(`Failed to pin the page: ${errorMessage(e)}`))}
                  onDelete={() => note && void deleteNote(note)}>
                  {note && renderText(note.content)}
                </WikiPage>
              ) : (
                <p className="text-sm text-text-muted">Choose a page from the list.</p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
