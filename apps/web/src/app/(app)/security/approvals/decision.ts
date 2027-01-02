/** What the approvals page asks and sends when an admin decides an action. */
interface Row {
  tier: string
  actionType: string
  target: string
  environment: string | null
}

type Decision = 'approve' | 'deny'

/** Running an escalated action needs a second, explicit confirmation. */
export function needsConfirmation(row: Row, action: Decision): boolean {
  return row.tier === 'escalate' && action === 'approve'
}

export function escalationMessage({ actionType, target, environment }: Row, label: string): string {
  return `Run ${label} (${actionType}) on ${target}?\nEnvironment: ${environment ?? 'none'}`
}

export function decisionBody(row: Row, action: Decision, note: string) {
  const { actionType, target } = row
  return { action, note, ...(needsConfirmation(row, action) ? { confirm: { actionType, target } } : {}) }
}

/** A failure can be a JSON error body or a whole error page: show its message, cut short. */
export function failureText(text: string): string {
  try {
    const { error } = JSON.parse(text)
    if (typeof error === 'string') text = error
  } catch { /* plain text */ }
  return text.slice(0, 300)
}
