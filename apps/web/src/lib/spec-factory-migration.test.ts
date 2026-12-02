/** Spec-driven factory SK-W4 migration: additive, idempotent, and carries the constraints the design requires. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sql = readFileSync(join(__dirname, '../../prisma/migrations/t20261202214023_spec_driven_factory/migration.sql'), 'utf8')
const text = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')

describe('t20261202214023_spec_driven_factory', () => {
  it('creates the four tables, all guarded', () => {
    for (const t of ['Spec', 'SpecStage', 'SpecSlice', 'FactoryRepo']) {
      expect(text).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`)
    }
    expect(text.match(/ADD CONSTRAINT/g)!.length).toBe(text.match(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = /g)!.length)
    expect(text).not.toMatch(/CREATE (UNIQUE )?(INDEX|TABLE) (?!IF NOT EXISTS)/)
  })
  it('enforces the unique keys', () => {
    expect(text).toContain('"Spec_ref_key" ON "Spec"("ref")')
    expect(text).toContain('"SpecStage_specId_stage_key" ON "SpecStage"("specId", "stage")')
    expect(text).toContain('"SpecSlice_specId_key_key" ON "SpecSlice"("specId", "key")')
    expect(text).toContain('"FactoryRepo_slug_key" ON "FactoryRepo"("slug")')
  })
  it('cascades both foreign keys', () => {
    const fks = text.match(/FOREIGN KEY[^;]*;/g)!
    expect(fks).toHaveLength(2)
    for (const fk of fks) expect(fk).toContain('ON DELETE CASCADE')
  })
  it('keeps the required defaults', () => {
    expect(text).toContain('"enabled" BOOLEAN NOT NULL DEFAULT false')
    expect(text).toContain(`"source" TEXT NOT NULL DEFAULT 'unknown'`)
  })
  it('is additive: nothing is dropped, deleted or renamed, and no existing table is altered', () => {
    expect(text.replace(/ON DELETE CASCADE/g, '')).not.toMatch(/\b(DROP|TRUNCATE|RENAME|DELETE)\b/i)
    const altered = [...text.matchAll(/ALTER TABLE "(\w+)"/g)].map(m => m[1])
    for (const t of altered) expect(['Spec', 'SpecStage', 'SpecSlice', 'FactoryRepo']).toContain(t)
  })
})
