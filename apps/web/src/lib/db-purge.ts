import { prisma } from '@/lib/db'

export const PURGE_BATCH_SIZE = 5000
export const PURGE_MAX_BATCHES = 200 // caps one run at 1M rows per table; the rest goes next day

/** Delete rows matching `where` ($1 = cutoff) in batches, so a large backlog never holds long locks or one huge transaction. Identifiers only, never user input. */
export async function purgeInBatches(table: string, where: string, cutoff: Date): Promise<number> {
  let total = 0
  for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
    const n = await prisma.$executeRawUnsafe(
      `DELETE FROM "${table}" WHERE ctid IN (SELECT ctid FROM "${table}" WHERE ${where} LIMIT ${PURGE_BATCH_SIZE})`,
      cutoff,
    )
    total += n
    if (n < PURGE_BATCH_SIZE) break
  }
  return total
}
