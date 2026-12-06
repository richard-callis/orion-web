/** The constitution and its review checklist stay in step: one checklist line per article. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

const root = join(__dirname, '../../../..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

const ARTICLE_HEADING = /^## Article ([IVXL]+): \S/gm
const CHECKLIST_LINE = /^- Article ([IVXL]+): \S/gm
const LIST_ITEM = /^\s*[-*+] /gm

const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX']

const keys = (text: string, re: RegExp) => Array.from(text.matchAll(re), m => m[1])

/** Problems between a constitution and a checklist; empty when each article has exactly one line. */
function checklistProblems(constitution: string, checklist: string): string[] {
  const articles = keys(constitution, ARTICLE_HEADING)
  const lines = keys(checklist, CHECKLIST_LINE)
  const problems: string[] = []
  for (const a of articles) {
    const n = lines.filter(l => l === a).length
    if (n === 0) problems.push(`Article ${a} has no checklist line`)
    if (n > 1) problems.push(`Article ${a} has ${n} checklist lines`)
  }
  for (const l of new Set(lines)) if (!articles.includes(l)) problems.push(`checklist line for missing Article ${l}`)
  const items = checklist.match(LIST_ITEM)?.length ?? 0
  if (items !== lines.length) problems.push(`${items - lines.length} list item(s) are not "- Article N: ..." lines`)
  if (!problems.length && articles.join() !== lines.join()) problems.push('checklist order differs from the constitution')
  return problems
}

const constitution = read('.specify/memory/constitution.md')
const checklist = read('.specify/factory/review-checklist.md')

describe('factory constitution and review checklist', () => {
  it('numbers its articles I, II, III, ... once each, in order', () => {
    const a = keys(constitution, ARTICLE_HEADING)
    expect(a.length).toBeGreaterThan(0)
    expect(a).toEqual(ROMAN.slice(0, a.length))
  })
  it('writes every article as "## Article N: Title"', () => {
    const loose = constitution.split(/\r?\n/).filter(l => /^\s*(#{1,6}\s*|\*\*\s*)?Article\s+[IVXLCDM\d]+\b/i.test(l))
    expect(loose.filter(l => !/^## Article [IVXL]+: \S/.test(l))).toEqual([])
  })
  it('has exactly one checklist line per article', () => {
    expect(checklistProblems(constitution, checklist)).toEqual([])
  })
  it('records the constitution blob sha in .specify/factory.json', () => {
    const buf = readFileSync(join(root, '.specify/memory/constitution.md'))
    const sha = createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex')
    expect(JSON.parse(read('.specify/factory.json')).constitutionSha).toBe(sha)
  })
  it('stays within the 200-line budget every stage loads', () => {
    expect(constitution.trimEnd().split('\n').length).toBeLessThanOrEqual(200)
  })
  it('fails when an article is added without its line', () => {
    const added = constitution + '\n## Article XII: Example\n\n- Rule.\n'
    expect(checklistProblems(added, checklist)).toEqual(['Article XII has no checklist line'])
  })
  it('fails when an article is removed but its line stays', () => {
    const removed = constitution.replace(/^## Article XI: [\s\S]*?(?=^## Exception)/m, '')
    expect(checklistProblems(removed, checklist)).toEqual(['checklist line for missing Article XI'])
  })
  it('fails on a duplicate line, a stray list item and a wrong order', () => {
    const dup = checklist + '- Article III: again.\n'
    expect(checklistProblems(constitution, dup)).toContain('Article III has 2 checklist lines')
    expect(checklistProblems(constitution, checklist + '- not an article line\n')).toEqual(['1 list item(s) are not "- Article N: ..." lines'])
    const [a, b] = ['- Article I: ', '- Article II: ']
    const swapped = checklist.replace(a, '@@').replace(b, a).replace('@@', b)
    expect(checklistProblems(constitution, swapped)).toContain('checklist order differs from the constitution')
  })
})
