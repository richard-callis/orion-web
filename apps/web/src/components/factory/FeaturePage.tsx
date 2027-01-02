'use client'

/** One feature (SK-W11): its steps, what happens now, the text of the current step, the build steps, and beside it the owner's decisions and the cost, project and pull requests. */
import { Component, type ReactNode } from 'react'
import Link from 'next/link'
import { Check } from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { ErrorBanner } from '@/components/ui/ErrorBanner'
import { useFeature, type FeatureDetail } from '@/hooks/useFeatures'
import { ApiError } from '@/lib/api'
import { STATUS } from './FactoryOverview'
import { BuildSteps, CARD, CostCard, TONES } from './FeatureSide'
import { safeLink, SafeMarkdown } from './SafeMarkdown'
import { useFeatureActions } from './useFeatureActions'

const DOCS = ['spec', 'plan', 'tasks'] as const
const WORDS = { spec: 'description', plan: 'plan', tasks: 'task list' } as const
const STEPS = ['Description', 'Plan', 'Task list', 'Build', 'Done']
const started = (f: FeatureDetail) => f.slices.some(s => !['waiting', 'ready', 'skipped'].includes(s.state))
const progress = (f: FeatureDetail) => `${f.slices.filter(s => s.state === 'merged').length} of ${f.slices.filter(s => s.state !== 'skipped').length} steps done`
/** What happens now, by status, when nothing more particular can be said. */
const LINES: Record<string, string> = {
  requested: 'Orion has not started writing the description yet.',
  draft: 'The description is not approved yet.',
  clarified: 'The description is approved; the plan is not approved yet.',
  planned: 'The plan is approved; the task list is not final yet.',
  tasked: 'No step has started yet.',
}

