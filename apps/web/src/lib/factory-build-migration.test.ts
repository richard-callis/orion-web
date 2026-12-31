/** FactoryBuild migration (slice E1b): additive, idempotent, one row per build. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sql = readFileSync(join(__dirname, '../../prisma/migrations/t20261229011356_factory_build/migration.sql'), 'utf8')
const text = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')

describe('t20261229011356_factory_build', () => {
  it('only creates FactoryBuild and its indexes, all guarded', () => {
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "FactoryBuild"')
    expect(text).not.toMatch(/CREATE (UNIQUE )?(INDEX|TABLE) (?!IF NOT EXISTS)/)
    expect(text).not.toMatch(/\b(ALTER|DROP|TRUNCATE|RENAME|DELETE)\b/i)
  })
  it('keeps one row per build and numbers rows itself', () => {
    expect(text).toContain('UNIQUE INDEX IF NOT EXISTS "FactoryBuild_buildId_key" ON "FactoryBuild"("buildId")')
    expect(text).toContain('"seq" SERIAL NOT NULL')
  })
})
