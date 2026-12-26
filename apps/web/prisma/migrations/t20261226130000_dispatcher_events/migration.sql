-- CreateTable
CREATE TABLE IF NOT EXISTS "DispatcherEvent" (
    "id" TEXT NOT NULL,
    "stream" TEXT NOT NULL,
    "seq" BIGINT NOT NULL,
    "at" TIMESTAMP(3),
    "taskId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "branch" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "agentText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DispatcherEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DispatcherCursor" (
    "id" TEXT NOT NULL,
    "cursor" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DispatcherCursor_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DispatcherGap" (
    "id" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "after" TEXT NOT NULL,
    "before" TEXT NOT NULL,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DispatcherGap_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DispatcherEvent_taskId_idx" ON "DispatcherEvent"("taskId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DispatcherEvent_repo_idx" ON "DispatcherEvent"("repo");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DispatcherEvent_at_idx" ON "DispatcherEvent"("at");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DispatcherEvent_stream_seq_key" ON "DispatcherEvent"("stream", "seq");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DispatcherGap_after_before_reason_key" ON "DispatcherGap"("after", "before", "reason");

