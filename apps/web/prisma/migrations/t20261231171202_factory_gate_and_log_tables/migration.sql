-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryGateRound" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "at" TIMESTAMP(3),
    "headSha" TEXT,
    "verdict" TEXT,
    "model" TEXT,
    "report" TEXT,
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "FactoryGateRound_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryFinding" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "findingId" TEXT NOT NULL,
    "severity" TEXT,
    "file" TEXT,
    "line" INTEGER,
    "title" TEXT,
    "body" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "FactoryFinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryTranscript" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "attemptN" INTEGER NOT NULL,
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "objectKey" TEXT,
    "bytes" BIGINT,
    "gzBytes" BIGINT,
    "storedBytes" BIGINT,
    "sourceSha256" TEXT,
    "storedSha256" TEXT,
    "wrappedKey" TEXT,
    "redactionCount" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FactoryTranscript_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryBuildLog" (
    "buildId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "objectKey" TEXT,
    "bytes" BIGINT,
    "gzBytes" BIGINT,
    "storedBytes" BIGINT,
    "sourceSha256" TEXT,
    "storedSha256" TEXT,
    "wrappedKey" TEXT,
    "redactionCount" INTEGER NOT NULL DEFAULT 0,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FactoryBuildLog_pkey" PRIMARY KEY ("buildId")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryGateRound_taskId_round_key" ON "FactoryGateRound"("taskId", "round");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryFinding_taskId_round_findingId_key" ON "FactoryFinding"("taskId", "round", "findingId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryTranscript_objectKey_key" ON "FactoryTranscript"("objectKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTranscript_taskId_attemptN_idx" ON "FactoryTranscript"("taskId", "attemptN");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTranscript_status_idx" ON "FactoryTranscript"("status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryBuildLog_objectKey_key" ON "FactoryBuildLog"("objectKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryBuildLog_status_idx" ON "FactoryBuildLog"("status");

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FactoryGateRound_taskId_fkey') THEN
        ALTER TABLE "FactoryGateRound" ADD CONSTRAINT "FactoryGateRound_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "FactoryTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FactoryFinding_taskId_round_fkey') THEN
        ALTER TABLE "FactoryFinding" ADD CONSTRAINT "FactoryFinding_taskId_round_fkey" FOREIGN KEY ("taskId", "round") REFERENCES "FactoryGateRound"("taskId", "round") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FactoryTranscript_taskId_attemptN_fkey') THEN
        ALTER TABLE "FactoryTranscript" ADD CONSTRAINT "FactoryTranscript_taskId_attemptN_fkey" FOREIGN KEY ("taskId", "attemptN") REFERENCES "FactoryAttempt"("taskId", "n") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;
