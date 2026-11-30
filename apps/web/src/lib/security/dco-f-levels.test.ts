import { describe, it, expect, beforeEach, vi } from 'vitest'

const h = vi.hoisted(() => ({ value: undefined as unknown, throws: true }))
vi.mock('@/lib/settings-registry', () => ({ getSetting: async () => { if (h.throws) throw new Error('Unknown setting alerting.severityBands'); return h.value } }))
import { fSeverity, DEFAULT_BANDS } from './dco-f-levels'

beforeEach(() => { h.throws = true; h.value = undefined })

describe('fSeverity', () => {
  it('uses the documented defaults while alerting.severityBands is not seeded', async () => {
    expect([await fSeverity('warn'), await fSeverity('high'), await fSeverity('critical')]).toEqual([40, 60, 80])
    expect(DEFAULT_BANDS).toEqual({ critical: 80, high: 60, medium: 40 })
  })
  it('writes the lower bound of the band the key defines', async () => {
    h.throws = false; h.value = { critical: 90, high: 70, medium: 50, low: 25 }
    expect([await fSeverity('warn'), await fSeverity('high'), await fSeverity('critical')]).toEqual([50, 70, 90])
  })
  it('falls back per band when the value is invalid or incomplete', async () => {
    h.throws = false; h.value = { high: 70, medium: 'x', critical: 120 }
    expect([await fSeverity('warn'), await fSeverity('high'), await fSeverity('critical')]).toEqual([40, 70, 80])
    h.value = null
    expect(await fSeverity('high')).toBe(60)
  })
})
