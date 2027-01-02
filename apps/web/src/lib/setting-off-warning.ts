/** The warning the settings form shows while a bool is, or is about to be, false. Client-safe: no imports. */
export const offWarningFor = (r: { value: unknown; offWarning?: string }, draft?: string) =>
  (draft ?? JSON.stringify(r.value)).trim() === 'false' ? r.offWarning : undefined
