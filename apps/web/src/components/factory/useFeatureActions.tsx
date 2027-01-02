'use client'

/** What the owner can do on a feature (SK-W11): answer open questions, approve, ask for changes. Typed text outlives refreshes and errors. */
import { useRef, useState } from 'react'
import { Check, CircleHelp, Lock } from 'lucide-react'
import { cn } from '@/components/ui/cn'
import { fieldClass } from '@/components/ui/Input'
import type { FeatureDetail } from '@/hooks/useFeatures'
import { ApiError, apiFetch } from '@/lib/api'

const WORDS = { spec: 'description', plan: 'plan', tasks: 'task list' } as const
type At = 'answer' | 'decide'
const MAX = { answers: 10, answer: 1000, comment: 4000 } // the limits of the request-changes route
const BTN = 'min-h-11 w-full md:w-auto rounded-md border px-[18px] text-sm inline-flex items-center justify-center gap-2 disabled:cursor-not-allowed disabled:border-dashed disabled:border-border-visible disabled:bg-bg-raised disabled:text-text-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-60'
const PRIMARY = cn(BTN, 'border-accent bg-accent font-semibold text-on-accent')
const SECONDARY = cn(BTN, 'border-border-visible bg-bg-raised font-medium text-text-primary')
const FIELD = cn(fieldClass, 'rounded-md border-border-visible bg-bg-page text-base md:text-sm')

/** The route's reason, in the words of the pages. */
const inPageWords = (reason: string) => ([
  [/spec\.md/g, 'the description'], [/\bspec stage\b/g, 'description'], [/\bspec (?=file)/g, 'description '], [/\btasks (?=stage|file)/g, 'task list '],
  [/\b(stage|slice)\b/g, 'step'], [/\bspec\b/g, 'feature'], [/\brepo\b/g, 'project'], [/, with uiChange|; reload| \(409\)$/g, ''], [/abandoned/, 'dropped'], [/superseded/, 'replaced'],
  [/no feature directory.*/, 'nothing has been written yet'], [/^the (description|plan|task list)(?: step)? (?:is (?:requested|running)|already has a pending action)/, 'Orion already has a request open for the $1'],
] as const).reduce((text, [from, to]) => text.replace(from, to), reason)

