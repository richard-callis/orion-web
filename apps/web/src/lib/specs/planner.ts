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

/** {path: blobSha} of the files a stage's approval is bound to, from a listing that includes the feature dir. */
export function boundShas(files: readonly { path: string; sha: string }[], featureDir: string, stage: StageName): Record<string, string> {
  const root = `specs/${featureDir}/`
  return Object.fromEntries(files.filter(f => f.path.startsWith(root) && BOUND[stage].test(f.path.slice(root.length))).map(f => [f.path, f.sha]))
}

/**
 * A bound file changed, appeared, or went while another bound file remains. With none left, "deleted"
 * cannot be told from "not merged yet" (before the docs PR merges the files are on the docs branch),
 * so it is not stale; the planner's filesOk covers a missing file.
 */
export const isStale = (approvedShas: unknown, current: Record<string, string>) =>
  Object.keys(current).length > 0 && !isDeepStrictEqual(approvedShas, current)

// Constitution Article X. Deliberately generous: a false match only costs a click.
const OWNER_ONLY = [
  /^(deploy|docker|scripts|apps\/(gateway|executor)|\.github|\.gitea|\.claude|\.specify)(\/|$)/i,
  /(^|\/)(prisma|claude\.md|package(-lock)?\.json|\.nvmrc|proxy\.ts|middleware\.ts)(\/|$)/i,
  /(^|\/)(docker-compose|dockerfile)|\.dockerfile$/i,
  /auth|oidc|sso|login|signin|password|token|csrf|security|gateway|executor|entrypoint|\.env|encrypt|crypto|secret|credential|rbac|session|totp|mfa|vault|ssrf|audit|redact|sanitiz|polic|permission|access|key|host|bootstrap|tool/i,
  /(^|\/)(prisma\.config\.\w+|agents\.md|\.dockerignore|\.npmrc|build\.sh|instrumentation\.ts)$/i,
  /setup|\/api\/(admin|mcp|webhooks|environments\/join)\/|conversation-owner|rate-limit|user-tiers|generate-join|attest|local-exec|kubectl|injection/i,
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
  /** Per stage: its file exists and parses. */
  filesOk: Record<StageName, boolean>
  /** null = not known. */
  uiChange: boolean | null
  /** The plan adds a table, a container, a secret or a dependency; null = not known. */
  addsResource: boolean | null
  /** What this stage touches (tasks: every slice's paths); null or empty = not known. */
  paths: readonly string[] | null
}

export type Decision =
  | { action: 'advance' } // approved: the next step may start
  | { action: 'skip' } // record as approved: approvedShas and approvedAt set (spec-sync's race guards need it), no approvedByUserId
  | { action: 'needs_approval'; reasons: string[] }
  | { action: 'wait'; reason: string } // nothing to approve yet

/** Judges the stage only: the caller must first check that Spec.status is not paused, blocked, superseded or abandoned. */
export function planStage(stage: StageName, facts: PlanFacts): Decision {
  const wait = (reason: string): Decision => ({ action: 'wait', reason })
  const find = (name: StageName) => facts.stages.find(s => s.stage === name)
  const own = find(stage)
  const uiUnapproved = facts.uiChange !== false && !find('spec')?.uiApprovedByUserId
  const unknownUi = 'not known whether the UI changes'

  if (STAGES.slice(0, STAGES.indexOf(stage)).some(s => find(s)?.state !== 'approved')) return wait('an earlier stage is not approved')
  const unready = `the ${stage} stage is ${own?.state ?? 'missing'}`
  const judged = own?.state === 'approved' || own?.state === 'ready' || own?.state === 'stale'
  if (stage === 'spec' && !judged) return wait(unready)
  if (!facts.clarifications.ok) return wait('spec.md is missing or cannot be read')
  if (facts.clarifications.markers.length) return wait('spec.md has open questions')
  if (stage !== 'spec' && uiUnapproved) return wait(facts.uiChange ? 'the UI change has no owner approval' : unknownUi)
  if (!judged) return wait(unready)
  const bad = STAGES.slice(0, STAGES.indexOf(stage) + 1).find(s => !facts.filesOk[s])
  if (bad) return wait(`the ${bad} file is missing or invalid`)
  if (own?.state === 'approved') return uiUnapproved ? { action: 'needs_approval', reasons: [facts.uiChange ? 'UI change' : unknownUi] } : { action: 'advance' }

  // bug and discord text always needs a person at the spec stage; an unknown source at every stage.
  const trusted = ['chat', 'owner'].includes(facts.source) || (stage !== 'spec' && ['bug', 'discord'].includes(facts.source))
  const reasons = [
    facts.approvalOn && 'approval is turned on',
    own.state === 'stale' && 'files changed, or changes were requested to an earlier stage, after this stage was approved or skipped',
    !trusted && `source ${['bug', 'discord'].includes(facts.source) ? facts.source : 'unknown'}`,
    stage === 'spec' && facts.uiChange !== false && (facts.uiChange ? 'UI change' : unknownUi),
    stage === 'plan' && facts.addsResource !== false && (facts.addsResource ? 'adds a table, container, secret or dependency' : 'not known whether it adds a table, container, secret or dependency'),
    !facts.paths?.length ? 'paths not known' : facts.paths.some(isOwnerOnlyPath) && 'owner-only paths',
  ].filter((r): r is string => !!r)
  return reasons.length ? { action: 'needs_approval', reasons } : { action: 'skip' }
}
