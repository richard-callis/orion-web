/**
 * Restricted markdown for the text of a feature, which is untrusted agent output (spec-driven-factory.md §3.2):
 * no HTML, no images, links only to the configured git host. Everything else is shown as text, never hidden,
 * and each undecided point is marked where it stands.
 */
import { isValidElement, useMemo, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

/** An address on the configured git host, else null. */
export function safeLink(url: string | undefined, gitOrigin: string | null) {
  try {
    const u = url ? new URL(url) : null
    // A blob: address has the origin of the address inside it.
    return u && ['http:', 'https:'].includes(u.protocol) && u.origin === gitOrigin ? url! : null
  } catch { return null }
}

const MARKER = /(\[NEEDS\s+CLARIFICATION[^\]]*\]?)/i
const OPENING = /^\[NEEDS\s+CLARIFICATION:?/i
const UNCLOSED = /\[NEEDS\s+CLARIFICATION[^\]]*$/i
type Node = {
  type: string; value?: string; url?: string; title?: string | null; lang?: string | null; meta?: string | null; align?: (string | null)[]
  children?: Node[]; data?: object; position?: { start: { offset?: number }; end: { offset?: number } }
}

const plain = (value: string): Node => ({ type: 'text', value })
const mark = (...children: Node[]): Node => ({ type: 'emphasis', data: { hName: 'mark' }, children })

/** Text as written, with each undecided point in a mark. */
const marked = (source: string) => source.split(MARKER).map((value, i) => {
  if (i % 2 === 0) return plain(value)
  const question = value.replace(OPENING, '').replace(/\]$/, '').trim()
  return mark(plain(question ? `Not decided: ${question}` : 'Not decided'))
})

/** A point closed in a later sibling (it has inline code or emphasis inside): one mark around all of it. */
function join(nodes: Node[]) {
  for (let i = 0; i < nodes.length; i++) {
    const open = nodes[i].type === 'text' ? UNCLOSED.exec(nodes[i].value!) : null
    if (!open) continue
    const end = nodes.findIndex((n, j) => j > i && n.type === 'text' && n.value!.includes(']'))
    if (end < 0) continue
    const last = nodes[end].value!
    const close = last.indexOf(']')
    const inside = [plain(`Not decided: ${open[0].replace(OPENING, '').trimStart()}`), ...nodes.slice(i + 1, end), plain(last.slice(0, close))]
    nodes.splice(i, end - i + 1, plain(open.input.slice(0, open.index)), mark(...inside), plain(last.slice(close + 1)))
    i++
  }
  return nodes
}

/** A security limit: after an unclosed `[`, GFM's first search for bare addresses walks back over the whole paragraph at every word. Its later pass over the text still links most, but not past markdown signs (`__tests__`) or on a host without a dot, so only slow files go without the first. */
function noAddressSearch(this: { data(): object }) {
  const data: { micromarkExtensions?: object[] } = this.data()
  data.micromarkExtensions = [...data.micromarkExtensions ?? [], { disable: { null: ['emailAutolink', 'protocolAutolink', 'wwwAutolink'] } }]
}

/** Ends of lines after which a new paragraph starts: a blank line or a list item follows. */
const PARAGRAPH_END = /(?:\r\n|\n|\r(?!\n))(?=[ \t]*[\r\n]| {0,3}[-*+][ \t]+\S)/
/** That search's time grows with the square of a paragraph's length after its first `[`. This limit keeps it to about a second or two for the whole file. */
const slowAddressSearch = (text: string) => text.split(PARAGRAPH_END).reduce((sum, p) => sum + (p.includes('[') ? (p.length - p.indexOf('[')) ** 2 : 0), 0) > 200_000_000

/** Shows what markdown would drop (link definitions, unused footnotes, titles) and marks undecided points. */
function showAll() {
  return (tree: object, file: { value: unknown }) => {
    let cells = 0
    const walk = (node: Node, inLink = '') => {
      if (!node.children) return
      node.children = join(node.children).flatMap((child): Node[] => {
        const source = () => String(file.value).slice(child.position?.start.offset, child.position?.end.offset)
        if (/^(definition|footnote)/.test(child.type)) {
          const text = marked(source())
          return child.type === 'footnoteReference' ? text : [{ type: 'paragraph', children: text }]
        }
        // No images: their source, with the address and title.
        if (/^image/.test(child.type)) return marked(source())
        if (child.type === 'text' || (child.type === 'html' && MARKER.test(child.value!))) return marked(child.value!)
        if (child.type === 'code' && (child.lang || child.meta)) child.value = `${[child.lang, child.meta].filter(Boolean).join(' ')}\n${child.value}`
        if (/code$/i.test(child.type)) return [MARKER.test(child.value!) ? mark(child) : child]
        // A row longer than the header would be cut to it.
        if (child.type === 'table') {
          const width = child.children!.reduce((n, row) => Math.max(n, row.children!.length), 0)
          // A security limit: padding rows to the longest lets a few KB become millions of cells. For the whole file, as many tables add up.
          cells += width * child.children!.length
          if (cells > 10_000) {
            const code: Node = { type: 'code', value: source() }
            return [MARKER.test(code.value!) ? mark(code) : code]
          }
          child.align = Array.from({ length: width }, (_, i) => child.align?.[i] ?? null)
        }
        walk(child, inLink || (child.type === 'link' ? child.url! : ''))
        return child.type === 'link' && child.title ? [child, ...marked(` "${child.title}"`)] : [child]
      })
      // Only marks have data here: each takes the address of the link around it, as a link in a link is not valid.
      if (inLink) for (const n of node.children) if (n.data) n.data = { ...n.data, hProperties: { dataInLink: inLink } }
    }
    walk(tree as Node)
  }
}

