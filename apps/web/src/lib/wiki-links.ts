/**
 * Wikilink utilities for the knowledge graph.
 * Parses [[Note Title]] and [[Note Title|Alias]] syntax from markdown content.
 */

export interface Wikilink {
  /** The target note title (as written) */
  title: string
  /** Optional alias/label displayed in the source */
  alias?: string
  /** The resolved target title (alias falls back to title) */
  target: string
}

/**
 * Extract all [[wikilink]] references from markdown content.
 * Supports: [[Title]], [[Title|Alias]]
 */
export function parseWikilinks(content: string): Wikilink[] {
  const results: Wikilink[] = []
  // Match [[title]] or [[title|alias]]
  const regex = /\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]/g
  let match
  while ((match = regex.exec(content)) !== null) {
    const rawTitle = match[1].trim()
    const alias = match[2]?.trim()
    results.push({
      title: rawTitle,
      alias,
      target: alias || rawTitle,
    })
  }
  return results
}

/**
 * Parse wikilinks that point OUT from each note (edges in the graph).
 * Returns { from, to } pairs where 'from' is the source note and 'to' is the target.
 */
export function computeOutgoingEdges(
  notes: Array<{ id: string; title: string; content: string }>,
): Array<{ source: string; sourceTitle: string; target: string; targetTitle: string }> {
  // Build a title→note lookup
  const byTitle = new Map<string, { id: string; title: string }>()
  for (const note of notes) {
    byTitle.set(note.title, { id: note.id, title: note.title })
  }

  const edges: Array<{ source: string; sourceTitle: string; target: string; targetTitle: string }> = []

  for (const note of notes) {
    const links = parseWikilinks(note.content)
    for (const link of links) {
      const targetNote = byTitle.get(link.target)
      if (targetNote && targetNote.id !== note.id) {
        edges.push({
          source: note.id,
          sourceTitle: note.title,
          target: targetNote.id,
          targetTitle: targetNote.title,
        })
      }
    }
  }

  return edges
}

export const WIKI_HREF = '#wiki:'
/** A wikilink, which may wrap, but not across a blank line or another [[. */
const WIKILINK = /\[\[((?:(?!\n[ \t\r]*\n|\[\[)[^\]|])+?)(?:\|((?:(?!\n[ \t\r]*\n|\[\[)[^\]])+?))?\]\]/g
type MdNode = { type: string; children?: MdNode[]; position?: { start: { offset?: number }; end: { offset?: number } } }
type Parse = (text: string, file: unknown) => MdNode

/**
 * Remark plugin: [[Title]] and [[Title|Alias]] outside code and HTML become links. The text is parsed
 * once to find the code and again with the links in place, so an alias works in a table.
 */
export function remarkWikilinks(this: unknown) {
  const processor = this as { parser: Parse }
  const parse = processor.parser
  processor.parser = (text, file) => {
    let masked = text // the same length, without brackets in code and HTML
    const mask = ({ type, children, position }: MdNode) => {
      const [from, to] = [position?.start.offset, position?.end.offset]
      if ((type === 'code' || type === 'inlineCode' || type === 'html') && from !== undefined && to !== undefined) {
        masked = masked.slice(0, from) + masked.slice(from, to).replace(/[[\]|]/g, ' ') + masked.slice(to)
      }
      children?.forEach(mask)
    }
    // An alias's | must not split a table cell here, or code around it would be missed.
    mask(parse(text.replace(WIKILINK, link => link.replace('|', '/')), file))
    let linked = ''
    let end = 0
    for (const { 0: link, 1: title, 2: alias, index } of masked.matchAll(WIKILINK)) {
      const at = index + 2
      const target = encodeURIComponent(text.slice(at, at + title.length).trim()).replace(/\(/g, '%28').replace(/\)/g, '%29')
      const label = alias ? text.slice(at + title.length + 1, index + link.length - 2) : text.slice(at, at + title.length)
      linked += `${text.slice(end, index)}[${label}](${WIKI_HREF}${target})`
      end = index + link.length
    }
    return parse(linked + text.slice(end), file)
  }
}
