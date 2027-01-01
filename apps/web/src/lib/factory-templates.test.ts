/**
 * The onboarding templates in prisma/seed/factory/ (shipped in the image) are derived from .specify/.
 * After changing a source there, regenerate: `npx vitest run src/lib/factory-templates.test.ts -u`.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(__dirname, '../../../..')
const dir = join(__dirname, '../../prisma/seed/factory')
const source = (p: string) => readFileSync(join(root, '.specify', p), 'utf8')
const template = (name: string) => readFileSync(join(dir, name), 'utf8')
const REPO_SPECIFIC = ['I', 'IV', 'V']

/** Replaces one match, and fails when the source no longer has it. */
function swap(text: string, re: RegExp, to: string): string {
  expect(text).toMatch(re)
  return text.replace(re, to)
}

function constitutionTemplate(): string {
  let t = swap(source('memory/constitution.md'), /^# orion-web Constitution$/m, '# [REPO_NAME] Constitution')
  t = swap(t, /Last amended: .*$/m, 'Last amended: [DATE]')
  for (const a of REPO_SPECIFIC) {
    t = swap(t, new RegExp(`(^## Article ${a}: .*\\n\\n)(?:- .*\\n)+`, 'm'), `$1[REPO_WORDING_ARTICLE_${a}: the rule, why, and how it is checked in this repository]\n`)
  }
  t = swap(t, /^- \*\*Import\.\*\* .*\n/m, '') // names an orion-web slice and file
  return swap(t, /^## Exception: /m, '[REPO_ARTICLES: further articles for this repository, or delete this line]\n\n## Exception: ')
}

function checklistTemplate(): string {
  return REPO_SPECIFIC.reduce((t, a) => swap(t, new RegExp(`^- Article ${a}: .*$`, 'm'), `- Article ${a}: [REPO_CHECK_ARTICLE_${a}: what to look for in a diff]`), source('factory/review-checklist.md'))
}

describe('factory onboarding templates', () => {
  it.each([
    ['constitution.md', constitutionTemplate],
    ['review-checklist.md', checklistTemplate],
    ['tasks-template.md', () => source('presets/factory/templates/tasks-template.md')],
  ])('%s matches its .specify/ source', async (name, derive) => {
    await expect(derive()).toMatchFileSnapshot(join(dir, name))
  })

  it('spec-kit.json pins what .specify/factory.json pins, without the per-repo keys', () => {
    const { repo, constitutionSha, ...pinned } = JSON.parse(source('factory.json'))
    expect(JSON.parse(template('spec-kit.json'))).toEqual(pinned)
  })

  it('keeps Articles I to XI and marks the wording of I, IV and V as placeholders', () => {
    const t = template('constitution.md')
    expect([...t.matchAll(/^## Article ([IVX]+):/gm)].map(m => m[1])).toEqual(['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI'])
    expect([...t.matchAll(/\[REPO_WORDING_ARTICLE_([IVX]+):/g)].map(m => m[1])).toEqual(REPO_SPECIFIC)
  })
})
