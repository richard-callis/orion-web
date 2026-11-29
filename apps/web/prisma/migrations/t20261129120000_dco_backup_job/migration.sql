-- DCO visibility slice 2a: Longhorn backup jobs. Additive only.
CREATE TABLE IF NOT EXISTS "BackupJob" (
    "id" TEXT NOT NULL,
    "environmentId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "volume" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "sizeBytes" BIGINT,
    "rateBps" BIGINT,
    "etaAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "samples" JSONB,
    "windowRunId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupJob_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BackupJob_environmentId_name_key" ON "BackupJob"("environmentId", "name");
CREATE INDEX IF NOT EXISTS "BackupJob_environmentId_state_idx" ON "BackupJob"("environmentId", "state");
