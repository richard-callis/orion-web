/**
 * The runnable part of a containment request: a block Warden may ask for. It is
 * kept in an ActionAudit row (status 'requested', no incident until it is run)
 * whose id is derived from the request, so old requests simply have none.
 */
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import type { ActionAudit, Prisma } from '@prisma/client'
import { prisma } from '@/lib/db'

// Single-IP blocks only: ranges (firewall_block) are not supported here yet.
export const CONTAINMENT_ACTION_TYPES = ['crowdsec_decision_create'] as const

export const containmentRowId = (requestId: string) => `containment-${requestId}`

export const INTERRUPTED = 'Interrupted, result unknown'

// Well past the gateway call's own HTTP timeout, so the run that started is gone.
export const interruptedBefore = () => new Date(Date.now() - 10 * 60_000)

export const isInterrupted = (row: { status: string; updatedAt: Date } | null) =>
  row?.status === 'attempting' && row.updatedAt < interruptedBefore()

/** The requests that still need a person: pending, or left 'approved' by a run a restart cut off. */
export async function openRequestsWhere() {
  const cutOff = await prisma.actionAudit.findMany({
    where: { id: { startsWith: containmentRowId('') }, status: 'attempting', updatedAt: { lt: interruptedBefore() } },
    select: { id: true },
  })
  return {
    OR: [
      { status: 'pending' as const },
      { status: 'approved' as const, id: { in: cutOff.map(r => r.id.slice(containmentRowId('').length)) } },
    ],
  }
}

/**
 * Move a request to a decision: only one caller wins. An interrupted one is
 * already 'approved', so its row is claimed first, at the version that was read.
 */
export async function claimRequest(
  tx: Prisma.TransactionClient, id: string, row: ActionAudit | null,
  data: Prisma.ContainmentRequestUpdateManyMutationInput,
): Promise<boolean> {
  const interrupted = isInterrupted(row)
  if (interrupted) {
    const { count } = await tx.actionAudit.updateMany({
      where: { id: row!.id, status: 'attempting', updatedAt: row!.updatedAt },
      data: { updatedAt: new Date() },
    })
    if (count === 0) return false
  }
  const { count } = await tx.containmentRequest.updateMany({ where: { id, status: interrupted ? 'approved' : 'pending' }, data })
  return count > 0
}

// Addresses that are never a block target.
const UNBLOCKABLE = new BlockList()
UNBLOCKABLE.addAddress('0.0.0.0')
UNBLOCKABLE.addSubnet('127.0.0.0', 8)
UNBLOCKABLE.addSubnet('169.254.0.0', 16)
UNBLOCKABLE.addSubnet('224.0.0.0', 4)
UNBLOCKABLE.addAddress('::', 'ipv6')
UNBLOCKABLE.addAddress('::1', 'ipv6')
UNBLOCKABLE.addSubnet('fe80::', 10, 'ipv6')
UNBLOCKABLE.addSubnet('ff00::', 8, 'ipv6')
// A list of its own: checked against an IPv4 address, this rule matches all of them.
const IPV4_MAPPED = new BlockList()
IPV4_MAPPED.addSubnet('::ffff:0:0', 96, 'ipv6')

/** Why this address must not be asked for or run, or null. */
export async function blockProblem(target: string, gatewayUrl: string | null | undefined): Promise<string | null> {
  const family = isIP(target)
  if (!family || target.includes('%') || (family === 6 && target.includes('.'))) return `'${target}' is not a single IP address`
  const type = family === 6 ? 'ipv6' : 'ipv4'
  if (UNBLOCKABLE.check(target, type) || (family === 6 && IPV4_MAPPED.check(target, type))) {
    return `'${target}' cannot be blocked`
  }
  const blocked = new BlockList()
  blocked.addAddress(target, type)
  const urls = [gatewayUrl, process.env.NEXTAUTH_URL, process.env.NEXT_PUBLIC_APP_URL, process.env.ORION_CALLBACK_URL, process.env.ORION_PUBLIC_URL]
  const hosts = urls.flatMap(u => u && URL.canParse(u) ? [new URL(u).hostname.replace(/^\[|\]$/g, '')] : [])
  if (process.env.MANAGEMENT_IP) hosts.push(process.env.MANAGEMENT_IP)
  for (const host of hosts) {
    const found = await lookup(host, { all: true }).catch(() => null)
    if (!found) return "could not check the target against Orion's own addresses, try again"
    if (found.some(a => blocked.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4'))) {
      return `'${target}' is an address of Orion or its gateway`
    }
  }
  return null
}
