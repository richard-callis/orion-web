-- Discord integration slice D2: identities, channels, access, routes, alert messages. Additive only.
-- CreateTable
CREATE TABLE IF NOT EXISTS "DiscordIdentity" (
    "id" TEXT NOT NULL,
    "discordUserId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "linkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DiscordIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiscordChannel" (
    "id" TEXT NOT NULL,
    "discordChannelId" TEXT NOT NULL,
    "purposeKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'egress',
    "status" TEXT NOT NULL DEFAULT 'active',
    "verifiedPrivateAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscordChannel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiscordChannelAccess" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "discordId" TEXT NOT NULL,

    CONSTRAINT "DiscordChannelAccess_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiscordRoute" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "minSeverity" TEXT NOT NULL,
    "source" TEXT,
    "channelId" TEXT NOT NULL,
    "pingMinSeverity" TEXT,
    "pingRole" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DiscordRoute_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "DiscordAlertMessage" (
    "id" TEXT NOT NULL,
    "dedupKey" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "messageId" TEXT,
    "outcome" TEXT NOT NULL,
    "severity" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DiscordAlertMessage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordIdentity_discordUserId_key" ON "DiscordIdentity"("discordUserId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordIdentity_userId_key" ON "DiscordIdentity"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordChannel_discordChannelId_key" ON "DiscordChannel"("discordChannelId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordChannel_purposeKey_key" ON "DiscordChannel"("purposeKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordChannelAccess_channelId_kind_discordId_key" ON "DiscordChannelAccess"("channelId", "kind", "discordId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiscordRoute_channelId_idx" ON "DiscordRoute"("channelId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "DiscordAlertMessage_createdAt_idx" ON "DiscordAlertMessage"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordAlertMessage_dedupKey_channelId_key" ON "DiscordAlertMessage"("dedupKey", "channelId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "DiscordAlertMessage_channelId_messageId_key" ON "DiscordAlertMessage"("channelId", "messageId");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscordIdentity_userId_fkey') THEN
    ALTER TABLE "DiscordIdentity" ADD CONSTRAINT "DiscordIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscordChannelAccess_channelId_fkey') THEN
    ALTER TABLE "DiscordChannelAccess" ADD CONSTRAINT "DiscordChannelAccess_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "DiscordChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscordRoute_channelId_fkey') THEN
    ALTER TABLE "DiscordRoute" ADD CONSTRAINT "DiscordRoute_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "DiscordChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'DiscordAlertMessage_channelId_fkey') THEN
    ALTER TABLE "DiscordAlertMessage" ADD CONSTRAINT "DiscordAlertMessage_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "DiscordChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

