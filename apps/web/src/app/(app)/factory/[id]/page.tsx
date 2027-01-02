import { redirect } from 'next/navigation'
import { FeaturePage } from '@/components/factory/FeaturePage'
import { requireAdmin } from '@/lib/auth'
import { gitOrigin } from '@/lib/specs/git-origin'

export const dynamic = 'force-dynamic'

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  try { await requireAdmin() } catch { redirect('/') }
  return <FeaturePage id={(await params).id} gitOrigin={await gitOrigin()} />
}
