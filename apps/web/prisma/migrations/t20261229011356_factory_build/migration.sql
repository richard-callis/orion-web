-- CreateTable
CREATE TABLE IF NOT EXISTS "FactoryBuild" (
    "id" TEXT NOT NULL,
    "buildId" TEXT NOT NULL,
    "repo" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "builtAt" TIMESTAMP(3) NOT NULL,
    "seq" SERIAL NOT NULL,
    "state" TEXT NOT NULL,
    "images" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FactoryBuild_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "FactoryBuild_buildId_key" ON "FactoryBuild"("buildId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "FactoryBuild_repo_idx" ON "FactoryBuild"("repo");

