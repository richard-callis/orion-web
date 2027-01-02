-- A bug becomes a Task of kind "bug" plus its Bug row. Additive and safe to run twice.
-- The old Bug columns (title, description, status, assignedUserId) keep their values.
ALTER TABLE "Task" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'task';
ALTER TABLE "Bug" ADD COLUMN IF NOT EXISTS "taskId" TEXT;
ALTER TABLE "Bug" ALTER COLUMN "title" SET DEFAULT '';

-- The task id is derived from the bug id, so a second run finds the same task.
INSERT INTO "Task" ("id", "kind", "title", "description", "status", "priority", "assignedUserId", "metadata", "createdAt", "updatedAt")
SELECT 'bug_' || "id", 'bug', "title", "description",
  CASE WHEN "status" IN ('resolved', 'closed', 'wont_fix') THEN 'done' WHEN "status" = 'in_progress' THEN 'in_progress' ELSE 'pending' END,
  CASE WHEN "severity" = 'critical' THEN 'urgent' WHEN "severity" IN ('low', 'high') THEN "severity" ELSE 'medium' END,
  "assignedUserId", jsonb_build_object('bugStatus', "status"), "createdAt", "updatedAt"
FROM "Bug" WHERE "taskId" IS NULL
ON CONFLICT ("id") DO NOTHING;

UPDATE "Bug" SET "taskId" = 'bug_' || "id" WHERE "taskId" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Bug_taskId_key" ON "Bug"("taskId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Bug_taskId_fkey') THEN
    ALTER TABLE "Bug" ADD CONSTRAINT "Bug_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
