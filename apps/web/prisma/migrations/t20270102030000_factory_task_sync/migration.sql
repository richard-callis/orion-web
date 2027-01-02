-- Task sync (docs/design/factory-logging.md): what the dispatcher's answers need beyond the tables.
-- The gate tables are empty until the gate sync exists, so their keys can change here.
ALTER TABLE "FactoryTask" ADD COLUMN IF NOT EXISTS "role" TEXT, ADD COLUMN IF NOT EXISTS "originTask" TEXT, ADD COLUMN IF NOT EXISTS "error" TEXT;
ALTER TABLE "FactoryAttempt" ADD COLUMN IF NOT EXISTS "state" TEXT, ADD COLUMN IF NOT EXISTS "substrate" TEXT,
    ADD COLUMN IF NOT EXISTS "usageTruncated" BOOLEAN, ADD COLUMN IF NOT EXISTS "usageModels" JSONB;
ALTER TABLE "FactoryTranscript" ADD COLUMN IF NOT EXISTS "truncated" BOOLEAN;

-- A round can have several gate entries.
ALTER TABLE "FactoryFinding" DROP CONSTRAINT IF EXISTS "FactoryFinding_taskId_round_fkey";
DROP INDEX IF EXISTS "FactoryGateRound_taskId_round_key";
DROP INDEX IF EXISTS "FactoryFinding_taskId_round_findingId_key";
ALTER TABLE "FactoryGateRound" ADD COLUMN IF NOT EXISTS "entry" TEXT NOT NULL, ADD COLUMN IF NOT EXISTS "kind" TEXT,
    ADD COLUMN IF NOT EXISTS "reviewTaskId" TEXT, ADD COLUMN IF NOT EXISTS "high" INTEGER,
    ADD COLUMN IF NOT EXISTS "medium" INTEGER, ADD COLUMN IF NOT EXISTS "low" INTEGER;
ALTER TABLE "FactoryFinding" ADD COLUMN IF NOT EXISTS "entry" TEXT NOT NULL, ALTER COLUMN "status" DROP NOT NULL, ALTER COLUMN "status" DROP DEFAULT;
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryGateRound_taskId_entry_key" ON "FactoryGateRound"("taskId", "entry");
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryFinding_taskId_entry_findingId_key" ON "FactoryFinding"("taskId", "entry", "findingId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FactoryFinding_taskId_entry_fkey') THEN
        ALTER TABLE "FactoryFinding" ADD CONSTRAINT "FactoryFinding_taskId_entry_fkey" FOREIGN KEY ("taskId", "entry") REFERENCES "FactoryGateRound"("taskId", "entry") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
