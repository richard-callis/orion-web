/**
 * DCO source settings. Non-secret settings live in SecurityConfig (global rows); the UniFi
 * username/password live only in Vault (design §10).
 */
import { prisma } from '@/lib/db'
import type { Vlan } from './dco-inventory'

export const UNIFI_VAULT_PATH = 'secret/orion/dco/unifi'
export interface UnifiSettings { enabled: boolean; host: string; site: string; verifyTls: boolean }
export interface Backoff { until: string; failures: number }

export async function getConfigJson<T>(key: string): Promise<T | null> {
  const row = await prisma.securityConfig.findFirst({ where: { environmentId: null, key }, select: { value: true } })
  if (!row) return null
  try { return JSON.parse(row.value) as T } catch { return null }
}

export async function setConfigJson(key: string, value: unknown): Promise<void> {
  const data = JSON.stringify(value)
  const row = await prisma.securityConfig.findFirst({ where: { environmentId: null, key }, select: { id: true } })
  if (row) await prisma.securityConfig.update({ where: { id: row.id }, data: { value: data } })
  else await prisma.securityConfig.create({ data: { key, value: data } })
}

export const getVlans = async (): Promise<Vlan[]> => (await getConfigJson<Vlan[]>('dco.vlans')) ?? []
export const getVips = async (): Promise<Set<string>> => new Set((await getConfigJson<string[]>('dco.vips')) ?? [])
