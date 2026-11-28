-- Seed the builtIn dco_k8s_snapshot tool into existing cluster and localhost environments
-- (new environments get it from default-tools.ts). Data only, no schema change.
-- Idempotent: skips environments that already have the tool.
INSERT INTO "McpTool" (
  "id", "environmentId", "name", "description",
  "inputSchema", "execType", "execConfig",
  "enabled", "builtIn", "status",
  "createdAt", "updatedAt"
)
SELECT
  gen_random_uuid()::text,
  e."id",
  'dco_k8s_snapshot',
  'Read-only inventory snapshot for the DCO poller: nodes, pods and Longhorn state. Takes no arguments; large output, not for interactive use',
  '{"type":"object","properties":{}}'::jsonb,
  'builtin',
  '{"fn":"dco_k8s_snapshot"}'::jsonb,
  true,
  true,
  'active',
  NOW(),
  NOW()
FROM "Environment" e
WHERE e."type" IN ('cluster', 'localhost')
  AND NOT EXISTS (
    SELECT 1 FROM "McpTool" t
    WHERE t."environmentId" = e."id"
      AND t."name" = 'dco_k8s_snapshot'
  );
