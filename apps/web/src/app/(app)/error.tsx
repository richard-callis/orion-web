'use client'
import { useEffect } from 'react'
import { FaultPage } from '@/components/ui/FaultPage'

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error('[app-error-boundary]', error)
  }, [error])

  return <FaultPage onRetry={reset} reference={error.digest} />
}
