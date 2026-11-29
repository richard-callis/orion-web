import { Suspense } from 'react'
import { InfrastructureTabs } from '@/components/infrastructure/InfrastructureTabs'

export default function InfrastructurePage() {
  return (
    <div className="space-y-4 p-4 lg:p-6">
      <Suspense><InfrastructureTabs /></Suspense>
    </div>
  )
}
