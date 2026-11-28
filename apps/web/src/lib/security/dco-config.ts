/**
 * DCO source settings. Non-secret settings live in SecurityConfig (global rows); the UniFi
 * username/password live only in Vault (design §10).
 */
import { prisma } from '@/lib/db'
import type { Vlan } from './dco-inventory'

export const UNIFI_VAULT_PATH = 'secret/data/orion/dco/unifi'
export interface UnifiSettings { enabled: boolean; host: string; site: string; verifyTls: boolean; caPem?: string }
/** Cluster environments whose inventory is synced (the k8s toggle). Empty or absent = not configured. */
export interface K8sSettings { environmentIds: string[] }
export interface Backoff { until: string; failures: number }
export interface UnifiStatus { lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null }

export async function getConfigJson<T>(key: string): Promise<T | null> {
  const row = await prisma.securityConfig.findFirst({ where: { environmentId: null, key }, orderBy: { updatedAt: 'desc' }, select: { value: true } })
  if (!row) return null
  try { return JSON.parse(row.value) as T } catch { return null }
}

export async function setConfigJson(key: string, value: unknown): Promise<void> {
  const data = JSON.stringify(value)
  // The generic Security settings page can leave several null-env rows per key: write them all, read the newest.
  const { count } = await prisma.securityConfig.updateMany({ where: { environmentId: null, key }, data: { value: data } })
  if (count === 0) await prisma.securityConfig.create({ data: { key, value: data } })
}

export const getVlans = async (): Promise<Vlan[]> => (await getConfigJson<Vlan[]>('dco.vlans')) ?? []
export const getVips = async (): Promise<Set<string>> => new Set((await getConfigJson<string[]>('dco.vips')) ?? [])
