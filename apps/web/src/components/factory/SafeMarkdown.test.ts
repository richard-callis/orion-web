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
    expect(render('![a][r]\n\n[r]: https://git.example.com/p.png')).not.toContain('<img')
  })

  it('links only to the git host; any other address is text', () => {
    const html = render('[run](javascript:alert(1)) [away](https://other.example.com/x) https://other.example.com/bare [rel](/api/x) [pr](https://git.example.com/pr/1)')
    expect([...html.matchAll(/href="([^"]*)"/g)].map(m => m[1])).toEqual(['https://git.example.com/pr/1'])
    for (const shown of ['run (javascript:alert(1))', 'away (https://other.example.com/x)', 'rel (/api/x)']) expect(html).toContain(shown)
    expect(html).toContain('rel="noopener noreferrer"')
    expect(render('[b](blob:https://git.example.com/x)')).not.toContain('href=')
  })

  it('shows a bare foreign address once', () => {
    const html = render('https://x.example.com/a me@example.com www.example.com https://x.example.com/ä')
    expect(html).toContain('<p>https://x.example.com/a me@example.com www.example.com https://x.example.com/ä</p>')
  })

  it('does not search the whole paragraph again at every word after an unclosed bracket', () => {
    const html = render(`[${'\\a '.repeat(40_000)}https://git.example.com/x`)
    expect(html).toContain('<a href="https://git.example.com/x"')
  })

  it('keeps a bare address whole when it holds markdown signs or a host without a dot', () => {
    const url = 'https://git.example.com/src/__tests__/a~b~c.ts'
    expect(render(url)).toContain(`<a href="${url}"`)
    expect(render(url)).toContain(`>${url}</a>`)
    expect(render('https://x.example.com/__tests__/a.ts')).toContain('<p>https://x.example.com/__tests__/a.ts</p>')
    const local = createElement(SafeMarkdown, { text: 'http://git:3000/pr/1', gitOrigin: 'http://git:3000' })
    expect(renderToStaticMarkup(local)).toContain('<a href="http://git:3000/pr/1"')
    // A long list is many short paragraphs, not one slow one.
    expect(render(`${'- [ ] T001 write the next part\n'.repeat(700)}- ${url}`)).toContain(`>${url}</a>`)
  })

  it('hides nothing that markdown would drop', () => {
    const html = render('text[^1]\n\n[//]: # (hidden words)\n\n[^2]: unused note\n\n<!-- a comment -->')
    for (const shown of ['[^1]', 'hidden words', 'unused note', 'a comment']) expect(html).toContain(shown)
  })

  it('shows titles, the text after a fence language, and the address of a link without text', () => {
    const html = render('[a](https://git.example.com/x "link words") ![b](/p.png "image words")\n\n```sh fence words\nls\n```\n\n[](https://git.example.com/empty)\n\n```pay-100-dollars\nls\n```\n\n[ ](https://git.example.com/blank)')
    for (const shown of ['link words', 'image words', 'sh fence words', '>https://git.example.com/empty</a>', '>pay-100-dollars\n', '>https://git.example.com/blank</a>']) expect(html).toContain(shown)
  })

  it('keeps the cells beyond the header, also after a pipe in code', () => {
    const html = render('| Setting | Default |\n| --- | --- |\n| a | b | HIDDEN |\n| `on|off` | c |')
    for (const shown of ['HIDDEN', 'off`', '>c<']) expect(html).toContain(shown)
  })

  const table = `| h |\n| - |\n${'|'.repeat(1_000)}\n`
  it.each([
    ['one huge table', `${table}${'cell text\n'.repeat(1_000)}`],
    ['many tables that add up', `${table}cell text\n\n`.repeat(5)],
  ])('shows the text of %s instead of padding it to millions of cells', (_, source) => {
    const html = render(source)
    expect(html).toContain('<pre')
    expect(html).toContain('cell text')
    expect(html.match(/<t[dh]\b/g)?.length ?? 0).toBeLessThanOrEqual(10_000)
  })

  it('keeps every character of a file that starts with a byte order mark', () => {
    expect(render('\uFEFF[//]: # (pay 100)')).toContain('[//]: # (pay 100)')
  })

  it('shows a task list without form controls', () => {
    const html = render('- [ ] T001 do\n- [x] T002 done')
    expect(html).not.toContain('<input')
    expect(html).toContain('[ ] T001 do')
    expect(html).toContain('[x] T002 done')
  })

  it('puts a file\'s headings below the page\'s own', () => {
    expect(render('# a\n\n## b\n\n### c\n\n#### d').match(/<h\d/g)).toEqual(['<h3', '<h4', '<h5', '<h6'])
  })

  it('marks undecided points where they stand, and wraps very long lines', () => {
    const html = render(`- keep it [NEEDS CLARIFICATION: how long?] today\n- [NEEDS CLARIFICATION]\n\n${'x'.repeat(20_000)}`)
    expect(html).toMatch(/keep it <mark>Not decided: how long\?<\/mark> today/)
    expect(html).toContain('<mark>Not decided</mark>')
    expect(html).toContain('wrap-anywhere')
  })

  it.each([
    ['[NEEDS CLARIFICATION: use `redis` or `pg`?] then', /<mark>Not decided: use <code>redis<\/code> or <code>pg<\/code>\?<\/mark> then/],
    ['`[NEEDS CLARIFICATION: a]`', /<mark><code>\[NEEDS CLARIFICATION: a\]<\/code><\/mark>/],
    ['```\n[NEEDS CLARIFICATION: b]\n```', /<mark><pre><code>\[NEEDS CLARIFICATION: b\]/],
    ['<!-- [NEEDS CLARIFICATION: c] -->', /<mark>Not decided: c<\/mark>/],
    ['[//]: # ([NEEDS CLARIFICATION: d])', /<mark>Not decided: d<\/mark>/],
    ['[e](https://git.example.com "[NEEDS CLARIFICATION: f]")', /<mark>Not decided: f<\/mark>/],
  ])('marks the point in %j', (source, expected) => {
    expect(render(source)).toMatch(expected)
  })
})