/** A line that opens a quote or list and has 100 characters or markers of quotes, lists and indentation before its text: parsing such nesting can hang the tab before anything throws. A security limit. */
const TOO_DEEP = /^\uFEFF?(?=[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t]))(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t]){100}/m
/** Security limits against input the markdown library takes seconds to minutes to parse. */
const tooCostly = (text: string) => TOO_DEEP.test(text) || text.split(']').length > 1_000 || (text.match(/^[ \t>|:-]+$/gm)?.length ?? 0) > 500 || text.split(/[^-.\w+]+/).some(run => run.length > 10_000)
  || text.split(/\r\n?|\n/).length > 3_000 || (text.match(/[*_~>`]|[-+][ \t]|\d[.)][ \t]/g)?.length ?? 0) > 5_000
  || text.length > 150_000 || text.split(/\s+/).some(word => word.length > 1_000)
  || ([[/[*_~]/g, 2_500], [/\|/g, 10_000], [/</g, 1_000], [/\[/g, 1_000], [/&/g, 5_000]] as const).some(([char, most]) => (text.match(char)?.length ?? 0) > most)

/** File text can make the renderer throw (say, a thousand nested lists): that file alone is then shown as it is. */
export class PlainOnError extends Component<{ plain: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.plain : this.props.children }
}

/** The server names a blocked step by its key; the page by its title. */
const byTitle = (f: FeatureDetail) => f.blockedReason?.replace(/^step (\S+)/, (all, key) => {
  const title = f.slices.find(s => s.key === key)?.title
  return title ? `step “${title}”` : all
})

/** The status chip, its colour, and one line on what happens now or what the owner has to do. */
function summary(f: FeatureDetail): [string, keyof typeof TONES, string] {
  const wait = f.waitingForOwner
  if (f.status === 'done') return ['Done', 'done', `Every step is merged${f.slices.some(s => s.state === 'skipped') ? ' or skipped' : ''}.`]
  if (f.status === 'paused') return ['Paused', 'muted', 'Nothing new starts for this feature while it is paused.']
  if (f.status === 'abandoned') return ['Dropped', 'muted', 'This feature was dropped.']
  if (f.status === 'superseded') return ['Replaced', 'muted', 'A newer feature replaced this one.']
  if (wait?.kind === 'blocked') return ['Needs you', 'needs', `Blocked: ${byTitle(f) ?? 'something is stuck until you look at it'}.`]
  // The API says `approve` with open questions too, but approval is refused until they are answered.
  if (wait?.kind === 'answer_questions' || ((wait?.kind === 'approve' || f.documents?.changed) && f.documents?.questions?.length)) {
    return ['Needs you', 'needs', 'Answer the open questions in the description before you approve.']
  }
  if (wait?.kind === 'approve') return ['Needs you', 'needs', `The ${WORDS[wait.stage ?? 'spec']} waits for your approval.${f.documents?.changed ? ' It changed after it was approved.' : ''}`]
  if (f.documents?.changed) return ['Needs you', 'needs', `The ${WORDS[f.documents.stage]} changed after it was approved and waits for your approval.`]
  if (wait?.kind === 'merge') return ['Needs you', 'needs', 'A pull request is ready for you to merge.']
  const invalid = DOCS.find(d => f.stages[d]?.state === 'invalid')
  if (invalid) return ['Error', 'failed', `Orion could not use the ${WORDS[invalid]}: it has mistakes.`]
  const changing = DOCS.find(d => f.stages[d]?.pending)
  if (changing) return ['Waiting', 'muted', `Your changes to the ${WORDS[changing]} are recorded and not sent yet.`]
  const writing = DOCS.find(d => f.stages[d]?.running)
  if (writing) return ['Running', 'run', `Orion is writing the ${WORDS[writing]}.`]
  if (started(f)) return ['In progress', f.slices.some(s => s.running) ? 'run' : 'muted', `Orion is building it: ${progress(f)}.`]
  // Its request is in review or paused: begun, and not being written now.
  const begun = DOCS.find(d => f.stages[d]?.state === 'running')
  if (begun) return [STATUS[f.status] ?? 'Open', 'muted', `Orion has started on the ${WORDS[begun]}; it is not ready for you yet.`]
  return [STATUS[f.status] ?? 'Open', 'muted', LINES[f.status] ?? 'Nothing is needed from you right now.']
}

/** The step the feature is at, 0 to 4; 5 when all are done. */
function current(f: FeatureDetail) {
  if (f.status === 'done') return STEPS.length
  // A pending approval shows on its own step, also during the build.
  if (f.waitingForOwner?.stage) return DOCS.indexOf(f.waitingForOwner.stage)
  if (f.documents?.changed) return DOCS.indexOf(f.documents.stage)
  if (started(f) || f.status === 'tasked') return 3
  const doc = DOCS.find(d => f.stages[d]?.running) ?? f.documents?.stage ?? DOCS.find(d => f.stages[d]?.state !== 'approved')
  return doc ? DOCS.indexOf(doc) : 3
}

export function FeaturePage({ id, gitOrigin }: { id: string; gitOrigin: string | null }) {
  const { data: f, error, mutate } = useFeature(id)
  const actions = useFeatureActions(id, f, () => mutate())
  const back = <Link href="/factory" className="inline-flex items-center min-h-11 md:min-h-0 text-text-muted hover:text-text-primary">Factory</Link>
  const shell = (children: React.ReactNode) => <div className="px-4 py-4 md:px-8 md:py-7"><div className="max-w-[1104px] mx-auto grid grid-cols-[minmax(0,1fr)] gap-4 md:gap-6">{children}</div></div>
  if (error instanceof ApiError && error.status === 404) return shell(
    <>
      <nav>{back}</nav>
      <div className="grid gap-2 py-12 px-4 text-center">
        <h1 className="text-sm text-text-secondary">Unknown feature</h1>
        <p className="text-xs text-text-muted">There is no feature at this address.</p>
      </div>
    </>,
  )
  const failed = error && <ErrorBanner message={f ? 'Could not refresh; showing the last data.' : 'Could not load the feature.'} onRetry={() => void mutate()} retryLabel="Try again" className="items-center [&_button]:min-h-11" />
  if (!f) return shell(<><nav>{back}</nav>{failed || <div role="status" aria-label="Loading" className={cn(CARD, 'h-40 motion-safe:animate-pulse')} />}</>)

  const [chip, tone, line] = summary(f)
  const at = current(f)
  const link = safeLink(f.waitingForOwner?.url, gitOrigin)
  const doc = f.documents
  const asked = actions.asks.length
  return shell(
    <>
      <nav aria-label="You are here" className="text-[13px] wrap-anywhere">{back}<span className="hidden md:inline text-text-secondary"> / {f.title}</span></nav>
      {failed}
      <header className="grid justify-items-start gap-1.5 min-w-0 wrap-anywhere">
        <span className={cn('rounded-sm px-2 py-0.5 text-xs font-medium', TONES[tone])}>{chip}</span>
        <h1 className="text-[21px] md:text-2xl font-semibold tracking-tight text-text-primary">{f.title}</h1>
        <p className="text-sm text-text-secondary">{line}</p>
        {link && <a href={link} target="_blank" rel="noopener noreferrer" aria-label={`Open pull request: ${f.title} (opens in a new tab)`} className="inline-flex items-center min-h-11 text-sm text-accent underline">Open pull request</a>}
      </header>
      <ol aria-label="Steps of this feature" className={cn(CARD, 'flex gap-1.5 md:gap-2.5')}>
        {STEPS.map((name, i) => {
          // After a step that waits for a new approval, later ones keep what they have reached.
          const done = i < at || (i > at && i < 3 && f.stages[DOCS[i]]?.state === 'approved')
          const state = done ? 'Done' : i === 3 && f.slices.length && (i === at || started(f)) ? progress(f) : i > at ? 'Not started' : chip
          return (
            <li key={name} aria-current={i === at ? 'step' : undefined} className={cn('flex gap-2.5 min-w-0 md:flex-1', i === at && 'flex-1')}>
              <span className={cn('size-7 shrink-0 rounded-full border flex items-center justify-center font-mono text-xs', TONES[done ? 'done' : i === at ? tone : 'muted'])}>
                {done ? <Check size={14} aria-hidden="true" /> : i + 1}
              </span>
              <span className={cn('min-w-0 text-sm', i !== at && 'sr-only md:not-sr-only')}>
                <span className="block font-medium text-text-primary">{name}</span>
                {!i && !done && asked > 0
                  ? <span className="block text-xs text-status-warning">{asked} {asked === 1 ? 'question' : 'questions'} open</span>
                  : <span className="block text-xs text-text-muted">{state}</span>}
              </span>
            </li>
          )
        })}
      </ol>
      <div className="grid grid-cols-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_336px] items-start gap-4 lg:gap-6">
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 md:gap-6">
          {f.documentsError && <p role="alert" className={cn(CARD, 'text-sm text-red-400')}>The text cannot be shown: {f.documentsError}.</p>}
          {!f.documentsError && !doc && <p className={cn(CARD, 'text-sm text-text-muted')}>Nothing has been written yet.</p>}
          {actions.questions}
          {(started(f) || (at >= 3 && f.status !== 'planned')) && <BuildSteps f={f} />}
          {doc?.files.map((file, i) => {
            const asIs = <pre className="whitespace-pre-wrap wrap-anywhere font-mono text-[13px] text-text-primary">{file.content}</pre>
            const unwritten = !i && ['requested', 'running'].includes(f.stages[doc.stage]?.state ?? 'requested')
            const note = file.problem === 'missing' ? (unwritten ? 'Not written yet.' : 'This file is missing.')
              : file.problem ? 'This file cannot be shown here.' : !file.content?.trim() ? 'This file is empty.' : null
            return (
              <section key={file.path} className={cn(CARD, 'min-w-0')}>
                <h2 className="mb-3 text-base font-semibold text-text-primary wrap-anywhere">{i ? file.path.split('/').slice(2).join('/') : `The ${WORDS[doc.stage]}`}</h2>
                {!i && doc.errors.length > 0 && (
                  <ul className="mb-3 text-sm text-red-400 wrap-anywhere">
                    {doc.errors.map((e, n) => <li key={n}>{e.replace(/slice/g, 'step').replace(/Slice/g, 'Step').replace(/repo-relative/g, 'project-relative')}</li>)}
                  </ul>
                )}
                {note ? <p className="text-sm text-text-muted">{note}</p>
                  : file.path.endsWith('.md') && !tooCostly(file.content!) ? <PlainOnError key={file.content} plain={asIs}><SafeMarkdown text={file.content!} gitOrigin={gitOrigin} asks={i ? undefined : actions.asks} /></PlainOnError>
                    : asIs}
              </section>
            )
          })}
        </div>
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:sticky lg:top-6 lg:max-h-[calc(100dvh-8.5rem)] lg:overflow-y-auto">
          {actions.decide}
          <CostCard f={f} gitOrigin={gitOrigin} />
        </div>
      </div>
    </>,
  )
}
