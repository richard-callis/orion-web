/**
 * The stage planner and sha binding (docs/design/spec-driven-factory.md §3.1, §3.4). No I/O.
 * The "never skippable" rules are code, not settings. Whatever is unknown needs a person.
 */
import { isDeepStrictEqual } from 'node:util'
import type { Parsed } from './parse'
import type { StageName, StageState } from './status'

const STAGES: readonly StageName[] = ['spec', 'plan', 'tasks']
const BOUND: Record<StageName, RegExp> = {
  spec: /^spec\.md$/,
  plan: /^((plan|research|data-model|quickstart)\.md$|contracts\/)/,
  tasks: /^tasks\.md$/,
}

/** {path: blobSha} of the files a stage's approval is bound to, from a listing of the feature dir. */
export function boundShas(files: readonly { path: string; sha: string }[], featureDir: string, stage: StageName): Record<string, string> {
  const root = `specs/${featureDir}/`
  return Object.fromEntries(files.filter(f => f.path.startsWith(root) && BOUND[stage].test(f.path.slice(root.length))).map(f => [f.path, f.sha]))
}

/**
 * A bound file changed, appeared or went since the approval. With no bound file at all there is
 * nothing to judge: before the docs PR merges, the files are on the docs branch, not on main.
 */
export const isStale = (approvedShas: unknown, current: Record<string, string>) =>
  Object.keys(current).length > 0 && !isDeepStrictEqual(approvedShas, current)

// Constitution Article X. Deliberately generous: a false match only costs a click.
const OWNER_ONLY = [
  /^(deploy|docker|scripts|apps\/(gateway|executor)|\.github|\.gitea|\.claude|\.specify)(\/|$)/i,
  /(^|\/)(prisma|claude\.md|package(-lock)?\.json|\.nvmrc|proxy\.ts|middleware\.ts)(\/|$)/i,
  /(^|\/)(docker-compose|dockerfile)|\.dockerfile$/i,
  /auth|oidc|sso|login|signin|password|token|csrf|security|gateway|executor|entrypoint|\.env|encrypt|crypto|secret|credential|rbac|session|totp|mfa|vault|ssrf|audit|redact|sanitiz|polic|permission|access|key|host|bootstrap|tool/i,
]
/** A path without an extension may be a directory holding any of these. */
export const isOwnerOnlyPath = (path: string) => !/\.[^/]+$/.test(path) || OWNER_ONLY.some(re => re.test(path))

export interface PlanFacts {
  source: string
  /** factory.approval.<stage> */
  approvalOn: boolean
  stages: readonly { stage: StageName; state: StageState; uiApprovedByUserId?: string | null }[]
  /** parseClarifications of spec.md. */
  clarifications: Parsed<{ markers: readonly unknown[] }>
  /** null = not known. */
  uiChange: boolean | null
  /** The plan adds a table, a container, a secret or a dependency; null = not known. */
  addsResource: boolean | null
  /** What this stage touches (tasks: every slice's paths); null or empty = not known. */
  paths: readonly string[] | null
}

export type Decision =
  | { action: 'advance' } // approved: the next step may start
  | { action: 'skip' } // record as approved: shas bound, no approvedByUserId
  | { action: 'needs_approval'; reasons: string[] }
  | { action: 'wait'; reason: string } // nothing to approve yet

export function planStage(stage: StageName, facts: PlanFacts): Decision {
  const wait = (reason: string): Decision => ({ action: 'wait', reason })
  const find = (name: StageName) => facts.stages.find(s => s.stage === name)
  const own = find(stage)
  const uiUnapproved = facts.uiChange === true && !find('spec')?.uiApprovedByUserId

  if (STAGES.slice(0, STAGES.indexOf(stage)).some(s => find(s)?.state !== 'approved')) return wait('an earlier stage is not approved')
  if (!facts.clarifications.ok || facts.clarifications.markers.length) return wait('spec.md has open questions or cannot be read')
  if (stage !== 'spec' && uiUnapproved) return wait('the UI change has no owner approval')
  if (own?.state === 'approved') return uiUnapproved ? { action: 'needs_approval', reasons: ['UI change'] } : { action: 'advance' }
  if (own?.state !== 'ready' && own?.state !== 'stale') return wait(`the ${stage} stage is ${own?.state ?? 'missing'}`)

  // bug and discord text always needs a person at the spec stage; an unknown source at every stage.
  const trusted = ['chat', 'owner'].includes(facts.source) || (stage !== 'spec' && ['bug', 'discord'].includes(facts.source))
  const reasons = [
    facts.approvalOn && 'approval is turned on',
    own.state === 'stale' && 'files changed since the approval',
    !trusted && `source ${['bug', 'discord'].includes(facts.source) ? facts.source : 'unknown'}`,
    stage === 'spec' && facts.uiChange !== false && 'UI change',
    stage === 'plan' && facts.addsResource !== false && 'adds a table, container, secret or dependency',
    (!facts.paths?.length || facts.paths.some(isOwnerOnlyPath)) && 'owner-only or unknown paths',
  ].filter((r): r is string => !!r)
  return reasons.length ? { action: 'needs_approval', reasons } : { action: 'skip' }
}
