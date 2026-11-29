'use client'

import { useParams } from 'next/navigation'
import { HostPage } from '@/components/infrastructure/HostPage'

export default function InfrastructureHostPage() {
  return <HostPage id={useParams<{ id: string }>().id} />
}
