'use client'

/** Costs: what was spent on AI models, by whom, per day and by model. Read only. */
import { useState } from 'react'
import Link from 'next/link'
import { RefreshCw } from 'lucide-react'
import { useSession } from 'next-auth/react'
import useSWR from 'swr'
import { cn } from '@/components/ui/cn'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { focusRing } from '@/components/ui/screen'
import { swrFetcher } from '@/lib/api'
import { PERIODS, money, usd, type CostSummary, type Line, type Period } from '@/lib/costs'

const CARD = 'rounded-lg border border-border-subtle bg-bg-card px-4 md:px-5 py-4'
const H2 = 'text-[15px] font-semibold text-text-primary'
const COLS = '@2xl:grid @2xl:grid-cols-[minmax(0,1.5fr)_70px_90px_160px_90px] @2xl:gap-4 px-4 md:px-5'
const LABEL = 'text-text-muted @2xl:sr-only'
const HEADLINE: Record<Period, string> = { month: 'this month', 'last-month': 'last month', '7d': 'in the last 7 days', '30d': 'in the last 30 days', '90d': 'in the last 90 days' }

const count = (n: number) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n)
const tokens = (l: Line) => `${count(l.input + l.output)} tokens`
const tasks = (n: number) => `${n} ${n === 1 ? 'task' : 'tasks'}`

function Spender({ w, admin }: { w: CostSummary['who'][number]; admin: boolean }) {
  const peak = Math.max(...w.last7, 1)
  return (
    <li className={cn(COLS, 'flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle py-3 text-[13px] text-text-secondary')}>
      <div className="w-full min-w-0 wrap-anywhere">{w.coding && admin ? <Link href="/factory" className={cn('-my-3 inline-block py-3 text-sm font-medium text-text-primary', focusRing)}>{w.name}</Link> : <span className="block text-sm font-medium text-text-primary">{w.name}</span>}
        {w.note && <span className="block text-text-muted">{w.note}</span>}
        <span className="block text-text-muted">{tokens(w)} ({count(w.input)} in, {count(w.output)} out){w.tasks > 0 && ` · ${tasks(w.tasks)}`}</span>
      </div>
      <div className="@2xl:text-right"><span className={LABEL}>Recorded uses: </span>{w.coding ? '–' : w.runs}</div>
      <div className="font-mono text-text-primary @2xl:text-right"><span className={cn(LABEL, 'font-sans')}>Spent: </span>{money(w)}
        {w.equivalent > 0 && <span className="block text-xs text-text-muted">{usd(w.equivalent)} cloud equivalent</span>}
      </div>
      <div className="w-full min-w-0 @2xl:w-auto">
        {w.budgets && <span className={LABEL}>Budget: </span>}{w.budgets?.length === 0 && <span className="text-text-muted">No budget</span>}
        {w.budgets?.map(b => (<div key={b.when} className="mb-1">
            {w.coding && `Counts against ${w.bookedTo}: `}{count(b.used)} of {count(b.limit)} tokens {b.when}{b.sharesBudget && ', coding agents included'}
            <div aria-hidden="true" className="mt-1 h-1.5 overflow-hidden rounded-full bg-border-visible"><div className={cn('h-full', b.used >= b.limit ? 'bg-status-warning' : 'bg-accent')} style={{ width: `${b.limit ? Math.min(100, b.used / b.limit * 100) : 100}%` }} /></div>
          </div>
        ))}</div>
      <div className="flex items-end gap-2 @2xl:flex-col">
        <span aria-hidden="true" className="text-text-muted @2xl:hidden">Last 7 days:</span>
        <div role="img" aria-label={`Tokens per day, last 7 days: ${w.last7.map(count).join(', ')}`} className="flex h-5 w-16 items-end gap-px">
          {w.last7.map((v, i) => <div key={i} className="flex-1 bg-accent/60" style={{ height: `${v ? Math.max(10, v / peak * 100) : 0}%` }} />)}</div>
        {w.budgets?.some(b => b.used >= b.limit) && <span className="rounded-sm bg-needs-chip px-2 py-0.5 text-xs font-medium text-needs-text">{w.coding ? `${w.bookedTo}'s budget reached` : 'Budget reached'}</span>}
      </div>
    </li>
  )
}

