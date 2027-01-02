/**
 * The runnable part of a containment request: a block Warden may ask for. It is
 * kept in an ActionAudit row (status 'requested', no incident until it is run)
 * whose id is derived from the request, so old requests simply have none.
 */
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

export const CONTAINMENT_ACTION_TYPES = ['crowdsec_decision_create'] as const

export const containmentRowId = (requestId: string) => `containment-${requestId}`

/** Why this address must not be asked for, or null. The gateway checks again when it runs. */
export async function blockProblem(target: string, gatewayUrl: string | null | undefined): Promise<string | null> {
  const family = isIP(target)
  if (!family || target.includes('%')) return `'${target}' is not a single IP address`
  const blocked = new BlockList()
  blocked.addAddress(target, family === 6 ? 'ipv6' : 'ipv4')
  for (const url of [gatewayUrl, process.env.NEXTAUTH_URL, process.env.NEXT_PUBLIC_APP_URL]) {
    if (!url || !URL.canParse(url)) continue
    const found = await lookup(new URL(url).hostname.replace(/^\[|\]$/g, ''), { all: true }).catch(() => [])
    if (found.some(a => blocked.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) {
      return `'${target}' is an address of Orion or its gateway`
    }
  }
  return null
}
