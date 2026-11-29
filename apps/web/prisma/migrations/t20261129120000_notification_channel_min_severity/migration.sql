-- Per-channel minimum severity for the security_alert event kind (null = all alerts).
ALTER TABLE "NotificationChannel" ADD COLUMN IF NOT EXISTS "minSeverity" INTEGER;
