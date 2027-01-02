'use client'
import { createContext, useContext, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkEmoji from 'remark-emoji'
import rehypeHighlight from 'rehype-highlight'
import { CodeBlock } from '@/components/notes/CodeBlock'
import { Tabs } from '@/components/notes/Tabs'
import { remarkTabs } from '@/lib/tabs-remark'
import { WIKI_HREF, wikiMarkdown } from '@/lib/wiki-links'
import { key, type Note } from './wiki'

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

const Pages = createContext<{ notes: Note[]; onOpen: (id: string) => void }>({ notes: [], onOpen: () => {} })

function Anchor({ href, children }: { href?: string; children?: ReactNode }) {
  const { notes, onOpen } = useContext(Pages)
  if (href?.startsWith(WIKI_HREF)) {
    const title = key(decodeURIComponent(href.slice(WIKI_HREF.length).replace(/^\d+:/, '')))
    const match = notes.find(n => key(n.title) === title)
    if (!match) return <span title="No such page">{children}</span>
    return (
      <button
        onClick={() => onOpen(match.id)}
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-sm text-xs bg-accent/10 text-accent underline hover:bg-accent/20 transition-colors font-medium"
      >
        {children}
      </button>
    )
  }
  if (href?.startsWith('#')) return <a href={href} className="text-accent hover:underline">{children}</a>
  return <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">{children}</a>
}

// At module level: a map made on each render would give React new element types and rebuild the text.
const COMPONENTS: Components = {
  // The text's headings sit below the page's <h2> title.
  h1: ({ children }) => (
    <h3 className="text-lg mt-6 first:mt-0 font-semibold text-text-primary mb-1.5">{children}</h3>
  ),
  h2: ({ children }) => (
    <h4 className="text-[15px] mt-[18px] font-semibold text-text-primary mb-1.5">{children}</h4>
  ),
  h3: ({ children }) => (
    <h5 className="text-[15px] mt-[18px] font-semibold text-text-primary mb-1.5">{children}</h5>
  ),
  h4: ({ children }) => (
    <h6 className="text-sm font-semibold text-text-primary mb-1.5 mt-3">{children}</h6>
  ),
  h5: ({ children }) => <h6>{children}</h6>,
  h6: ({ children }) => <h6>{children}</h6>,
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
  a: ({ href, children }) => <Anchor href={href}>{children}</Anchor>,
  hr: () => <hr className="border-border-subtle my-4" />,
  strong: ({ children }) => (
    <strong className="font-semibold text-text-primary">{children}</strong>
  ),
  em: ({ children }) => (
    <em className="italic text-text-secondary">{children}</em>
  ),
  table: ({ children }) => (
    <div className="overflow-auto mb-3">
      <table className="w-full text-sm border-collapse [overflow-wrap:normal]">{children}</table>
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
}

/** The text of a page as it is read. */
export function WikiText({ content, notes, onOpen }: { content: string; notes: Note[]; onOpen: (id: string) => void }) {
  const { markdown, remarkKeepCode } = wikiMarkdown(content || '*Nothing written yet.*')
  return (
    <Pages.Provider value={{ notes, onOpen }}>
      {/* The key gives a new page or new text a fresh element. */}
      <div key={content} className="max-w-3xl notes-prose">
        <Tabs>
          <ReactMarkdown
            remarkPlugins={[remarkKeepCode, remarkGfm, remarkTabs, remarkCallouts, [remarkEmoji, { accessible: true }]]}
            rehypePlugins={[rehypeHighlight]}
            components={COMPONENTS}
          >
            {markdown}
          </ReactMarkdown>
        </Tabs>
      </div>
    </Pages.Provider>
  )
}
