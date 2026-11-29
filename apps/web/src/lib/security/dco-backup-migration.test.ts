/** DCO slice 2a migration: additive and idempotent. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const sql = readFileSync(join(__dirname, '../../../prisma/migrations/t20261129120000_dco_backup_job/migration.sql'), 'utf8')
const text = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')

describe('t20261129120000_dco_backup_job', () => {
  it('creates BackupJob with its unique key and index, all guarded by IF NOT EXISTS', () => {
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "BackupJob"')
    expect(text).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "BackupJob_environmentId_name_key" ON "BackupJob"\("environmentId", "name"\)/)
    expect(text).toMatch(/CREATE INDEX IF NOT EXISTS "BackupJob_environmentId_state_idx"/)
    expect(text).not.toMatch(/CREATE (UNIQUE )?(INDEX|TABLE) (?!IF NOT EXISTS)/)
  })
  it('is additive: nothing is dropped, deleted or altered', () => {
    expect(text).not.toMatch(/\bDROP\b|\bDELETE\b|\bTRUNCATE\b|\bALTER\b|RENAME/i)
  })
})