function PerDay({ days }: { days: CostSummary['days'] }) {
  // Dollar bars would understate a day with unpriced usage, so then the bars are tokens.
  const dollars = days.every(d => !d.unpriced && !d.equivalent) && days.some(d => d.usd > 0)
  const value = (d: Line) => dollars ? d.usd : d.input + d.output
  const show = (v: number) => dollars ? usd(v) : `${count(v)} tokens`
  const max = Math.max(...days.map(value)), top = days.find(d => value(d) === max)
  return (
    <section className={CARD}><h2 className={cn(H2, 'flex flex-wrap justify-between gap-x-3')}>{dollars ? 'Spent per day' : 'Tokens per day'} <span className="text-right text-[13px] font-normal text-text-muted">last 14 days{max > 0 && `, highest ${show(max)} on ${top?.date.slice(5)}`}</span></h2>
      {max === 0 ? <p className="mt-3.5 text-sm text-text-muted">No usage in the last 14 days.</p> : <div role="img" aria-label={`${dollars ? 'Spend' : 'Tokens'} per day for the last 14 days; the highest was ${show(max)}`} className="mt-3.5 flex h-[120px] items-end gap-1.5 border-b border-border-visible">
        {days.map((d, i) => <div key={d.date} className={cn('flex-1 rounded-t-sm', i === 13 ? 'bg-run-text' : 'bg-accent/75')} style={{ height: `${value(d) ? Math.max(2, value(d) / max * 100) : 0}%` }} />)}</div>}
      <div className="mt-1.5 flex justify-between gap-3 text-xs text-text-muted"><span>{days[0].date.slice(5)}</span><span>today {show(value(days[13]))}</span></div>
      <details className="text-[13px]"><summary className={cn('min-h-11 cursor-pointer content-center text-accent', focusRing)}>Show as a table</summary>
        <table className="w-full text-right text-text-secondary [&_td]:pl-2 [&_th]:pl-2 [&_th:first-child]:pl-0 [&_td]:whitespace-nowrap [&_tbody_th]:whitespace-nowrap"><caption className="sr-only">Per day, in UTC</caption>
          <thead><tr><th scope="col" className="text-left">Day</th><th scope="col">Spent</th><th scope="col">Tokens</th><th scope="col">Cloud equivalent</th></tr></thead>
          <tbody>{days.map(d => <tr key={d.date}><th scope="row" className="text-left font-normal">{d.date.slice(5)}</th><td>{money(d)}</td><td>{count(d.input + d.output)}</td><td>{d.equivalent ? usd(d.equivalent) : '–'}</td></tr>)}</tbody></table>
      </details>
    </section>
  )
}

function Costs({ data, admin }: { data: CostSummary; admin: boolean }) {
  const { total, who, models, period } = data
  return (
    <>
      <section aria-live="polite" aria-atomic="true" className={CARD}><h2 className="text-[13px] text-text-secondary">Spent {HEADLINE[period]}</h2>
        <p className="font-mono text-[32px] font-semibold leading-tight text-text-primary">{money(total)}</p>
        <p className="text-[13px] text-text-secondary">{tokens(total)} ({count(total.input)} in, {count(total.output)} out) · {tasks(total.tasks)}. {total.usd > 0 && 'An estimate from model prices, not a bill. '}Chats with Orion itself are not recorded, so they are not counted.</p>
        {total.unpriced > 0 && !data.pricesMissing && <p className="text-[13px] text-text-secondary">{count(total.unpriced)} tokens have no price{models.some(m => m.configured && m.unpriced > 0) ? <>. {admin ? <Link href="/admin/models" className={cn('inline-flex min-h-11 items-center text-accent underline', focusRing)}>Set model prices</Link> : 'Set model prices'}</> : ': coding agents, Claude sign-in, failed runs, built-in Gemini models, and models that are not listed under Models or share a name are not priced.'}</p>}
      </section>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:gap-6"><section aria-labelledby="who" className="min-w-0 flex-1">
          <div className="flex min-h-11 items-center"><h2 id="who" className={H2}>Who spent it</h2></div>
          <div className="@container overflow-hidden rounded-lg border border-border-subtle bg-bg-card">{!who.length ? <p className="px-5 py-4 text-sm text-text-muted">No usage was recorded {HEADLINE[period]}. Usage appears here once agents start working.</p> : <>
                <div aria-hidden="true" className={cn(COLS, 'hidden py-2.5 text-xs font-semibold text-text-muted')}><span>Who</span><span className="text-right">Model use</span><span className="text-right">Spent</span><span>Budget</span><span>Last 7 days</span></div>
                <ul>{who.map(w => <Spender key={w.key} w={w} admin={admin} />)}</ul>
            </>}</div>
        </section>
        <div className="flex flex-col gap-4 lg:w-[340px] lg:shrink-0"><PerDay days={data.days} />
          {models.length > 0 && (
            <section className={CARD}>
              <h2 className={H2}>By model</h2><dl className="mt-2">{models.map(m => (
                  <div key={m.key} className="flex justify-between gap-4 border-t border-border-subtle py-2.5 text-sm first:border-t-0">
                    <dt className="min-w-0 text-text-muted wrap-anywhere">{m.name}{m.selfHosted && ' (self-hosted)'}<span className="block text-xs">{tokens(m)} ({count(m.input)} in, {count(m.output)} out)</span></dt>
                    <dd className="text-right font-mono text-[13px] text-text-primary">{money(m)}{m.equivalent > 0 && <span className="block text-xs text-text-muted">{usd(m.equivalent)} cloud equivalent</span>}</dd>
                  </div>
                ))}</dl>{total.equivalent > 0 && <p className="mt-2 text-xs text-text-muted">Self-hosted models saved about {usd(total.equivalent)}. An estimate, not counted in what was spent.</p>}
            </section>
          )}
        </div>
      </div>
    </>
  )
}

