#!/usr/bin/env node
// Idempotent seed of the settings registry (docs/design/discord-integration.md §10.1), run by deploy/bootstrap.sh
// after the migrations. Inserts keys that are missing and never overwrites an edited value.
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { settings } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'discord-settings.json'), 'utf8'))
const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
await client.connect()
let added = 0
try {
  for (const d of settings) {
    const json = JSON.stringify(d.default)
    const r = d.store === 'security'
      ? await client.query(`INSERT INTO "SecurityConfig" (id, key, value, "updatedAt") SELECT gen_random_uuid()::text, $1, $2, now() WHERE NOT EXISTS (SELECT 1 FROM "SecurityConfig" WHERE "environmentId" IS NULL AND key = $1)`, [d.key, json])
      : await client.query(`INSERT INTO "SystemSetting" (key, value, "updatedAt") VALUES ($1, $2::jsonb, now()) ON CONFLICT (key) DO NOTHING`, [d.key, json])
    added += r.rowCount
  }
} finally { await client.end() }
console.log(`Settings registry: ${added} of ${settings.length} defaults seeded`)
