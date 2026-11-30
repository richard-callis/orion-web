/**
 * DCO-F levels → `SecurityEvent.severity` (docs/design/discord-integration.md §1.4, "Levels and severity"). A DCO-F rule
 * names a level; the integer written is the lower bound of that level's band, read through `alerting.severityBands` at raise time.
 * Shared by every DCO-F rule (F2 to F4).
 *
 * Expected shape of the setting: an object of band lower bounds by band name, e.g. {"critical":80,"high":60,"medium":40,"low":20}
 * (Info is everything below Low). Until slice D1 seeds the key, or when its value is not of that shape, the defaults below apply.
 */
import { getSetting } from '@/lib/settings-registry'

export type FLevel = 'warn' | 'high' | 'critical'
export type Band = 'critical' | 'high' | 'medium'

/** Fallback when `alerting.severityBands` is not seeded or invalid: the SOC metrics route's bands (design §10.1). */
export const DEFAULT_BANDS: Readonly<Record<Band, number>> = { critical: 80, high: 60, medium: 40 }
const BAND_OF: Record<FLevel, Band> = { warn: 'medium', high: 'high', critical: 'critical' }

const bound = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null)

/** The severity a rule writes for a level. `getSetting` throws for a key the registry does not know yet (before D1): that is the fallback case. */
export async function fSeverity(level: FLevel): Promise<number> {
  const band = BAND_OF[level]
  try {
    const v = (await getSetting<Record<string, unknown>>('alerting.severityBands', { cached: false }))?.[band]
    return bound(v) ?? DEFAULT_BANDS[band]
  } catch { return DEFAULT_BANDS[band] }
}
