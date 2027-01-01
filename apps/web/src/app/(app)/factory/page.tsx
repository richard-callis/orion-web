import { redirect } from 'next/navigation'
import { FactoryOverview } from '@/components/factory/FactoryOverview'
import { requireAdmin } from '@/lib/auth'
import { getGitProvider } from '@/lib/git-provider'
import { getSetting } from '@/lib/settings-registry'

export const dynamic = 'force-dynamic'

export default async function Page() {
  try { await requireAdmin() } catch { redirect('/') }
  // Pull request links open only on the configured git host (spec-driven-factory.md §3.2).
  const [enabled, gitOrigin] = await Promise.all([
    getSetting<boolean>('factory.enabled').catch(() => null),
    getGitProvider().then(p => new URL(p.getPRUrl('o', 'r', 1)).origin).catch(() => null),
  ])
  return <FactoryOverview factoryOff={enabled === false} gitOrigin={gitOrigin} />
}
