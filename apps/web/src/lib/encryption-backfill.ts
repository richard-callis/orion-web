/**
 * Idempotent backfill: encrypt any Environment / ExternalModel secret still stored
 * as plaintext. Runs at startup (instrumentation) and from the manual script
 * (encryption-migrate.ts). Logs counts only — never values.
 *
 * `db` must be a client WITHOUT the encryption extension, so the stored value is
 * what we see. The update is conditional on the value we read, so two replicas
 * starting together (or a concurrent encrypted write) never clobber each other.
 */
import type { PrismaClient } from '@prisma/client'
import { PREFIX, encrypt } from './encryption'

const TARGETS = [
  { model: 'Environment', delegate: 'environment', fields: ['gatewayToken', 'kubeconfig', 'federationToken'] },
  { model: 'ExternalModel', delegate: 'externalModel', fields: ['apiKey'] },
] as const

export type BackfillCount = { model: string; field: string; encrypted: number; alreadyEncrypted: number }

export async function encryptPlaintextSecrets(db: PrismaClient): Promise<BackfillCount[]> {
  const counts: BackfillCount[] = []
  for (const { model, delegate, fields } of TARGETS) {
    const table = (db as any)[delegate]
    for (const field of fields) {
      const rows: Array<{ id: string } & Record<string, string | null>> = await table.findMany({
        where: { [field]: { not: null } },
        select: { id: true, [field]: true },
      })
      const count: BackfillCount = { model, field, encrypted: 0, alreadyEncrypted: 0 }
      for (const row of rows) {
        const value = row[field]
        if (!value) continue
        if (value.startsWith(PREFIX)) { count.alreadyEncrypted++; continue }
        const res = await table.updateMany({ where: { id: row.id, [field]: value }, data: { [field]: encrypt(value) } })
        count.encrypted += res.count
      }
      counts.push(count)
    }
  }
  return counts
}
