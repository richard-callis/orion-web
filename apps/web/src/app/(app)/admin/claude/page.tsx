'use client'
import { useState, useEffect, useRef } from 'react'
import { apiFetch, ApiError } from '@/lib/api'
import { CheckCircle, XCircle, AlertCircle, RefreshCw, LogIn, ClipboardPaste, Send, X, FlaskConical } from 'lucide-react'

interface CredStatus {
  authenticated: boolean
  valid: boolean
  expiresAt: string | null
  reason: string | null
  binaryAvailable?: boolean
  source?: 'vault' | 'credentials-file'
  issuedAt?: string | null
  issuedBy?: string | null
  vaultError?: boolean
}

interface ProbeResult {
  ok: boolean
  error?: string
  checkedAt?: number
}

interface PollData {
  status: 'idle' | 'starting' | 'waiting' | 'completing' | 'done' | 'error'
  authUrl: string | null
  output: string
  creds?: CredStatus
}

export default function ClaudeOAuthPage() {
  const [status, setStatus]       = useState<CredStatus | null>(null)
  const [probe, setProbe]         = useState<ProbeResult | null>(null)
  const [probing, setProbing]     = useState(false)
  const [tab, setTab]             = useState<'setup' | 'oauth' | 'paste'>('setup')
  const [st, setSt]               = useState<{ status: string; authUrl: string | null; error?: string } | null>(null)
  const [stCode, setStCode]       = useState('')
  const [stErr, setStErr]         = useState<string | null>(null)
  const [stBusy, setStBusy]       = useState(false)
  const [poll, setPoll]           = useState<PollData | null>(null)
  const [code, setCode]           = useState('')
  const [codeErr, setCodeErr]     = useState<string | null>(null)
  const [starting, setStarting]   = useState(false)
  const [sending, setSending]     = useState(false)
  const [pasteVal, setPasteVal]   = useState('')
  const [pasteErr, setPasteErr]   = useState<string | null>(null)
  const [pasteBusy, setPasteBusy] = useState(false)
  const [pasteDone, setPasteDone] = useState(false)
  const [svcErr, setSvcErr]       = useState<string | null>(null)
  const logRef = useRef<HTMLPreElement>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const finishing = useRef(false)
  const stStatus = st?.status
  const stStatusRef = useRef(stStatus)
  stStatusRef.current = stStatus

  const loadStatus = async () => {
    try { setStatus(await apiFetch<CredStatus>('/api/admin/claude/status')) } catch { /* keep last status */ }
  }

  const runProbe = async () => {
    setProbing(true)
    setProbe(null)
    try {
      setProbe(await apiFetch<ProbeResult>('/api/admin/claude/probe'))
    } catch {
      setProbe({ ok: false, error: 'Service unreachable' })
    }
    setProbing(false)
  }

  // On mount: load status AND resume any in-progress login (survives page refresh)
  useEffect(() => {
    loadStatus()
    apiFetch<PollData>('/api/admin/claude/oauth?action=poll')
      .then(data => {
        if (data.status !== 'idle' && data.status !== 'done' && data.status !== 'error') {
          setPoll(data)
          setTab('oauth')  // the legacy tab isn't the default any more — show the resumed login
        }
      })
      .catch(() => null)
    // ...and any in-progress setup-token flow (a captured token is saved by the 'done' effect)
    apiFetch<{ status?: string; authUrl?: string | null; error?: string }>('/api/admin/claude/setup-token')
      .then(d => {
        if (typeof d.status === 'string' && ['starting', 'waiting', 'completing', 'done'].includes(d.status)) {
          setSt({ status: d.status, authUrl: d.authUrl ?? null, error: d.error })
        }
      })
      .catch(() => null)
  }, [])

  // Auto-scroll logs
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [poll?.output])

  // Poll while login is in progress
  useEffect(() => {
    if (!poll || poll.status === 'done' || poll.status === 'error' || poll.status === 'idle') {
      if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
      if (poll?.status === 'done') loadStatus()
      return
    }
    if (pollRef.current) return
    pollRef.current = setInterval(async () => {
      let data: PollData
      try { data = await apiFetch<PollData>('/api/admin/claude/oauth?action=poll') } catch { return }
      setPoll(data)
      if (typeof data.output === 'string' && /invalid code/i.test(data.output)) {
        setCodeErr('Invalid code. Make sure you copied the full authorization code.')
      }
    }, 1500)
    return () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null } }
  }, [poll?.status])

  const startLogin = async () => {
    setStarting(true)
    setSvcErr(null)
    setPoll(null)
    setCode('')
    setCodeErr(null)
    try {
      setPoll(await apiFetch<PollData>('/api/admin/claude/oauth?action=login', { method: 'POST' }))
    } catch (e) {
      if (!(e instanceof ApiError)) {
        setSvcErr('Claude Code service is not reachable. Make sure orion-claude is running.')
      } else if (e.status === 429) {
        setSvcErr('Too many requests — please wait a moment and try again.')
      } else {
        const detail = (e.body as { error?: string } | null)?.error
        setSvcErr(detail ?? `Failed to start login (HTTP ${e.status}).`)
      }
    } finally {
      setStarting(false)
    }
  }

  const submitCode = async () => {
    if (!code.trim()) return
    setSending(true)
    setCodeErr(null)
    let data: (PollData & { error?: string }) | null = null
    let ok = false
    try {
      data = await apiFetch<PollData & { error?: string }>('/api/admin/claude/oauth?action=code', { method: 'POST', body: { code: code.trim() } })
      ok = true
    } catch (e) {
      data = e instanceof ApiError ? e.body as (PollData & { error?: string }) | null : null
    }
    if (ok && data && !data.error) {
      setCode('')
      if (typeof data.output === 'string' && /invalid code/i.test(data.output)) {
        setCodeErr('Invalid code. Make sure you copied the full authorization code.')
      }
      setPoll(prev => prev ? { ...prev, ...data } : data)
    } else {
      setCodeErr(data?.error ?? 'Failed to submit code — service may be unreachable')
    }
    setSending(false)
  }

  const cancelLogin = async () => {
    await apiFetch('/api/admin/claude/oauth?action=cancel', { method: 'POST' }).catch(() => { /* the session times out on its own */ })
    setPoll(null)
    setCode('')
  }

  const savePaste = async () => {
    setPasteErr(null)
    setPasteBusy(true)
    let saved = false
    try {
      await apiFetch('/api/admin/claude/credentials', { method: 'POST', body: { credentials: pasteVal } })
      saved = true
    } catch (e) {
      const d = e instanceof ApiError ? e.body as { error?: string } | null : null
      setPasteErr(d?.error ?? 'Failed to save')
    }
    if (saved) {
      setPasteDone(true)
      setPasteVal('')
      setTimeout(() => setPasteDone(false), 3000)
      loadStatus()
    }
    setPasteBusy(false)
  }

  // ── setup-token flow (the token never reaches the browser; the server stores it in Vault) ──
  const stCall = async (action: string, body?: { code: string }) => {
    setStBusy(true); setStErr(null)
    try {
      return await apiFetch<{ status?: string; authUrl?: string | null; error?: string }>(`/api/admin/claude/setup-token?action=${action}`, { method: 'POST', body })
    } catch (e) {
      setStErr((e instanceof ApiError ? (e.body as { error?: string } | null)?.error : null) ?? 'Claude Code service is not reachable.')
      return null
    } finally { setStBusy(false) }
  }
  const stStart = async () => { setStCode(''); const r = await stCall('start'); if (r?.status) setSt({ status: r.status, authUrl: r.authUrl ?? null, error: r.error }) }
  const stSubmit = async () => {
    const r = await stCall('code', { code: stCode.trim() })
    if (r?.status) { setSt({ status: r.status, authUrl: r.authUrl ?? null, error: r.error }); setStCode('') }
  }
  const stCancel = async () => { await stCall('cancel'); setSt(null) }
  // Save the captured token (also the "Retry saving" action); the ref stops a second concurrent call
  const stFinish = async () => {
    if (finishing.current) return
    finishing.current = true
    const r = await stCall('finish')
    setSt({ status: r ? 'stored' : 'store-failed', authUrl: null })
    finishing.current = false
    if (r) { await loadStatus(); setProbe(null) }  // an earlier probe described the old credentials
  }
  useEffect(() => {
    if (!stStatus || !['starting', 'waiting', 'completing'].includes(stStatus)) return
    let alive = true
    const t = setInterval(async () => {
      try {
        const data = await apiFetch<{ status?: string; authUrl?: string | null; error?: string }>('/api/admin/claude/setup-token')
        // Ignore a late response after the flow was stored, and anything that isn't a status
        if (alive && typeof data.status === 'string' && !['stored', 'store-failed'].includes(stStatusRef.current ?? '')) {
          setSt({ status: data.status, authUrl: data.authUrl ?? null, error: data.error })
        }
      } catch { /* keep polling */ }
    }, 1500)
    return () => { alive = false; clearInterval(t) }
  }, [stStatus])
  useEffect(() => {
    if (stStatus !== 'done') return
    stFinish()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per status transition
  }, [stStatus])

  const vaultNotice = status?.source === 'vault' && (
    <div className="rounded-sm border border-status-warning/40 bg-status-warning/10 px-4 py-3 text-sm text-text-secondary">
      A shared token in Vault is active and takes precedence; these legacy credentials are only used when Vault has no token.
    </div>
  )

  const isRunning = poll && poll.status !== 'done' && poll.status !== 'error' && poll.status !== 'idle'

  return (
    <div className="p-6 space-y-6 max-w-2xl">
      <div>
        <h1 className="text-lg font-semibold text-text-primary">Claude Code</h1>
        <p className="text-sm text-text-muted mt-0.5">
          Authenticate the Claude Code service so agents can use it as a task runner.
        </p>
      </div>

      {/* Status */}
      <div className="rounded-lg border border-border-subtle bg-bg-card p-4 space-y-3">
        <div className="flex items-center gap-3">
          {!status ? (
            <RefreshCw size={16} className="text-text-muted animate-spin" />
          ) : status.valid ? (
            <CheckCircle size={16} className="text-status-healthy shrink-0" />
          ) : status.authenticated ? (
            <AlertCircle size={16} className="text-status-warning shrink-0" />
          ) : (
            <XCircle size={16} className="text-status-error shrink-0" />
          )}
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-text-primary">
              {!status ? 'Checking...'
                : status.source === 'vault' ? 'Connected (shared token in Vault)'
                : status.valid ? 'Credentials valid'
                : status.authenticated ? 'Token expired'
                : 'Not authenticated'}
            </p>
            {status?.source === 'vault' && status.issuedAt && (
              <p className="text-xs text-text-muted mt-0.5">
                Issued {new Date(status.issuedAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}{status.issuedBy ? ` by ${status.issuedBy}` : ''}
              </p>
            )}
            {status?.expiresAt && (
              <p className="text-xs text-text-muted mt-0.5">
                Expires {new Date(status.expiresAt).toLocaleDateString(undefined, { dateStyle: 'medium' })}
              </p>
            )}
            {status?.vaultError && (
              <p className="text-xs text-status-warning mt-0.5">Vault unavailable — using legacy credentials</p>
            )}
            {status?.reason && !status.valid && (
              <p className="text-xs text-text-muted mt-0.5">{status.reason}</p>
            )}
          </div>
          <button aria-label="Refresh credentials status" onClick={loadStatus} className="text-text-muted hover:text-text-primary transition-colors" title="Refresh credentials status">
            <RefreshCw size={13} />
          </button>
        </div>

        {/* Binary + live probe row */}
        {status && (
          <div className="flex items-center gap-3 pt-1 border-t border-border-subtle">
            <div className="flex items-center gap-1.5 text-xs">
              {status.binaryAvailable === false ? (
                <XCircle size={13} className="text-status-error shrink-0" />
              ) : status.binaryAvailable ? (
                <CheckCircle size={13} className="text-status-healthy shrink-0" />
              ) : (
                <AlertCircle size={13} className="text-text-muted shrink-0" />
              )}
              <span className="text-text-muted">
                {status.binaryAvailable === false ? 'claude binary not found' : status.binaryAvailable ? 'claude binary OK' : 'binary unknown'}
              </span>
            </div>

            <div className="ml-auto flex items-center gap-2">
              {probe && (
                <div className="flex items-center gap-1.5 text-xs">
                  {probe.ok
                    ? <CheckCircle size={12} className="text-status-healthy" />
                    : <XCircle size={12} className="text-status-error" />}
                  <span className={probe.ok ? 'text-status-healthy' : 'text-status-error'}>
                    {probe.ok ? 'Live test passed' : (probe.error ?? 'Live test failed')}
                  </span>
                </div>
              )}
              <button
                onClick={runProbe}
                disabled={probing}
                className="flex items-center gap-1.5 px-3 py-1 rounded-sm text-xs border border-border-subtle text-text-secondary hover:text-text-primary hover:bg-bg-raised transition-colors disabled:opacity-50"
                title="Run a live end-to-end test — invokes the claude CLI with a minimal prompt"
              >
                {probing ? <RefreshCw size={12} className="animate-spin" /> : <FlaskConical size={12} />}
                {probing ? 'Testing…' : 'Test'}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Tabs */}
      <div className="flex gap-1 border-b border-border-subtle">
        {(['setup', 'oauth', 'paste'] as const).map(t => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-medium transition-colors border-b-2 -mb-px ${
              tab === t ? 'border-accent text-accent' : 'border-transparent text-text-secondary hover:text-text-primary'
            }`}
          >
            {t === 'setup'
              ? <span className="flex items-center gap-1.5"><LogIn size={13} />Connect Claude (setup-token)</span>
              : t === 'oauth'
              ? <span className="flex items-center gap-1.5"><LogIn size={13} />OAuth Flow (legacy)</span>
              : <span className="flex items-center gap-1.5"><ClipboardPaste size={13} />Paste Credentials (legacy)</span>}
          </button>
        ))}
      </div>

      {/* setup-token tab */}
      {tab === 'setup' && (
        <div className="space-y-4">
          <p className="text-sm text-text-secondary">
            Runs <code className="text-xs bg-bg-raised px-1 py-0.5 rounded-sm">claude setup-token</code> and stores
            the long-lived token in Vault. Orion and the agents share it, and it does not rotate. The two tabs
            to the right are legacy: a normal login&apos;s single-use refresh token can&apos;t be shared.
          </p>
          {stErr && <div className="rounded-sm border border-status-error/40 bg-status-error/10 px-4 py-3 text-sm text-status-error">{stErr}</div>}
          <div className="flex items-center gap-2">
            <button onClick={stStart} disabled={stBusy || ['starting', 'waiting', 'completing', 'done'].includes(st?.status ?? '')}
              className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50">
              {stBusy ? <RefreshCw size={13} className="animate-spin" /> : <LogIn size={13} />}Connect Claude (setup-token)
            </button>
            {st && !['stored', 'done'].includes(st.status) && (
              <button onClick={stCancel} className="flex items-center gap-2 px-3 py-2 rounded-sm border border-border-subtle text-sm text-text-secondary hover:text-text-primary transition-colors">
                <X size={13} /> Cancel
              </button>
            )}
          </div>
          {st?.status === 'starting' && (
            <div className="flex items-center gap-2 text-sm text-text-secondary"><RefreshCw size={13} className="animate-spin" />Starting claude setup-token…</div>
          )}
          {st?.status === 'idle' && <p className="text-sm text-text-muted">The flow was cancelled or the Claude service restarted. Start again.</p>}
          {st?.authUrl && st.status === 'waiting' && (
            <div className="rounded-lg border border-accent/30 bg-accent/5 p-4 space-y-2">
              <p className="text-sm font-medium text-text-primary">1. Open this URL in your browser:</p>
              <a href={st.authUrl} target="_blank" rel="noopener noreferrer" className="block text-sm text-accent underline break-all font-mono">{st.authUrl}</a>
              <p className="text-sm text-text-secondary pt-1">2. Authorize, then paste the code you receive below:</p>
              <div className="flex gap-2">
                <input value={stCode} onChange={e => setStCode(e.target.value)} onKeyDown={e => e.key === 'Enter' && stCode.trim() && !stBusy && stSubmit()}
                  placeholder="Paste authorization code here…"
                  className="flex-1 px-3 py-2 text-sm bg-bg-raised border border-border-subtle rounded-sm text-text-primary placeholder:text-text-muted focus:outline-hidden focus:border-accent transition-colors font-mono" />
                <button onClick={stSubmit} disabled={!stCode.trim() || stBusy}
                  className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50">
                  <Send size={13} />Submit
                </button>
              </div>
              {st.error && <p className="text-sm text-status-error">{st.error}</p>}
            </div>
          )}
          {(st?.status === 'completing' || st?.status === 'done') && (
            <div className="flex items-center gap-2 text-sm text-text-secondary"><RefreshCw size={13} className="animate-spin" />Finishing…</div>
          )}
          {st?.status === 'store-failed' && (
            <button onClick={stFinish} disabled={stBusy}
              className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50">
              <RefreshCw size={13} />Retry saving
            </button>
          )}
          {st?.status === 'error' && <p className="text-sm text-status-error">The setup-token flow failed or timed out. Try again.</p>}
          {st?.status === 'stored' && (
            <div className="rounded-lg border border-status-healthy/30 bg-status-healthy/5 px-4 py-3 flex items-center gap-2">
              <CheckCircle size={14} className="text-status-healthy shrink-0" />
              <p className="text-sm text-status-healthy">Connected. The token is stored in Vault.</p>
            </div>
          )}
        </div>
      )}

      {/* OAuth tab */}
      {tab === 'oauth' && (
        <div className="space-y-4">
          {vaultNotice}
          <p className="text-sm text-text-secondary">
            Starts <code className="text-xs bg-bg-raised px-1 py-0.5 rounded-sm">claude login</code> inside
            the <code className="text-xs bg-bg-raised px-1 py-0.5 rounded-sm">orion-claude</code> service.
            Visit the URL that appears, then paste the authorization code back here.
          </p>

          {svcErr && (
            <div className="rounded-sm border border-status-error/40 bg-status-error/10 px-4 py-3 text-sm text-status-error">
              {svcErr}
            </div>
          )}

          <div className="flex items-center gap-2">
            <button
              onClick={startLogin}
              disabled={starting || !!isRunning}
              className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50"
            >
              {starting ? <RefreshCw size={13} className="animate-spin" /> : <LogIn size={13} />}
              {starting ? 'Starting...' : isRunning ? 'Login in progress...' : 'Start Login'}
            </button>
            {isRunning && (
              <button
                onClick={cancelLogin}
                className="flex items-center gap-2 px-3 py-2 rounded-sm border border-border-subtle text-sm text-text-secondary hover:text-text-primary transition-colors"
              >
                <X size={13} /> Cancel
              </button>
            )}
          </div>

          {/* Log output */}
          {poll && (
            <div className="rounded-lg border border-border-subtle overflow-hidden">
              <div className="px-3 py-2 border-b border-border-subtle bg-bg-raised flex items-center justify-between">
                <span className="text-xs font-mono text-text-muted">claude login output</span>
                <span className={`text-xs font-medium ${
                  poll.status === 'done'      ? 'text-status-healthy' :
                  poll.status === 'error'     ? 'text-status-error' :
                  poll.status === 'waiting'   ? 'text-status-warning' :
                  'text-text-muted'
                }`}>{poll.status}</span>
              </div>
              <pre
                ref={logRef}
                className="p-3 text-xs font-mono text-text-secondary whitespace-pre-wrap max-h-48 overflow-y-auto bg-bg-page"
              >{poll.output || 'Starting…'}</pre>
            </div>
          )}

          {/* Auth URL callout */}
          {poll?.authUrl && poll.status !== 'done' && (
            <div className="rounded-lg border border-accent/30 bg-accent/5 p-4 space-y-2">
              <p className="text-sm font-medium text-text-primary">1. Open this URL in your browser:</p>
              <a
                href={poll.authUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="block text-sm text-accent underline break-all font-mono"
              >
                {poll.authUrl}
              </a>
              <p className="text-sm text-text-secondary pt-1">
                2. Authorize, then paste the code you receive below:
              </p>
            </div>
          )}

          {/* Verifying indicator */}
          {poll?.status === 'completing' && !codeErr && (
            <div className="flex items-center gap-2 text-sm text-text-secondary">
              <RefreshCw size={13} className="animate-spin" />
              Verifying code…
            </div>
          )}

          {codeErr && (
            <p className="text-sm text-status-error">{codeErr}</p>
          )}

          {/* Code input — hidden while verifying unless there's an error to re-try */}
          {poll?.authUrl && poll.status !== 'done' && poll.status !== 'error' &&
            (poll.status !== 'completing' || !!codeErr) && (
            <div className="flex gap-2">
              <input
                value={code}
                onChange={e => setCode(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !sending && submitCode()}
                placeholder="Paste authorization code here…"
                className="flex-1 px-3 py-2 text-sm bg-bg-raised border border-border-subtle rounded-sm text-text-primary placeholder:text-text-muted focus:outline-hidden focus:border-accent transition-colors font-mono"
              />
              <button
                onClick={submitCode}
                disabled={!code.trim() || sending}
                className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50"
              >
                {sending ? <RefreshCw size={13} className="animate-spin" /> : <Send size={13} />}
                Submit
              </button>
            </div>
          )}

          {codeErr && (
            <p className="text-sm text-status-error">{codeErr}</p>
          )}

          {poll?.status === 'done' && (
            <div className="rounded-lg border border-status-healthy/30 bg-status-healthy/5 px-4 py-3 flex items-center gap-2">
              <CheckCircle size={14} className="text-status-healthy shrink-0" />
              <p className="text-sm text-status-healthy">Authentication complete. Claude Code is ready.</p>
            </div>
          )}
        </div>
      )}

      {/* Paste tab */}
      {tab === 'paste' && (
        <div className="space-y-4">
          {vaultNotice}
          <p className="text-sm text-text-secondary">
            Run <code className="text-xs bg-bg-raised px-1 py-0.5 rounded-sm">claude login</code> on any
            machine with Claude Code installed, then paste the contents of{' '}
            <code className="text-xs bg-bg-raised px-1 py-0.5 rounded-sm">~/.claude/.credentials.json</code>.
          </p>
          <textarea
            value={pasteVal}
            onChange={e => setPasteVal(e.target.value)}
            placeholder={'{\n  "claudeAiOauth": {\n    "accessToken": "...",\n    "expiresAt": 1234567890\n  }\n}'}
            rows={10}
            className="w-full px-3 py-2 text-xs font-mono bg-bg-raised border border-border-subtle rounded-sm text-text-primary placeholder:text-text-muted focus:outline-hidden focus:border-accent transition-colors resize-none"
          />
          {pasteErr && <p className="text-sm text-status-error">{pasteErr}</p>}
          <div className="flex items-center gap-3">
            <button
              onClick={savePaste}
              disabled={!pasteVal.trim() || pasteBusy}
              className="flex items-center gap-2 px-4 py-2 rounded-sm bg-accent text-white text-sm font-medium hover:bg-accent/90 transition-colors disabled:opacity-50"
            >
              {pasteBusy ? <RefreshCw size={13} className="animate-spin" /> : <ClipboardPaste size={13} />}
              {pasteBusy ? 'Saving...' : 'Save Credentials'}
            </button>
            {pasteDone && <span className="text-sm text-status-healthy">Saved successfully</span>}
          </div>
        </div>
      )}
    </div>
  )
}
