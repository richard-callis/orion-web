import { describe, it, expect } from 'vitest'
import { offWarningFor } from './setting-off-warning'

describe('the settings form off warning', () => {
  const offWarning = 'nothing is recorded'

  it.each([
    ['stored true, no draft', true, undefined, undefined],
    ['draft false', true, 'false', offWarning],
    ['draft false with spaces', true, ' false ', offWarning],
    ['stored false, no draft', false, undefined, offWarning],
    ['stored false, draft true', false, 'true', undefined],
  ])('%s', (_name, value, draft, expected) => {
    expect(offWarningFor({ value, offWarning }, draft)).toBe(expected)
  })

  it('gives none for a setting without a warning', () => {
    expect(offWarningFor({ value: false })).toBeUndefined()
  })
})
