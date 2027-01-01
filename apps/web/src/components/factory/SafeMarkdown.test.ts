/** The restricted renderer: what untrusted file text may and may not become. */
import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SafeMarkdown } from './SafeMarkdown'

const render = (text: string) => renderToStaticMarkup(createElement(SafeMarkdown, { text, gitOrigin: 'https://git.example.com' }))

describe('SafeMarkdown', () => {
  it('shows HTML as text and never makes an image', () => {
    const html = render('<script>alert(1)</script>\n\na <b onclick="x()">b</b> <img src=x onerror=alert(1)>\n\n![pic](https://git.example.com/p.png)')
    expect(html).not.toMatch(/<(script|img|b)\b/)
    expect(html).toContain('&lt;script&gt;alert(1)')
    expect(html).toContain('![pic](https://git.example.com/p.png)')
  })

  it('links only to the git host; any other address is text', () => {
    const html = render('[run](javascript:alert(1)) [away](https://other.example.com/x) https://other.example.com/bare [rel](/api/x) [pr](https://git.example.com/pr/1)')
    expect([...html.matchAll(/href="([^"]*)"/g)].map(m => m[1])).toEqual(['https://git.example.com/pr/1'])
    for (const shown of ['run (javascript:alert(1))', 'away (https://other.example.com/x)', 'rel (/api/x)']) expect(html).toContain(shown)
    expect(html).toContain('rel="noopener noreferrer"')
  })

  it('hides nothing that markdown would drop', () => {
    const html = render('text[^1]\n\n[//]: # (hidden words)\n\n[^2]: unused note\n\n<!-- a comment -->')
    for (const shown of ['[^1]', 'hidden words', 'unused note', 'a comment']) expect(html).toContain(shown)
  })

  it('marks undecided points where they stand, and wraps very long lines', () => {
    const html = render(`- keep it [NEEDS CLARIFICATION: how long?] today\n- [NEEDS CLARIFICATION]\n\n${'x'.repeat(20_000)}`)
    expect(html).toMatch(/keep it <mark>Not decided: how long\?<\/mark> today/)
    expect(html).toContain('<mark>Not decided</mark>')
    expect(html).toContain('wrap-anywhere')
  })
})
