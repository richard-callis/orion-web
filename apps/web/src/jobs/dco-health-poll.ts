/** DCO health poll: expected containers and Vault seal state (src/lib/security/dco-health.ts). Each check fails alone. */
import { runContainerHealth, runVaultHealth } from '@/lib/security/dco-health'

export async function runDcoHealth(now = new Date()) {
  for (const [name, check] of [['containers', runContainerHealth], ['vault', runVaultHealth]] as const) {
    try { await check(now) } catch (e) { console.warn(`[dco-health] ${name} check failed: ${e instanceof Error ? e.message : String(e)}`) }
  }
}
