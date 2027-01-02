'use client'

/** The Factory overview (SK-W11): what needs the owner, what runs now, and the open features. Read only. */
import Link from 'next/link'
import { Badge } from '@/components/ui/Badge'
import { buttonVariants } from '@/components/ui/Button'
import { cn } from '@/components/ui/cn'
import { EmptyState } from '@/components/ui/EmptyState'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useFeatures, type Feature } from '@/hooks/useFeatures'
import { safeLink } from './SafeMarkdown'

const DOCS = { spec: 'description', plan: 'plan', tasks: 'task list' } as const
export const STATUS: Record<string, string> = { requested: 'Requested', draft: 'Being planned', clarified: 'Being planned', planned: 'Being planned', tasked: 'Ready to build', 'in progress': 'In progress' }
const CARD = 'rounded-lg border border-border-subtle bg-bg-card overflow-hidden'
const H2 = 'text-[15px] font-semibold text-text-primary'
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] @2xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1.1fr)_120px_104px] items-center gap-x-5 gap-y-2.5 px-4 md:px-5 py-3.5 border-t first:border-t-0 border-border-subtle'
const PROGRESS_CELL = 'order-2 col-span-2 @2xl:order-none @2xl:col-span-1'
const SPENT_CELL = 'order-3 col-span-2 @2xl:order-none @2xl:col-span-1'
const STATUS_CELL = 'order-1 @2xl:order-none justify-self-end'

/** One waiting feature in plain words, with a link only where a stored pull request leads to it. */
function ask({ title, waitingForOwner: w }: Feature) {
  if (w?.kind === 'approve') {
    const doc = DOCS[w.stage ?? 'spec']
    return { title: `Approve the ${doc} for ${title}`, waits: 'this feature waits until you approve', button: `Read the ${doc}`, url: w.url }
  }
  if (w?.kind === 'merge') return { title: `Merge a pull request for ${title}`, waits: 'this pull request is ready to merge', button: 'Open pull request', url: w.url }
  if (w?.kind === 'answer_questions') return { title: `Answer questions about ${title}`, waits: 'this feature waits until you answer' }
  return { title: `${title} is blocked`, waits: 'something is stuck until you look at it', button: 'Open pull request', url: w?.url }
}

