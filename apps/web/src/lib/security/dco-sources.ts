/**
 * Catalog of DCO visibility sources (docs/design/dco-visibility.md §7).
 *
 * A source that is not configured writes NO health row, so security-stale-check
 * (which only scans rows) never alerts on it. The sources route turns a catalog
 * entry without a row into `status: 'not_configured'`. From slice 1c, saving a
 * source's settings creates its row (lastSeenAt = now) and disabling deletes it
 * (design §7 (3)-(4)).
 */

/** Global DCO sources → staleAfterMs. */
export const DCO_GLOBAL_SOURCES: Readonly<Record<string, number>> = {
  unifi: 5 * 60_000,
  power_probe: 3 * 60_000,
  bmc: 10 * 60_000,
  containers: 3 * 60_000, // docker-read-proxy reads of the expected containers (slice 1d-b)
  vault_seal: 3 * 60_000, // unauthenticated Vault seal-status reads (slice 1d-b)
  flows_edge: 5 * 60_000,
  dns: 10 * 60_000,
  udm_ids: 10 * 60_000,
  udm_fw: 10 * 60_000,
  discord: 3 * 60_000, // gateway heartbeat ack or REST send (discord design §2.2); stale -> source_stale event (ntfy delivery comes with the D1 sink, never via Discord)
  factory: 8 * 60_000, // spec-sync; the job overwrites it from factory.sync.minutes
}

/** Per-environment DCO sources → staleAfterMs. */
export const DCO_ENV_SOURCES: Readonly<Record<string, number>> = {
  k8s_inventory: 3 * 60_000,
  longhorn_backups: 3 * 60_000,
  flows_cluster: 5 * 60_000,
  hubble: 5 * 60_000,
  // Argo CD state reported by the gateway watcher (changes arrive within ~1 min, unchanged state is re-sent about every 4 min; stale after 10 min); row exists only while the environment has data.
  argocd: 10 * 60_000,
}

/**
 * Per-environment sources whose rows are reported per (environment, source) by the sources route:
 * the catalog ones plus ORION's own per-environment integration checks (written for every
 * environment with a gateway / ESO, so they are not in the catalog and never "not configured").
 */
export const PER_ENV_REPORTED: ReadonlySet<string> = new Set([...Object.keys(DCO_ENV_SOURCES), 'gateway_inbound', 'eso_sync'])

export interface NotConfiguredSource {
  source: string
  environmentId: string | null
  environmentName: string | null
  staleAfterMs: number
}

/**
 * Catalog entries that have no health row. `globalSeen` holds source names with a
 * SourceHealth row; `envSeen` holds `${environmentId}:${source}` keys with an
 * EnvironmentSourceHealth row. Per-env sources are decided per environment.
 */
export function listNotConfigured(
  globalSeen: ReadonlySet<string>,
  envSeen: ReadonlySet<string>,
  environments: ReadonlyArray<{ id: string; name: string }>,
): NotConfiguredSource[] {
  const out: NotConfiguredSource[] = []
  for (const [source, staleAfterMs] of Object.entries(DCO_GLOBAL_SOURCES)) {
    if (!globalSeen.has(source)) out.push({ source, environmentId: null, environmentName: null, staleAfterMs })
  }
  for (const env of environments) {
    for (const [source, staleAfterMs] of Object.entries(DCO_ENV_SOURCES)) {
      if (!envSeen.has(`${env.id}:${source}`)) {
        out.push({ source, environmentId: env.id, environmentName: env.name, staleAfterMs })
      }
    }
  }
  return out
}

/** Readable names for ORION's own integration checks (slice 1d-c), which are not in the catalogs above; the sources route sends them as `label`. */
export const DCO_SOURCE_LABELS: Readonly<Record<string, string>> = {
  gateway_inbound: 'Gateway reachable',
  vault_reach: 'Vault reachable',
  eso_sync: 'Secret sync (ESO)',
  dispatcher_reach: 'Agent dispatcher reachable',
  gitea_reach: 'Gitea reachable',
  factory: 'Software factory (spec sync)', // a catalog source, named here too
}
