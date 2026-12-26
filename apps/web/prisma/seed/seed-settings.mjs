#!/usr/bin/env node
// Idempotent seed of the settings registry (docs/design/discord-integration.md §10.1), run by deploy/bootstrap.sh
// after the migrations. Inserts keys that have no row and never overwrites an existing one, valid or not.
// src/lib/settings-registry.ts seedSettings() does the same at app start; keep the two in step.
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const isQuietHours = o => !!o && typeof o === 'object' && Object.keys(o).sort().join() === 'enabled,end,start' && typeof o.enabled === 'boolean' && HHMM.test(String(o.start)) && HHMM.test(String(o.end))

/** The settings of every prisma/seed/*-settings.json. */
export function loadSettings(dir = dirname(fileURLToPath(import.meta.url))) {
  return readdirSync(dir).filter(f => f.endsWith('-settings.json')).sort().flatMap(f => JSON.parse(readFileSync(join(dir, f), 'utf8')).settings)
}

/** Seeds on `client` (a connected pg client) and returns the number of rows inserted. */
export async function seed(client, settings) {
  let added = 0
  await client.query('BEGIN')
  try {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('orion:settings-seed'))`) // one seeder at a time, as in the app
    for (const d of settings) {
      const json = JSON.stringify(d.default)
      const r = d.store === 'security'
        ? await client.query(`INSERT INTO "SecurityConfig" (id, key, value, "updatedAt") SELECT gen_random_uuid()::text, $1, $2, now() WHERE NOT EXISTS (SELECT 1 FROM "SecurityConfig" WHERE "environmentId" IS NULL AND key = $1)`, [d.key, json])
        : await client.query(`INSERT INTO "SystemSetting" (key, value, "updatedAt") VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO NOTHING`, [d.key, json])
      added += r.rowCount
      if (d.type === 'quietHours' && d.store !== 'security') { // a string-encoded object (the old seed) is converted once, keeping its content
        const cur = (await client.query(`SELECT value FROM "SystemSetting" WHERE key = $1`, [d.key])).rows[0]?.value
        if (typeof cur === 'string') {
          let o; try { o = JSON.parse(cur) } catch { /* left as is */ }
          if (isQuietHours(o)) await client.query(`UPDATE "SystemSetting" SET value = $2::jsonb, "updatedAt" = now() WHERE key = $1`, [d.key, JSON.stringify(o)])
        }
      }
    }
    await client.query('COMMIT')
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e }
  return added
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const settings = loadSettings()
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  try { console.log(`Settings registry: ${await seed(client, settings)} of ${settings.length} defaults seeded`) } finally { await client.end() }
}
