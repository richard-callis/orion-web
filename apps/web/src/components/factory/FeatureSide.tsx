/** The Feature page's build steps, and the cost, project and pull requests beside them (SK-W11). Read only. */
import { cn } from '@/components/ui/cn'
import type { FeatureDetail } from '@/hooks/useFeatures'
import { safeLink } from './SafeMarkdown'

export const CARD = 'rounded-lg border border-border-subtle bg-bg-card px-4 md:px-5 py-4'
export const TONES = {
  needs: 'bg-needs-chip text-needs-text border-status-warning', run: 'bg-run-bg text-run-text border-accent',
  done: 'text-done border-done', failed: 'bg-red-500/20 text-red-400 border-red-400', muted: 'text-text-muted border-border-visible',
}
const H2 = 'text-[15px] font-semibold text-text-primary'
const STATES: Record<string, [string, keyof typeof TONES]> = {
  waiting: ['Waiting', 'muted'], ready: ['Ready', 'muted'], requested: ['Requested', 'muted'], running: ['In progress', 'muted'],
  in_review: ['In review', 'muted'], merged: ['Done', 'done'], blocked: ['Blocked', 'needs'], skipped: ['Skipped', 'muted'],
}
const list = new Intl.ListFormat('en')

export function BuildSteps({ f }: { f: FeatureDetail }) {
  return (
    <section aria-labelledby="build" className={cn(CARD, 'min-w-0 wrap-anywhere')}>
      <h2 id="build" className={H2}>Build steps</h2>
      {!f.slices.length ? <p className="mt-2 text-sm text-text-muted">No steps yet.</p> : (
        <ol>
          {f.slices.map(s => {
            const merge = f.waitingForOwner?.kind === 'merge' && !!s.prUrl && f.waitingForOwner.url === s.prUrl
            const waits = s.state !== 'waiting' ? [] : s.dependsOn.map(key => f.slices.find(o => o.key === key))
              .filter(o => o?.state !== 'merged').map(o => !o ? 'a step that is not listed' : o.state === 'skipped' ? `${o.title} (skipped)` : o.title)
            // Nothing sets a step to ready: a waiting one with nothing left to wait for is ready.
            const [state, tone] = merge ? ['Needs you', 'needs'] as const : s.running ? ['Running', 'run'] as const : STATES[s.state === 'waiting' && !waits.length ? 'ready' : s.state] ?? ['Open', 'muted']
            const idle = s.state === 'blocked' && !merge && f.waitingForOwner?.kind !== 'blocked' // nothing is needed from the owner
            return (
              <li key={s.key} className="mt-3 flex items-start justify-between gap-3 border-t border-border-subtle pt-3">
                <div className="min-w-0">
                  <span className="block text-sm text-text-primary">{s.title}</span>
                  {waits.length > 0 && <span className="block text-[13px] text-text-muted">Waits for {list.format([...new Set(waits)])}</span>}
                </div>
                <span className={cn('shrink-0 rounded-sm px-2 py-0.5 text-xs font-medium', TONES[idle ? 'muted' : tone])}>{state}</span>
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

const usd = (amount: number) => amount > 0 && amount < 0.005 ? 'less than $0.01' : `$${amount.toFixed(2)}`
const DOC_NAMES = [['spec', 'Description'], ['plan', 'Plan'], ['tasks', 'Task list']] as const
const ROW = 'flex justify-between gap-4 border-t border-border-subtle py-2.5 text-sm'

export function CostCard({ f, gitOrigin }: { f: FeatureDetail; gitOrigin: string | null }) {
  const cap = f.capUsd, spent = f.spendUsd || null // a missing cost is stored as 0, so 0 is unknown
  const cents = Math.round((spent ?? 0) * 100), limit = Math.round(cap * 100) // compared as shown
  const over = cents > limit, reached = spent !== null && cents === limit
  const prs = new Map<string, string>() // address to name: the documents' first, then the steps', each once
  for (const [url, name] of [...DOC_NAMES.map(([doc, name]) => [f.stages[doc]?.prUrl, name] as const), ...f.slices.map(s => [s.prUrl, s.title] as const)])
    if (url && !prs.has(url)) prs.set(url, name)
  return (
    <section aria-labelledby="cost" className={cn(CARD, 'min-w-0 wrap-anywhere')}>
      <h2 id="cost" className={H2}>Cost</h2>
      {spent === null ? <p className="my-2.5 text-[13px] text-text-secondary">No cost recorded. The limit for this feature is ${cap}.</p> : (
        <>
          <p className="my-2.5 flex flex-wrap items-baseline gap-2 text-[13px] text-text-secondary">
            <span className={cn('font-mono text-2xl font-semibold', over ? 'text-red-400' : 'text-text-primary')}>{usd(spent)}</span>of the ${cap} limit for this feature
          </p>
          <div role="img" aria-label={`${usd(spent)} of $${cap}`} className="h-2 overflow-hidden rounded-lg bg-border-visible">
            <div className={cn('h-2 rounded-lg', over ? 'bg-status-error' : reached ? 'bg-status-warning' : 'bg-accent')} style={{ width: `${Math.min(100, (spent / cap) * 100)}%` }} />
          </div>
          {(over || reached) && <p className={cn('mt-2 text-[13px]', over ? 'text-red-400' : 'text-needs-text')}>{over ? 'Over the limit.' : 'The limit is reached.'}</p>}
        </>
      )}
      <dl className="mt-3">
        <div className={ROW}><dt className="shrink-0 text-text-muted">Project</dt><dd className="min-w-0 text-right font-mono text-[13px] text-text-primary">{f.repo}</dd></div>
        <div className={cn(ROW, 'flex-col gap-1')}>
          <dt className="text-text-muted">Pull requests</dt>
          <dd className="text-text-secondary">
            {!prs.size ? 'None yet.' : (
              <ul>
                {[...prs].map(([url, name]) => {
                  const href = safeLink(url, gitOrigin)
                  return (
                    <li key={url}>
                      {href ? <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open pull request: ${name} (opens in a new tab)`} className="inline-flex min-h-11 items-center text-accent underline">{name}</a>
                        : <span className="block py-1">{name}: {url}</span>}
                    </li>
                  )
                })}
              </ul>
            )}
          </dd>
        </div>
      </dl>
    </section>
  )
}
