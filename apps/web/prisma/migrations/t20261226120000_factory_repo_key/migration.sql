-- Spec-driven factory slice SK-W6b: the spec reader's per-repo deploy key. Additive only.
CREATE TABLE IF NOT EXISTS "FactoryRepoKey" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "repoUrl" TEXT NOT NULL,
    "knownHosts" TEXT NOT NULL,
    "providerRef" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FactoryRepoKey_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "FactoryRepoKey_slug_key" ON "FactoryRepoKey"("slug");