function NeedsYou({ features, gitOrigin }: { features: Feature[]; gitOrigin: string | null }) {
  const waiting = features.filter(f => f.waitingForOwner)
  if (!waiting.length) return <section className={cn(CARD, 'px-4 md:px-5 py-4')}><h2 className={H2}>Nothing needs you</h2></section>
  return (
    <section className={cn(CARD, '@container border-needs-border')}>
      <h2 className="flex items-center gap-3 px-4 md:px-5 py-4 bg-needs-bg text-xl font-semibold text-text-primary">
        <span className="min-w-10 h-10 px-2 rounded-lg bg-status-warning text-on-needs font-mono text-[22px] font-bold flex items-center justify-center">{waiting.length}</span>
        {waiting.length === 1 ? 'thing needs you' : 'things need you'}
      </h2>
      <ul>
        {waiting.map(feature => {
          const item = ask(feature)
          const href = safeLink(item.url, gitOrigin)
          return (
            <li key={feature.id} className="flex flex-col items-stretch gap-3 @lg:flex-row @lg:items-center px-4 md:px-5 py-3.5 border-t border-border-subtle">
              <div className="@lg:flex-1 min-w-0 wrap-break-word">
                <Link href={`/factory/${feature.id}`} className="inline-block min-h-11 md:min-h-0 text-[15px] font-semibold text-text-primary hover:underline">{item.title}</Link>
                <div className="mt-0.5 text-[13px] text-text-secondary">{feature.repo} · {item.waits}</div>
              </div>
              {href && (
                <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${item.button}: ${feature.title} (opens in a new tab)`} className={cn(buttonVariants({ size: 'md' }), 'min-h-11 md:min-w-[104px] shrink-0 font-semibold text-on-accent')}>
                  {item.button}
                </a>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** What the factory is doing for a feature right now, or null. */
function running({ runningStage, slices }: Feature) {
  if (runningStage) return `writing the ${DOCS[runningStage]}`
  return slices.running ? `writing code, ${slices.running} ${slices.running === 1 ? 'step' : 'steps'}` : null
}

function RunningNow({ features }: { features: Feature[] }) {
  const busy = features.filter(running)
  return (
    <section className={cn(CARD, 'px-4 py-4')}>
      <h2 className={cn(H2, 'flex justify-between')}>Running now <span className="font-mono text-[13px] font-normal text-text-muted">{busy.length}</span></h2>
      {!busy.length && <p className="mt-2 text-[13px] text-text-muted">Nothing is running right now</p>}
      <ul>
        {busy.map(f => (
          <li key={f.id} className="flex gap-2.5 mt-2.5 pt-2.5 border-t border-border-subtle">
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-accent motion-safe:animate-pulse" />
            <div className="min-w-0 wrap-break-word">
              <div className="text-sm font-medium text-text-primary">{f.title}</div>
              <div className="text-[13px] text-text-muted">{f.repo} · {running(f)}</div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function FeatureRow({ feature: f }: { feature: Feature }) {
  const { merged, total, running: active } = f.slices
  const done = total ? `${merged} of ${total} steps done` : 'No steps yet'
  const invalid = Object.values(f.stages).includes('invalid')
  const [label, tone] = f.waitingForOwner ? ['Needs you', 'bg-needs-chip text-needs-text']
    : invalid ? ['Error', '']
    : f.status === 'paused' ? ['Paused', 'text-text-muted']
    : running(f) ? ['Running', 'bg-run-bg text-run-text']
    : [STATUS[f.status] ?? 'Open', 'text-text-muted']
  return (
    <li className={cn(ROW, 'relative hover:bg-bg-raised')}>
      <div className="min-w-0 wrap-break-word">
        <Link href={`/factory/${f.id}`} className="block text-[15px] font-semibold text-text-primary after:absolute after:inset-0">{f.title}</Link>
        <div className="text-[13px] text-text-secondary">{f.repo}</div>
      </div>
      <div className={cn(PROGRESS_CELL, 'grid gap-1.5')}>
        <span className="text-[13px] text-text-secondary">{done}</span>
        <div aria-hidden="true" className="flex gap-[3px]">
          {Array.from({ length: total }, (_, i) => (
            <span key={i} className={cn('flex-1 h-1.5 rounded-xs', i < merged ? 'bg-done' : i < merged + active ? 'bg-accent motion-safe:animate-pulse' : 'bg-border-visible')} />
          ))}
        </div>
      </div>
      <div className={cn(SPENT_CELL, 'text-[13px] text-text-secondary')}>
        {f.spendUsd === null ? 'No cost recorded' : <><span className="font-mono text-text-primary">${f.spendUsd.toFixed(2)}</span> spent</>}
      </div>
      <Badge tone={label === 'Error' ? 'red' : 'muted'} className={cn(STATUS_CELL, 'whitespace-nowrap', tone)}>{label}</Badge>
    </li>
  )
}

const Bar = ({ className }: { className: string }) => <div className={cn('h-3 max-w-full rounded-xs bg-border-visible', className)} />

const Skeleton = () => (
  <div role="status" aria-label="Loading" className={cn(CARD, '@container')}>
    {[0, 1, 2].map(i => (
      <div key={i} className={cn(ROW, 'skeleton-row motion-safe:animate-pulse')}>
        <div className="grid gap-2"><Bar className="w-40" /><Bar className="w-24" /></div>
        <div className={cn(PROGRESS_CELL, 'grid gap-2')}><Bar className="w-28" /><Bar className="h-1.5 w-full" /></div>
        <Bar className={cn(SPENT_CELL, 'w-20')} />
        <Bar className={cn(STATUS_CELL, 'h-5 w-20')} />
      </div>
    ))}
  </div>
)

export function FactoryOverview({ factoryOff, gitOrigin }: { factoryOff: boolean; gitOrigin: string | null }) {
  const { data, error, isLoading, mutate } = useFeatures()
  const features = data?.specs ?? []
  return (
    <div className="px-4 py-4 md:px-8 md:py-7">
      <div className="max-w-[1104px] mx-auto grid gap-4 md:gap-6">
        <h1 className="text-[21px] md:text-2xl font-semibold tracking-tight text-text-primary">Factory</h1>
        {error && <ErrorBanner message={data ? 'Could not refresh; showing the last data.' : 'Could not load the factory.'} onRetry={() => void mutate()} retryLabel="Try again" className="items-center [&_button]:min-h-11" />}
        {!data && isLoading && <Skeleton />}
        {data && !features.length && <EmptyState title="Nothing is being built yet" description={factoryOff ? 'The factory is off.' : undefined} />}
        {features.length > 0 && (
          // Source order is the phone order; on a wide screen the side column moves to the right.
          <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_336px] lg:grid-rows-[auto_1fr] items-start gap-4 lg:gap-6">
            <NeedsYou features={features} gitOrigin={gitOrigin} />
            <div className="lg:col-start-2 lg:row-start-1 lg:row-span-2"><RunningNow features={features} /></div>
            <section className="@container grid gap-2.5">
              <h2 className={H2}>Features</h2>
              <ul className={CARD}>{features.map(f => <FeatureRow key={f.id} feature={f} />)}</ul>
              {data!.total > features.length && <p className="text-xs text-text-muted">Showing {features.length} of {data!.total} features</p>}
            </section>
          </div>
        )}
      </div>
    </div>
  )
}
