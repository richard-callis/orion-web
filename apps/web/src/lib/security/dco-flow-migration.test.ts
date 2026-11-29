/** DCO slice 3a migration: additive and idempotent. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const text = readFileSync(join(__dirname, '../../../prisma/migrations/t20261129140000_dco_flow_rollup/migration.sql'), 'utf8').split('\n').filter(l => !l.trim().startsWith('--')).join('\n')

describe('t20261129140000_dco_flow_rollup', () => {
  it('creates both tables and the rollup indexes, all guarded by IF NOT EXISTS', () => {
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "FlowRollup"')
    expect(text).toContain('CREATE TABLE IF NOT EXISTS "FlowBatchSeen"')
    expect(text).toMatch(/PRIMARY KEY \("bucketStart","bucketSec","srcIp","dstIp","dstPort","proto","exporter","scope"\)/)
    expect(text).not.toMatch(/CREATE (UNIQUE )?(INDEX|TABLE) (?!IF NOT EXISTS)/)
  })
  it('is additive', () => { expect(text).not.toMatch(/\bDROP\b|\bDELETE\b|\bTRUNCATE\b|\bALTER\b|RENAME/i) })
})
