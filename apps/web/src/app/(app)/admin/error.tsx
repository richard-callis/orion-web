'use client'
import { useEffect } from 'react'
import { FaultPage } from '@/components/ui/FaultPage'

export default function AdminError({
  error,
  retry,
}: {
  error: Error & { digest?: string }
  retry: () => void
}) {
  useEffect(() => {
    console.error('[admin-error-boundary]', error)
  }, [error])

  return <FaultPage onRetry={retry} reference={error.digest} />
}
