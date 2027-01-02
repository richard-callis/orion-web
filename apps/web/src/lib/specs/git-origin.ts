import { getGitProvider } from '@/lib/git-provider'

/** The configured git host, the only one Factory pages link to (spec-driven-factory.md §3.2); null if unknown. */
export const gitOrigin = () => getGitProvider().then(p => new URL(p.getPRUrl('o', 'r', 1)).origin).catch(() => null)
