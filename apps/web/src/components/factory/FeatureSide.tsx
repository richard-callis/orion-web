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
      {!f.slices.length && <p className="mt-2 text-sm text-text-muted">No steps yet.</p>}
      <ol>
        {f.slices.map(s => {
          const merge = f.waitingForOwner?.kind === 'merge' && !!s.prUrl && f.waitingForOwner.url === s.prUrl
          const [state, tone] = merge ? ['Needs you', 'needs'] as const : s.running ? ['Running', 'run'] as const : STATES[s.state] ?? ['Open', 'muted']
          const waits = s.state !== 'waiting' ? [] : s.dependsOn.map(key => f.slices.find(o => o.key === key))
            .filter(o => o?.state !== 'merged').map(o => !o ? 'a step that is not listed' : o.state === 'skipped' ? `${o.title} (skipped)` : o.title)
          return (
            <li key={s.key} className="mt-3 flex items-start justify-between gap-3 border-t border-border-subtle pt-3">
              <div className="min-w-0">
                <span className="block text-sm text-text-primary">{s.title}</span>
                {waits.length > 0 && <span className="block text-[13px] text-text-muted">Waits for {list.format(waits)}</span>}
              </div>
              <span className={cn('shrink-0 rounded-sm px-2 py-0.5 text-xs font-medium', TONES[tone])}>{state}</span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

const usd = (amount: number) => `$${amount.toFixed(2)}`
const ROW = 'flex justify-between gap-4 border-t border-border-subtle py-2.5 text-sm'

export function CostCard({ f, gitOrigin }: { f: FeatureDetail; gitOrigin: string | null }) {
  const { spendUsd: spent, capUsd: cap } = f
  const over = spent !== null && spent > cap, reached = spent === cap
  const prs = f.slices.filter(s => s.prUrl)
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
            {!prs.length && 'None yet.'}
            <ul>
              {prs.map(s => {
                const href = safeLink(s.prUrl!, gitOrigin)
                return (
                  <li key={s.key}>
                    {href ? <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`Open pull request: ${s.title} (opens in a new tab)`} className="inline-flex min-h-11 items-center text-accent underline">{s.title}</a>
                      : <span className="block py-1">{s.title}: {s.prUrl}</span>}
                  </li>
                )
              })}
            </ul>
          </dd>
        </div>
      </dl>
    </section>
  )
}
