-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryTask" (
    "id" TEXT NOT NULL,
    "ref" TEXT,
    "repo" TEXT NOT NULL,
    "branch" TEXT,
    "profile" TEXT,
    "state" TEXT NOT NULL DEFAULT 'unknown',
    "summary" TEXT,
    "brief" TEXT,
    "prUrl" TEXT,
    "gateState" TEXT,
    "gateRound" INTEGER NOT NULL DEFAULT 0,
    "logTail" TEXT,
    "costUsd" DOUBLE PRECISION,
    "inputTokens" BIGINT,
    "outputTokens" BIGINT,
    "cacheCreationTokens" BIGINT,
    "cacheReadTokens" BIGINT,
    "attemptCount" INTEGER,
    "completeness" JSONB NOT NULL DEFAULT '{}',
    "purgedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FactoryTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryTaskUsage" (
    "taskId" TEXT NOT NULL,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheCreationTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheReadTokens" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "FactoryTaskUsage_pkey" PRIMARY KEY ("taskId")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryUsageDay" (
    "day" DATE NOT NULL,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "inputTokens" BIGINT NOT NULL DEFAULT 0,
    "outputTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheCreationTokens" BIGINT NOT NULL DEFAULT 0,
    "cacheReadTokens" BIGINT NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FactoryUsageDay_pkey" PRIMARY KEY ("day")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryAttempt" (
    "id" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "round" INTEGER,
    "runner" TEXT,
    "model" TEXT,
    "outcome" TEXT,
    "costUsd" DOUBLE PRECISION,
    "inputTokens" BIGINT,
    "outputTokens" BIGINT,
    "cacheCreationTokens" BIGINT,
    "cacheReadTokens" BIGINT,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "purgedAt" TIMESTAMP(3),

    CONSTRAINT "FactoryAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTask_repo_state_idx" ON "FactoryTask"("repo", "state");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTask_state_idx" ON "FactoryTask"("state");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTask_createdAt_idx" ON "FactoryTask"("createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryTask_finishedAt_idx" ON "FactoryTask"("finishedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryAttempt_startedAt_idx" ON "FactoryAttempt"("startedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryAttempt_endedAt_idx" ON "FactoryAttempt"("endedAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryAttempt_taskId_n_key" ON "FactoryAttempt"("taskId", "n");

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'FactoryAttempt_taskId_fkey') THEN
        ALTER TABLE "FactoryAttempt" ADD CONSTRAINT "FactoryAttempt_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "FactoryTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

