-- DCO visibility slice 3a: flow rollups and batch replay dedup. Additive only.
CREATE TABLE IF NOT EXISTS "FlowRollup" (
    "bucketStart" TIMESTAMP(3) NOT NULL,
    "bucketSec" INTEGER NOT NULL,
    "srcAssetId" TEXT,
    "srcWorkload" TEXT,
    "srcIp" TEXT NOT NULL,
    "dstIp" TEXT NOT NULL,
    "dstAssetId" TEXT,
    "dstName" TEXT,
    "dstPort" INTEGER NOT NULL,
    "proto" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "bytesOut" BIGINT NOT NULL,
    "bytesIn" BIGINT NOT NULL,
    "packets" BIGINT NOT NULL,
    "flows" INTEGER NOT NULL,
    "exporter" TEXT NOT NULL,

    CONSTRAINT "FlowRollup_pkey" PRIMARY KEY ("bucketStart","bucketSec","srcIp","dstIp","dstPort","proto","exporter","scope")
);

CREATE INDEX IF NOT EXISTS "FlowRollup_srcAssetId_bucketStart_idx" ON "FlowRollup"("srcAssetId", "bucketStart");
CREATE INDEX IF NOT EXISTS "FlowRollup_scope_bucketStart_idx" ON "FlowRollup"("scope", "bucketStart");

CREATE TABLE IF NOT EXISTS "FlowBatchSeen" (
    "batchId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FlowBatchSeen_pkey" PRIMARY KEY ("batchId")
);
