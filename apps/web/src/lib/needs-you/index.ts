import { scrubSecrets } from '@/lib/redact'
import { factoryItems, pausedTaskItems, securityItems, toolItems, toolRequestItems, type Caller, type Item, type Kind } from './sources'

/** The page size of the response (context/api-routes.md), not a behaviour to tune. */
const LIMIT = 50

/** Stored text is plain data: one line, no secrets, bounded. */
function plain(text: string, max: number) {
  const line = scrubSecrets(text).text.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** `isAdmin`: the caller passes requireAdmin. The sources whose routes need it are not read otherwise. */
export async function needsYou(caller: Caller, isAdmin: boolean) {
  const readers: [Kind, () => Promise<Item[]>][] = [
    ['plan', () => pausedTaskItems('plan', caller)],
    ['limit', () => pausedTaskItems('limit', caller)],
  ]
  if (isAdmin) readers.push(['security', securityItems], ['factory', factoryItems], ['tool', toolItems], ['tool_request', () => toolRequestItems(caller)])

  const failed: Kind[] = []
  const found = await Promise.all(readers.map(([kind, read]) => read().catch(error => {
    console.error(`[needs-you] could not read ${kind}:`, error)
    failed.push(kind)
    return [] as Item[]
  })))
  const all = found.flat().sort((a, b) =>
    Number(b.kind === 'security') - Number(a.kind === 'security') || a.since.getTime() - b.since.getTime() || a.id.localeCompare(b.id))
  return {
    items: all.slice(0, LIMIT).map(i => ({ ...i, title: plain(i.title, 120), detail: plain(i.detail, 200) })),
    total: all.length,
    failed,
  }
}
