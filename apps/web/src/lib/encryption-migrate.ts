#!/usr/bin/env node
/**
 * Manual run of the plaintext-secret backfill. The same backfill also runs
 * automatically at startup (instrumentation); this script is for ad-hoc use.
 *
 * Run: npx tsx apps/web/src/lib/encryption-migrate.ts
 *
 * Idempotent — encrypted values (enc:v1: prefix) are skipped.
 * Generate a key: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 */

import { createPrismaClient } from './db'
import { encryptPlaintextSecrets } from './encryption-backfill'

async function migrate() {
  if (!process.env.ORION_ENCRYPTION_KEY) {
    console.error('ERROR: ORION_ENCRYPTION_KEY environment variable is not set')
    process.exit(1)
  }
  // Raw client (no encryption extension) so we see the on-disk value.
  const raw = createPrismaClient({ encryption: false })
  try {
    const counts = await encryptPlaintextSecrets(raw)
    for (const c of counts) console.log(`${c.model}.${c.field}: ${c.encrypted} encrypted, ${c.alreadyEncrypted} already encrypted`)
    console.log(`Total: ${counts.reduce((n, c) => n + c.encrypted, 0)} fields encrypted`)
  } finally {
    await raw.$disconnect()
  }
}

migrate().catch((err) => {
  console.error('Migration failed:', err)
  process.exit(1)
})
