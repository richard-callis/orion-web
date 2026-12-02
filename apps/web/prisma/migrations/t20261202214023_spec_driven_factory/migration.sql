-- Spec-driven factory slice SK-W4: Spec, SpecStage, SpecSlice, FactoryRepo. Additive only.
-- CreateTable
CREATE TABLE IF NOT EXISTS "Spec" (
    "id" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "featureDir" TEXT,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "source" TEXT NOT NULL DEFAULT 'unknown',
    "requestedByUserId" TEXT,
    "sourceRef" TEXT,
    "docsBranch" TEXT,
    "docsPrUrl" TEXT,
    "specSha" TEXT,
    "lastSyncedSha" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Spec_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SpecStage" (
    "id" TEXT NOT NULL,
    "specId" TEXT NOT NULL,
    "stage" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'requested',
    "dispatcherRef" TEXT,
    "taskId" TEXT,
    "prUrl" TEXT,
    "gateState" TEXT,
    "gateRound" INTEGER NOT NULL DEFAULT 0,
    "usage" JSONB,
    "approvedByUserId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "approvedShas" JSONB,
    "uiApprovedByUserId" TEXT,
    "uiApprovedAt" TIMESTAMP(3),
    "pendingAction" TEXT NOT NULL DEFAULT 'none',
    "pendingComment" TEXT,
    "nextRetryAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpecStage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "SpecSlice" (
    "id" TEXT NOT NULL,
    "specId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "dependsOn" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "parallel" BOOLEAN NOT NULL DEFAULT false,
    "paths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "estimateAdded" INTEGER NOT NULL DEFAULT 0,
    "state" TEXT NOT NULL DEFAULT 'waiting',
    "dispatcherRef" TEXT,
    "taskId" TEXT,
    "branch" TEXT,
    "prUrl" TEXT,
    "gateState" TEXT,
    "gateRound" INTEGER NOT NULL DEFAULT 0,
    "usage" JSONB,
    "tasksDone" INTEGER NOT NULL DEFAULT 0,
    "tasksTotal" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SpecSlice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryRepo" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "specKitVersion" TEXT,
    "constitutionSha" TEXT,
    "onboardedAt" TIMESTAMP(3),
    "prUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FactoryRepo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Spec_ref_key" ON "Spec"("ref");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Spec_repo_status_idx" ON "Spec"("repo", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Spec_status_idx" ON "Spec"("status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SpecStage_state_idx" ON "SpecStage"("state");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SpecStage_pendingAction_idx" ON "SpecStage"("pendingAction");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SpecStage_specId_stage_key" ON "SpecStage"("specId", "stage");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "SpecSlice_state_idx" ON "SpecSlice"("state");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "SpecSlice_specId_key_key" ON "SpecSlice"("specId", "key");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryRepo_slug_key" ON "FactoryRepo"("slug");

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SpecStage_specId_fkey') THEN
        ALTER TABLE "SpecStage" ADD CONSTRAINT "SpecStage_specId_fkey" FOREIGN KEY ("specId") REFERENCES "Spec"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SpecSlice_specId_fkey') THEN
        ALTER TABLE "SpecSlice" ADD CONSTRAINT "SpecSlice_specId_fkey" FOREIGN KEY ("specId") REFERENCES "Spec"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

