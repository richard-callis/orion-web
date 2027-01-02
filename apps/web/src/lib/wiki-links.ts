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
/** A closed fence, or else a code span within one block, or else a wikilink (which may wrap, but not across a blank line). */
const CODE_OR_LINK = /^[ \t]*(`{3,}|~{3,})[^`\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t\r]*$|(?<![`\\])(`+)(?!`)(?:(?!\n(?:(?:[ \t]*>)*[ \t\r]*(?:\n|\||[-*+][ \t]|#{1,6} |\d+[.)] |~{3}|`{3})|(?<!^[ \t]*>[^\n]*\n)[ \t]*>)|(?<=^ {0,3}#{1,6} [^\n]*)\n)[^`]|(?!\2(?!`))`+(?!`))*?\2(?!`)|\[\[((?:(?!\n[ \t\r]*\n)[^\]|])+?)(?:\|((?:(?!\n[ \t\r]*\n)[^\]])+?))?\]\]/gm
/** An indented code block loses this much of each line, so a link that wraps in one does too. */
const dedent = (text: string) => text.replace(/\n(?: {4}|\t)/g, '\n')
type MdNode = { type: string; value?: string; children?: MdNode[] }

/**
 * Markdown for reading: [[Title]] and [[Title|Alias]] become links. They are replaced before
 * parsing (so an alias works in a table), and `remarkKeepCode` puts code back as written.
 */
export function wikiMarkdown(content: string) {
  const written = new Map<string, string>()
  const markdown = content.replace(CODE_OR_LINK, (original, _fence, _span, title?: string, alias?: string) => {
    if (title === undefined) return original
    const target = encodeURIComponent(title.trim()).replace(/\(/g, '%28').replace(/\)/g, '%29')
    // The number makes each link unique, so restoring code puts back what was written there.
    const link = `[${alias || title}](${WIKI_HREF}${written.size}:${target})`
    written.set(link, original).set(dedent(link), dedent(original))
    return link
  })
  const restore = (node: MdNode) => {
    if (node.type === 'code' || node.type === 'inlineCode') {
      for (const [link, original] of written) node.value = node.value?.split(link).join(original)
    }
    node.children?.forEach(restore)
  }
  return { markdown, remarkKeepCode: () => restore }
}