function problem(e: unknown) {
  const [status, reason] = e instanceof ApiError ? [e.status, e.message] : [0, '']
  if (status === 400) return 'Nothing was recorded. Orion did not accept what was sent; check your text and send again.'
  if (status === 401) return 'Nothing was recorded. Your sign-in has ended, or is not an administrator’s. Sign in again in another tab, then send again here; your text is kept.'
  if (status === 403) return 'Nothing was recorded. Sign in again in another tab (with your second factor), then send again here; your text is kept.'
  if (status === 404) return 'Nothing was recorded. This feature no longer exists.'
  if (status === 503) return 'Nothing was recorded. The project’s files cannot be read right now; try again in a few minutes.'
  if (status === 409 && reason.includes('files differ')) return 'Nothing was recorded. The files changed since this page showed them. Read the new text, then approve again.'
  if (status === 409) return `Nothing was recorded: ${inPageWords(reason)}. Check the page${/work has started|abandoned|superseded/.test(reason) ? '.' : ', then try again.'}`
  return 'Orion did not confirm this. Check on this page whether it was recorded before you send it again; your text is still here.'
}
export function useFeatureActions(id: string, f: FeatureDetail | undefined, mutate: () => unknown) {
  const [answers, setAnswers] = useState(() => new Map<string, string>())
  const [comment, setComment] = useState('')
  const [about, setAbout] = useState<keyof typeof WORDS>() // the step whose text the comment was written about
  const [asking, setAsking] = useState(false), [approved, setApproved] = useState('') // approved: the text just approved
  const [screens, setScreens] = useState<boolean | null>(null)
  const [seen, setSeen] = useState('')
  const [sending, setSending] = useState<At | null>(null)
  const [last, setNote] = useState<{ at: At; ok: boolean; text: string; key: string } | null>(null)
  const busy = useRef(false), back = useRef(false) // back: Cancel gives the focus to 'Ask for changes'
  const heads = { answer: useRef<HTMLHeadingElement>(null), decide: useRef<HTMLHeadingElement>(null) }
  const doc = f?.documents, stage = doc?.stage ?? 'spec' // the fallback is for what is shown; a change request names its own step
  const own = f?.stages[stage]
  // The files on screen: these shas, and no later ones, are what Approve sends.
  const shas = Object.fromEntries((doc?.files ?? []).flatMap(file => file.sha ? [[file.path, file.sha]] : []))
  const shown = Object.keys(shas).length ? JSON.stringify(shas) : ''
  const key = shown && `${stage} ${shown}` // the text on screen: its step and its files
  const fresh = !!key && !seen.startsWith(`${stage} `) // another step's text is new, not changed
  if (fresh) { setSeen(key); setScreens(null) } // its question about screens is not answered yet
  if (approved && key && key !== approved) setApproved('')
  const moved = !sending && !fresh && !!key && seen !== key
  const closed = !f || ['paused', 'blocked', 'superseded', 'abandoned'].includes(f.status)
  const locked = closed ? 'Not possible while this feature is paused, blocked, dropped or replaced.'
    : f.slices.some(s => !['waiting', 'ready'].includes(s.state)) ? 'Building has started, so this can no longer change.'
      : own?.pending ? 'What you sent is recorded. Orion passes it on.'
        : !own || ['requested', 'running'].includes(own.state) ? 'Not possible while a request for this text is open.' : ''
  const note = last && key && !locked && (last.ok ? last.key !== key : !last.key.startsWith(`${stage} `)) ? null : last // 'Recorded' goes once another text is up, an error once another step's is
  const blind = !doc?.questions && 'The questions cannot be shown right now. Your answers are kept.'
  const open = [...new Set((doc?.stage === 'spec' && doc.questions || []).map(q => q.question))]
  const written = open.filter(q => answers.get(q)?.trim())
  const listed = [...open, ...[...answers.keys()].filter(q => answers.get(q)!.trim() && !open.includes(q))]

  async function send(at: At, path: string, body: Record<string, unknown>, done: string, clear: () => void) {
    if (busy.current) return
    busy.current = true; setSending(at); setNote(null)
    const free = () => { busy.current = false; setSending(null) }
    try {
      await apiFetch(`/api/specs/${encodeURIComponent(id)}/stages/${path}`, { method: 'POST', body })
    } catch (e) {
      setNote({ at, ok: false, text: problem(e), key }); heads[at].current?.focus() // the refresh may disable the button
      return void (free(), mutate()) // the reason is shown: nothing stays locked while the page refreshes
    }
    clear(); setNote({ at, ok: true, text: done, key })
    heads[at].current?.focus() // the button pressed is about to be disabled or removed
    try { await mutate() } finally { free() }
  }
  const off = (shut: boolean) => shut || !sending ? { disabled: shut } : { 'aria-disabled': true } // a button that was open keeps the focus while sending
  const said = (at: At) => (<>
      <div role="status" className="text-sm text-run-text empty:absolute">{sending === at && !last ? 'Sending...' : note?.at === at && note.ok && note.text}</div>
      {note?.at === at && !note.ok && <p role="alert" className="text-sm text-red-400 wrap-anywhere">{note.text}</p>}
  </>)
  const edge = locked ? 'border-border-subtle' : 'border-needs-border' // amber only while it needs the owner
  const questions = (listed.length > 0 || note?.at === 'answer') && (
    <section aria-labelledby="questions" className={cn('overflow-hidden rounded-lg border bg-bg-card min-w-0 wrap-anywhere', edge)}>
      <div className={cn('flex gap-3 px-4 md:px-5 py-3.5', !locked && 'bg-needs-bg')}><CircleHelp size={20} aria-hidden="true" className={cn('shrink-0', locked ? 'text-text-muted' : 'text-status-warning')} /><div>
        <h2 id="questions" ref={heads.answer} tabIndex={-1} className="text-base font-semibold text-text-primary">{locked ? (note?.at === 'answer' && note.ok ? 'Your answers are recorded' : 'Open questions') : open.length ? `${open.length} ${open.length === 1 ? 'question' : 'questions'} before you can approve` : 'Your answers'}</h2>
        {!locked && !!open.length && <p className="text-[13px] text-[#e6cfa8]">Your answers go into the description below. Then you approve it.{open.length > MAX.answers && ` You can send ${MAX.answers} answers at a time.`}</p>}</div>
      </div>
      {listed.map((q, i) => (
        <div key={q} className={cn('grid gap-1.5 border-t px-4 md:px-5 py-4', edge)}>
          <span className="font-mono text-xs text-text-muted">{i + 1} of {listed.length}</span>
          <label htmlFor={`answer-${i}`} className="text-[15px] font-semibold text-text-primary">{q || 'A point left open without a question'}</label>
          {!open.includes(q) && <p className="text-[13px] text-needs-text">{blind || 'This is not asked in the text shown now. Your answer is kept.'}</p>}
          {(!locked || !!answers.get(q)) && (<>
            <textarea id={`answer-${i}`} rows={2} maxLength={MAX.answer} readOnly={!!sending || !!locked} value={answers.get(q) ?? ''} aria-describedby={`count-${i}`} onChange={e => setAnswers(new Map(answers).set(q, e.target.value))} className={FIELD} />
            <span id={`count-${i}`} className="text-xs text-text-muted">{answers.get(q)?.length ?? 0} of {MAX.answer} characters</span>
          </>)}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3 border-t border-border-subtle px-4 md:px-5 py-3.5">
        <button type="button" className={PRIMARY} {...off(!!locked || !written.length || written.length > MAX.answers)}
          onClick={() => send('answer', 'spec/request-changes', { answers: written.map(q => ({ question: q, answer: answers.get(q)! })) },
            `Recorded: ${written.length} ${written.length === 1 ? 'answer' : 'answers'}. Orion passes this on. The description then comes back to you ${written.length < open.length ? 'with the questions still open' : 'to approve'}.`, () => setAnswers(new Map([...answers].filter(([q]) => !written.includes(q)))))}>Send answers</button>
        <span className="text-[13px] text-text-muted">{locked || (!open.length ? blind || 'No question is open now.' : written.length > MAX.answers ? `Send at most ${MAX.answers} answers at a time.` : written.length && written.length === open.length ? 'All answered. You can still change them.' : `${written.length} of ${open.length} answered. Answering only some is allowed. You can answer the rest when the description comes back.`)}</span>
        {said('answer')}
      </div>
    </section>
  )

  const approvable = !!doc && !closed && (doc.changed || (f.waitingForOwner?.kind === 'approve' && f.waitingForOwner.stage === stage) || !!own?.pending || open.length > 0)
  const why = !approvable ? '' : approved && approved === key ? 'Your approval is recorded. Orion passes it on.'
    : own?.pending ? `Opens when Orion has updated the ${WORDS[stage]}.`
      : open.length ? `Opens when the ${open.length === 1 ? 'question is' : `${open.length} questions are`} answered and the description is updated.`
        : !doc.questions ? 'The description cannot be read, so its open questions cannot be checked.'
          : doc.files.some(file => file.problem) ? 'A file is missing or not shown, so this cannot be approved.'
            : doc.errors.length ? 'The text has mistakes, so it cannot be approved.'
              : stage === 'spec' && screens === null ? 'Opens when you have answered the question about screens.' : ''
  const askable = !!doc && !locked, target = comment || !doc ? about : doc.stage
  const held = !doc ? 'The text cannot be shown right now. Your text is kept.' : doc.stage !== target ? `You wrote this about the ${WORDS[target!]}, which is no longer the text shown.` : ''
  const decide = (approvable || askable || asking || note?.at === 'decide') && (
    <section aria-labelledby="decide" className="grid gap-3 rounded-lg border border-border-subtle bg-bg-card p-4 min-w-0 wrap-anywhere">
      <h2 id="decide" ref={heads.decide} tabIndex={-1} className="text-[15px] font-semibold text-text-primary">Decide</h2>
      {approvable && (
        <>
          {moved && <div role="alert" className="grid justify-items-start gap-2 text-sm text-needs-text">
            The files changed since you started reading. Read the new text above, then approve.<button type="button" className={SECONDARY} onClick={() => { setSeen(key); setScreens(null); setNote(null); heads.decide.current?.focus() }}>I have read the new text</button>
          </div>}
          {stage === 'spec' && !open.length && !own?.pending && (
            <fieldset className="text-sm text-text-secondary">
              <legend className="mb-1">Does this change what people see on screen?</legend>
              {[true, false].map(value => (
                <label key={String(value)} className="mr-2 inline-flex min-h-11 items-center gap-2 rounded-md border border-border-visible px-4 has-checked:border-accent has-checked:bg-run-bg has-checked:text-run-text"><input type="radio" name="screens" checked={screens === value} onChange={() => setScreens(value)} />{value ? 'Yes' : 'No'}</label>
              ))}
            </fieldset>
          )}
          <button type="button" className={PRIMARY} {...off(moved || !!why)} aria-describedby="approve-why"
            onClick={() => send('decide', `${stage}/approve`, { shas, ...(stage === 'spec' && { uiChange: screens }) }, `Recorded: your approval of the ${WORDS[stage]}. Orion passes this on.`, () => { setScreens(null); setApproved(key) })}><Check size={16} aria-hidden="true" />Approve the {WORDS[stage]}</button>
          <p id="approve-why" className="flex gap-1.5 text-xs text-needs-text empty:hidden">{why && <><Lock size={13} aria-hidden="true" className="shrink-0" />{why}</>}</p>
          <p className="text-xs text-text-muted">Approval covers exactly this text. If it changes later, Orion asks again.</p>
        </>
      )}
      {!asking && askable && <button type="button" className={SECONDARY} ref={el => { if (el && back.current) { back.current = false; el.focus() } }} onClick={() => { if (!comment) setAbout(doc.stage); setAsking(true) }}>Ask for changes</button>}
      {asking && (
        <div className="grid gap-2">
          <label htmlFor="changes" className="text-[13px] text-text-secondary">What should change in the {WORDS[target!]}?</label>
          <textarea id="changes" autoFocus rows={3} maxLength={MAX.comment} readOnly={!!sending} value={comment} onChange={e => { setComment(e.target.value); if (!comment && doc) setAbout(doc.stage) }} aria-describedby="changes-next" className={FIELD} />
          <p id="changes-next" className="text-xs text-text-muted">{comment.length} of {MAX.comment} characters. {held || locked || 'Orion records this and passes it on. The new text comes back to you to approve, as does anything after it that you had approved.'}</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={SECONDARY} {...off(!!locked || !!held || !comment.trim())}
              onClick={() => send('decide', `${target}/request-changes`, { comment }, 'Recorded: the changes you asked for. Orion passes this on.', () => { setComment(''); setAsking(false); setApproved('') })}>Send to Orion</button>
            {(askable || approvable) && <button type="button" className={SECONDARY} onClick={() => { back.current = askable; setAsking(false); if (!askable) heads.decide.current?.focus() }}>Cancel</button>}
          </div>
        </div>
      )}
      {said('decide')}
    </section>
  )
  return { questions, decide, open, asks: locked ? [] : open } // asks: the questions that have a field to go to
}
