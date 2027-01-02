import { redirect } from 'next/navigation'
import { FactoryOverview } from '@/components/factory/FactoryOverview'
import { requireAdmin } from '@/lib/auth'
import { getSetting } from '@/lib/settings-registry'
import { gitOrigin } from '@/lib/specs/git-origin'

export const dynamic = 'force-dynamic'

export default async function Page() {
  try { await requireAdmin() } catch { redirect('/') }
  const [enabled, origin] = await Promise.all([getSetting<boolean>('factory.enabled').catch(() => null), gitOrigin()])
  return <FactoryOverview factoryOff={enabled === false} gitOrigin={origin} />
}
