/** Discord slice D2 migration: additive, idempotent, and carries the constraints the design requires. */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DCO_GLOBAL_SOURCES } from '@/lib/security/dco-sources'

const sql = readFileSync(join(__dirname, '../../prisma/migrations/t20261129180000_discord_schema/migration.sql'), 'utf8')
const text = sql.split('\n').filter(l => !l.trim().startsWith('--')).join('\n')

describe('t20261129180000_discord_schema', () => {
  it('creates the five tables and no room bridge, all guarded', () => {
    for (const t of ['DiscordIdentity', 'DiscordChannel', 'DiscordChannelAccess', 'DiscordRoute', 'DiscordAlertMessage']) {
      expect(text).toContain(`CREATE TABLE IF NOT EXISTS "${t}"`)
    }
    expect(text).not.toContain('DiscordRoomBridge')
    expect(text.match(/ADD CONSTRAINT/g)!.length).toBe(text.match(/IF NOT EXISTS \(SELECT 1 FROM pg_constraint WHERE conname = /g)!.length)
    expect(text).not.toMatch(/CREATE (UNIQUE )?(INDEX|TABLE) (?!IF NOT EXISTS)/)
  })
  it('enforces one identity per Discord user and per Orion user, one message per alert per channel', () => {
    expect(text).toContain('"DiscordIdentity_discordUserId_key" ON "DiscordIdentity"("discordUserId")')
    expect(text).toContain('"DiscordIdentity_userId_key" ON "DiscordIdentity"("userId")')
    expect(text).toContain('"DiscordAlertMessage_dedupKey_channelId_key" ON "DiscordAlertMessage"("dedupKey", "channelId")')
    expect(text).toContain('"DiscordAlertMessage_channelId_messageId_key" ON "DiscordAlertMessage"("channelId", "messageId")')
    expect(text).toContain('"DiscordChannel_purposeKey_key"')
    expect(text).toContain('"DiscordChannel_discordChannelId_key" ON "DiscordChannel"("discordChannelId")')
    expect(text).toContain('"DiscordChannelAccess_channelId_kind_discordId_key" ON "DiscordChannelAccess"("channelId", "kind", "discordId")')
  })
  it('keeps the route ping fields nullable and stores no secret columns', () => {
    expect(text).toMatch(/"pingMinSeverity" TEXT,/)
    expect(text).toMatch(/"pingRole" TEXT,/)
    expect(text).toContain('"position" INTEGER NOT NULL DEFAULT 0,')
    expect(text).toContain('"severity" INTEGER,')
    expect(text).not.toMatch(/token|webhook|secret|password/i)
  })
  it('is additive: nothing is dropped, deleted or renamed', () => {
    expect(text).not.toMatch(/\bDROP\b|\bDELETE FROM\b|\bTRUNCATE\b|RENAME/i)
  })
  it('registers the discord source in the DCO catalog', () => {
    expect(DCO_GLOBAL_SOURCES.discord).toBe(3 * 60_000)
  })
})