export default function CostPage() {
  const [period, setPeriod] = useState<Period>('month')
  const { data, error, mutate, isLoading, isValidating } = useSWR<CostSummary>(`/api/cost/summary?period=${period}`, swrFetcher, { keepPreviousData: true })
  const admin = useSession().data?.user?.role === 'admin'
  return (
    <div className="mx-auto flex max-w-[1104px] flex-col gap-4 p-4 md:gap-6 md:px-8 md:pt-7 md:pb-14">
      <div className="flex flex-wrap items-start justify-between gap-3 lg:flex-nowrap">
        <div className="min-w-0 flex-1"><h1 className="text-[21px] font-semibold text-text-primary md:text-2xl">Costs</h1><p className="mt-1.5 text-sm text-text-secondary">What Orion spends on AI models, and who spent it.</p>
        </div>
        <button type="button" aria-label="Refresh" aria-disabled={isValidating} onClick={() => { if (!isValidating) mutate() }} className={cn('flex size-11 items-center justify-center rounded-md text-text-muted hover:text-text-primary', focusRing)}><RefreshCw size={16} aria-hidden="true" className={cn(isValidating && 'motion-safe:animate-spin')} /></button>
        <div role="radiogroup" aria-label="Show" className="flex w-full flex-wrap gap-2 lg:w-auto">
            {(Object.keys(PERIODS) as Period[]).map(key => (<label key={key} className={cn('inline-flex min-h-11 cursor-pointer items-center rounded-full px-3.5 text-[13px] has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-solid has-focus-visible:outline-accent', key === period ? 'bg-run-bg text-run-text ring-1 ring-inset ring-accent' : 'bg-bg-raised text-text-secondary')}>
                <input type="radio" name="period" className="sr-only" checked={key === period} onChange={() => setPeriod(key)} />{PERIODS[key]}</label>))}
        </div>
      </div>
      <span role="status" className="sr-only">{isValidating && data ? 'Loading costs…' : ''}</span>
      {error && <ErrorBanner message={isValidating ? 'Trying again…' : data ? 'Costs could not be refreshed. These figures are from the last load.' : 'Costs could not be loaded.'} onRetry={() => mutate()} />}
      {data?.pricesMissing && <ErrorBanner message="Model prices could not be loaded, so only tokens are shown." onRetry={() => mutate()} />}
      {data ? <div aria-busy={isLoading} className={cn('flex flex-col gap-4 md:gap-6', isLoading && 'opacity-60')}><Costs data={data} admin={admin} /></div> : !error && <p role="status" className="h-32 rounded-lg bg-bg-card p-5 text-sm text-text-muted motion-safe:animate-pulse">Loading costs…</p>}
    </div>
  )
}