const STYLE = 'text-[15px] leading-relaxed text-text-primary wrap-anywhere space-y-3 [&_h3]:text-base [&_h3]:font-semibold [&_h4]:text-[15px] [&_h4]:font-semibold [&_h5]:text-[13px] [&_h5]:font-semibold [&_h5]:text-text-muted [&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li]:mt-2 [&_pre]:overflow-x-auto [&_pre]:font-mono [&_pre]:text-[13px] [&_code]:font-mono [&_table]:block [&_table]:overflow-x-auto [&_td]:border [&_th]:border [&_td]:border-border-subtle [&_th]:border-border-subtle [&_td]:px-2 [&_th]:px-2 [&_mark:has(pre)]:block [&_mark]:rounded-xs [&_mark]:border-l-2 [&_mark]:border-status-warning [&_mark]:bg-needs-bg [&_mark]:px-2 [&_mark]:text-needs-text'

const decoded = (url: string) => { try { return decodeURI(url) } catch { return url } }

/** The text of rendered children. */
const wordsOf = (node: ReactNode): string => Array.isArray(node) ? node.map(wordsOf).join('')
  : isValidElement<{ children?: ReactNode }>(node) ? wordsOf(node.props.children) : typeof node === 'string' ? node : ''
/** A question or marked point without its opening, markdown signs and spaces, to compare the two. */
const bare = (s: string) => s.replace(/^(Not decided:?|\[NEEDS\s+CLARIFICATION:?)|\]$/gi, '').replace(/[`*_~\\\s\p{Cc}\p{Cf}]/gu, '')

function componentsFor(gitOrigin: string | null, asks: string[]) {
  const components: Components = {
    // An undecided point leads to its question's field when their words match.
    mark: ({ node, children }) => {
      const point = bare(wordsOf(children)), n = safeLink(node?.properties.dataInLink as string | undefined, gitOrigin) ? -1 : asks.findIndex(q => bare(q) === point)
      const go = () => document.getElementById(`answer-${n}`)?.focus()
      return <mark>{children}{n >= 0 && <>{' '}<a href={`#answer-${n}`} onClick={e => { e.preventDefault(); go() }} className="ml-2 inline-flex min-h-11 items-center text-xs underline md:min-h-0">Question {n + 1}</a></>}</mark>
    },
    // A file's headings sit below the page's own h1 and the file's h2.
    h1: 'h3', h2: 'h4', h3: 'h5', h4: 'h6', h5: 'h6',
    // A task list's box is text, not a form control.
    input: ({ checked }) => <>{checked ? '[x]' : '[ ]'}</>,
    // A link without text shows its address.
    a: ({ href = '', children }) => {
      const shown = typeof children === 'string' && !children.trim() ? href : children ?? href
      return safeLink(href, gitOrigin)
        ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-accent underline">{shown}</a>
        : <>{shown}{![href, decoded(href)].some(u => shown === u || shown === u.replace(/^(mailto:|http:\/\/)/, '')) && ` (${href})`}</>
    },
  }
  return components
}

export function SafeMarkdown({ text, gitOrigin, asks = [] }: { text: string; gitOrigin: string | null; asks?: string[] }) {
  // The same component types from one render to the next: else each keystroke in a field replaces every mark and link.
  const key = JSON.stringify(asks)
  const components = useMemo(() => componentsFor(gitOrigin, JSON.parse(key)), [gitOrigin, key])
  // urlTransform keeps the address as written so it can be shown; only `a` above uses one.
  return (
    <div className={STYLE}>
      <ReactMarkdown remarkPlugins={slowAddressSearch(text) ? [remarkGfm, noAddressSearch, showAll] : [remarkGfm, showAll]} components={components} urlTransform={url => url}>{text.replace(/^\uFEFF/, '')}</ReactMarkdown>
    </div>
  )
}
