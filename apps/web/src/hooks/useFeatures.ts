'use client'

import { useSession } from 'next-auth/react'
import useSWR from 'swr'
import type { WaitingForOwner } from '@/lib/specs/waiting'

export interface Feature {
  id: string
  title: string
  repo: string
  status: string
  stages: Record<'spec' | 'plan' | 'tasks', string | null>
  runningStage: 'spec' | 'plan' | 'tasks' | null
  slices: { merged: number; running: number; total: number }
  spendUsd: number | null
  prLinks: { from: string; url: string }[]
  waitingForOwner: WaitingForOwner
}

/** The factory's open features (GET /api/specs, admin only); one shared, visibility-aware poll. */
export function useFeatures(enabled = true) {
  return useSWR<{ specs: Feature[]; total: number }>(enabled ? '/api/specs' : null, { refreshInterval: 30_000 })
}

type Doc = 'spec' | 'plan' | 'tasks'
/** What the Feature page reads of GET /api/specs/[id]. */
export interface FeatureDetail {
  title: string
  repo: string
  status: string
  blockedReason: string | null
  waitingForOwner: WaitingForOwner
  stages: Record<Doc, { state: string; running: boolean; pending: boolean; prUrl: string | null } | null>
  slices: { key: string; title: string; state: string; running: boolean; dependsOn: string[]; prUrl: string | null }[]
  spendUsd: number | null // null: no cost is recorded
  capUsd: number
  documents: {
    stage: Doc
    changed: boolean
    files: { path: string; sha: string | null; content: string | null; problem: 'missing' | 'not_shown' | null }[]
    questions: { line: number; question: string }[] | null
    errors: string[]
  } | null
  documentsError: string | null
}

export function useFeature(id: string) {
  return useSWR<FeatureDetail>(`/api/specs/${encodeURIComponent(id)}`, { refreshInterval: 30_000 })
}

/** For the menus: whether to show Factory, and how many features need the owner. */
export function useFactoryNav() {
  const { data: session, status } = useSession()
  const isAdmin = session?.user?.role === 'admin'
  const { data } = useFeatures(isAdmin)
  return { isAdmin, loading: status === 'loading', waiting: data?.specs.filter(f => f.waitingForOwner).length ?? 0 }
}
