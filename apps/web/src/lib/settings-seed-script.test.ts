import { describe, it, expect } from 'vitest'
import { resolve } from 'node:path'

// Runs the script bootstrap.sh executes against a real Postgres. Set TEST_DATABASE_URL (a scratch database) to enable.
const url = process.env.TEST_DATABASE_URL
const scriptPath = resolve(__dirname, '../../prisma/seed/seed-settings.mjs')

describe.skipIf(!url)('prisma/seed/seed-settings.mjs', () => {
  it('seeds every default once, never overwrites an edit or an existing row, and a second run inserts 0', async () => {
    const { seed, loadSettings } = await import(/* @vite-ignore */ scriptPath)
    const { default: pg } = await import('pg')
    const settings = loadSettings()
    const client = new pg.Client({ connectionString: url })
    await client.connect()
    try {
      await client.query(`CREATE TEMP TABLE "SecurityConfig" (id text PRIMARY KEY, "environmentId" text, key text NOT NULL, value text NOT NULL, "updatedAt" timestamptz NOT NULL)`)
      await client.query(`CREATE TEMP TABLE "SystemSetting" (key text PRIMARY KEY, value jsonb, "updatedAt" timestamptz NOT NULL)`)
      expect(await seed(client, settings)).toBe(settings.length)
      await client.query(`UPDATE "SystemSetting" SET value = 'true'::jsonb WHERE key = 'factory.enabled'`)
      await client.query(`UPDATE "SecurityConfig" SET value = '70' WHERE key = 'dco.f.pvc.warnPct'`)
      await client.query(`UPDATE "SecurityConfig" SET value = 'not json' WHERE key = 'dco.f.pvc.criticalPct'`)
      await client.query(`UPDATE "SystemSetting" SET value = 'null'::jsonb WHERE key = 'socQuietHours'`)
      expect(await seed(client, settings)).toBe(0)
      expect((await client.query(`SELECT value FROM "SystemSetting" WHERE key = 'factory.enabled'`)).rows).toEqual([{ value: true }])
      expect((await client.query(`SELECT value FROM "SecurityConfig" WHERE key = 'dco.f.pvc.warnPct'`)).rows).toEqual([{ value: '70' }])
      expect((await client.query(`SELECT value FROM "SecurityConfig" WHERE key = 'dco.f.pvc.criticalPct'`)).rows).toEqual([{ value: 'not json' }])
      expect((await client.query(`SELECT value FROM "SystemSetting" WHERE key = 'socQuietHours'`)).rows).toEqual([{ value: null }])
      await client.query(`UPDATE "SystemSetting" SET value = to_jsonb('{"start":"21:00","end":"05:00","enabled":true}'::text) WHERE key = 'socQuietHours'`)
      await seed(client, settings)
      expect((await client.query(`SELECT value FROM "SystemSetting" WHERE key = 'socQuietHours'`)).rows[0].value).toEqual({ start: '21:00', end: '05:00', enabled: true })
    } finally { await client.end() }
  })
})
