'use client'

/** One feature (SK-W11), read only: its steps, what happens now, and the text of the current step. */
import Link from 'next/link'
import { Check } from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useFeature, type FeatureDetail } from '@/hooks/useFeatures'
import { ApiError } from '@/lib/api'
import { safeLink, SafeMarkdown } from './SafeMarkdown'

const DOCS = ['spec', 'plan', 'tasks'] as const
const WORDS = { spec: 'description', plan: 'plan', tasks: 'task list' } as const
const STEPS = ['Description', 'Plan', 'Task list', 'Build', 'Done']
const CARD = 'rounded-lg border border-border-subtle bg-bg-card px-4 md:px-5 py-4'
const TONES = {
  needs: 'bg-needs-chip text-needs-text border-status-warning', run: 'bg-run-bg text-run-text border-accent',
  done: 'text-done border-done', failed: 'bg-red-500/20 text-red-400 border-red-400', muted: 'text-text-muted border-border-visible',
}

const started = (f: FeatureDetail) => f.slices.some(s => !['waiting', 'ready'].includes(s.state))
const progress = (f: FeatureDetail) => `${f.slices.filter(s => s.state === 'merged').length} of ${f.slices.length} steps done`

/** The status chip, its colour, and one line on what happens now or what the owner has to do. */
function summary(f: FeatureDetail): [string, keyof typeof TONES, string] {
  const wait = f.waitingForOwner
  if (f.status === 'done') return ['Done', 'done', 'Every step is merged.']
  if (f.status === 'paused') return ['Paused', 'muted', 'Nothing new starts for this feature while it is paused.']
  if (f.status === 'abandoned') return ['Dropped', 'muted', 'This feature was dropped.']
  if (f.status === 'superseded') return ['Replaced', 'muted', 'A newer feature replaced this one.']
  if (wait?.kind === 'blocked') return ['Needs you', 'needs', `Blocked: ${f.blockedReason ?? 'something is stuck until you look at it'}.`]
  if (wait?.kind === 'answer_questions') return ['Needs you', 'needs', 'Answer the open questions, marked in the description below.']
  if (wait?.kind === 'approve') return ['Needs you', 'needs', `The ${WORDS[wait.stage ?? 'spec']} waits for your approval.${f.documents?.changed ? ' It changed after you approved it.' : ''}`]
  if (wait?.kind === 'merge') return ['Needs you', 'needs', 'A pull request is ready for you to merge.']
  const invalid = DOCS.find(d => f.stages[d]?.state === 'invalid')
  if (invalid) return ['Error', 'failed', `Orion could not use the ${WORDS[invalid]}: it has mistakes.`]
  const changing = DOCS.find(d => f.stages[d]?.pending)
  if (changing) return ['Running', 'run', `Orion is updating the ${WORDS[changing]}.`]
  const writing = DOCS.find(d => f.stages[d]?.running)
  if (writing) return ['Running', 'run', `Orion is writing the ${WORDS[writing]}.`]
  if (started(f)) return ['In progress', 'run', `Orion is building it: ${progress(f)}.`]
  return ['Open', 'muted', 'Nothing is needed from you right now.']
}

/** The step the feature is at, 0 to 4; 5 when all are done. */
function current(f: FeatureDetail) {
  if (f.status === 'done') return STEPS.length
  if (started(f) || f.status === 'tasked') return 3
  const doc = f.waitingForOwner?.stage ?? DOCS.find(d => f.stages[d]?.running) ?? f.documents?.stage ?? DOCS.find(d => f.stages[d]?.state !== 'approved')
  return doc ? DOCS.indexOf(doc) : 3
}

export function FeaturePage({ id, gitOrigin }: { id: string; gitOrigin: string | null }) {
  const { data: f, error, mutate } = useFeature(id)
  const back = <Link href="/factory" className="inline-flex items-center min-h-11 md:min-h-0 text-text-muted hover:text-text-primary">Factory</Link>
  const shell = (children: React.ReactNode) => <div className="px-4 py-4 md:px-8 md:py-7"><div className="max-w-[1104px] mx-auto grid grid-cols-[minmax(0,1fr)] gap-4 md:gap-6">{children}</div></div>
  if (error instanceof ApiError && error.status === 404) return shell(<><nav>{back}</nav><EmptyState title="Unknown feature" description="There is no feature at this address." /></>)
  const failed = error && <ErrorBanner message={f ? 'Could not refresh; showing the last data.' : 'Could not load the feature.'} onRetry={() => void mutate()} retryLabel="Try again" className="items-center [&_button]:min-h-11" />
  if (!f) return shell(failed || <div role="status" aria-label="Loading" className={cn(CARD, 'h-40 motion-safe:animate-pulse')} />)

  const [chip, tone, line] = summary(f)
  const at = current(f)
  const link = safeLink(f.waitingForOwner?.url, gitOrigin)
  const doc = f.documents
  return shell(
    <>
      <nav aria-label="You are here" className="text-[13px] wrap-anywhere">{back}<span className="hidden md:inline text-text-secondary"> / {f.title}</span></nav>
      {failed}
      <header className="grid justify-items-start gap-1.5 min-w-0 wrap-anywhere">
        <span className={cn('rounded-sm px-2 py-0.5 text-xs font-medium', TONES[tone])}>{chip}</span>
        <h1 className="text-[21px] md:text-2xl font-semibold tracking-tight text-text-primary">{f.title}</h1>
        <p className="text-sm text-text-secondary">{line}</p>
        {link && <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center min-h-11 text-sm text-accent underline">Open pull request</a>}
      </header>
      <ol aria-label="Steps of this feature" className={cn(CARD, 'flex gap-1.5 md:gap-2.5')}>
        {STEPS.map((name, i) => {
          const state = i < at ? 'Done' : i > at ? 'Not started' : i === 3 && f.slices.length ? progress(f) : chip
          return (
            <li key={name} aria-current={i === at ? 'step' : undefined} className={cn('flex gap-2.5 min-w-0 md:flex-1', i === at && 'flex-1')}>
              <span className={cn('size-7 shrink-0 rounded-full border flex items-center justify-center font-mono text-xs', TONES[i < at ? 'done' : i === at ? tone : 'muted'])}>
                {i < at ? <Check size={14} aria-hidden="true" /> : i + 1}
              </span>
              <span className={cn('min-w-0 text-sm', i !== at && 'sr-only md:not-sr-only')}>
                <span className="block font-medium text-text-primary">{name}</span>
                <span className="block text-xs text-text-muted">{state}</span>
              </span>
            </li>
          )
        })}
      </ol>
      {f.documentsError && <p role="alert" className={cn(CARD, 'text-sm text-red-400')}>The text cannot be shown: {f.documentsError}.</p>}
      {!f.documentsError && !doc && <p className={cn(CARD, 'text-sm text-text-muted')}>Nothing has been written yet.</p>}
      {doc?.files.map((file, i) => (
        <section key={file.path} className={cn(CARD, 'min-w-0')}>
          <h2 className="mb-3 text-base font-semibold text-text-primary wrap-anywhere">{i ? file.path.split('/').slice(2).join('/') : `The ${WORDS[doc.stage]}`}</h2>
          {file.problem ? <p className="text-sm text-text-muted">{file.problem === 'missing' ? 'This file is missing.' : 'This file is too long to show here.'}</p>
            : file.path.endsWith('.md') ? <SafeMarkdown text={file.content ?? ''} gitOrigin={gitOrigin} />
              : <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-[13px] text-text-primary">{file.content}</pre>}
        </section>
      ))}
    </>,
  )
}
