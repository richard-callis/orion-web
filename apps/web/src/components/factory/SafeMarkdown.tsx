/**
 * Restricted markdown for the text of a feature, which is untrusted agent output (spec-driven-factory.md §3.2):
 * no HTML, no images, links only to the configured git host. Everything else is shown as text, never hidden,
 * and each undecided point is marked where it stands.
 */
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** An address on the configured git host, else null. */
export function safeLink(url: string | undefined, gitOrigin: string | null) {
  try { return url && new URL(url).origin === gitOrigin ? url : null } catch { return null }
}

const MARKER = /(\[NEEDS\s+CLARIFICATION[^\]]*\]?)/i
type Node = { type: string; value?: string; children?: Node[]; data?: object; position?: { start: { offset?: number }; end: { offset?: number } } }

/** Markdown drops link definitions and unused footnotes: keeps their source as text. Marks undecided points. */
function showAll() {
  return (tree: object, file: { value: unknown }) => {
    const walk = (node: Node) => {
      if (!node.children) return
      node.children = node.children.flatMap((child): Node[] => {
        if (/^(definition|footnote)/.test(child.type)) {
          const text = { type: 'text', value: String(file.value).slice(child.position?.start.offset, child.position?.end.offset) }
          return [child.type === 'footnoteReference' ? text : { type: 'paragraph', children: [text] }]
        }
        if (child.type !== 'text') { walk(child); return [child] }
        return child.value!.split(MARKER).map((value, i) => {
          if (i % 2 === 0) return { type: 'text', value }
          const question = value.replace(/^\[NEEDS\s+CLARIFICATION:?|\]$/gi, '').trim()
          return { type: 'emphasis', data: { hName: 'mark' }, children: [{ type: 'text', value: question ? `Not decided: ${question}` : 'Not decided' }] }
        })
      })
    }
    walk(tree as Node)
  }
}

const STYLE = 'text-[15px] leading-relaxed text-text-primary wrap-anywhere space-y-3 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:text-[13px] [&_h3]:font-semibold [&_h3]:text-text-muted [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li]:mt-2 [&_pre]:overflow-x-auto [&_pre]:font-mono [&_pre]:text-[13px] [&_code]:font-mono [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_th]:border [&_td]:border-border-subtle [&_th]:border-border-subtle [&_td]:px-2 [&_th]:px-2 [&_mark]:rounded-xs [&_mark]:border-l-2 [&_mark]:border-status-warning [&_mark]:bg-needs-bg [&_mark]:px-2 [&_mark]:text-needs-text'

export function SafeMarkdown({ text, gitOrigin }: { text: string; gitOrigin: string | null }) {
  const components: Components = {
    a: ({ href, children }) => safeLink(href, gitOrigin)
      ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline">{children}</a>
      : <>{children} ({href})</>,
    img: ({ src, alt }) => <>![{alt}]({String(src)})</>,
  }
  // urlTransform keeps the address as written so it can be shown; only the two components above use one.
  return (
    <div className={STYLE}>
      <ReactMarkdown remarkPlugins={[remarkGfm, showAll]} components={components} urlTransform={url => url}>{text}</ReactMarkdown>
    </div>
  )
}
