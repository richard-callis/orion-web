import { Prisma } from '@prisma/client'
/** Minimal in-memory stand-in for the Prisma models the DCO inventory sync touches (tests only). */
type Row = Record<string, any>
let seq = 0
const TABLES: Record<string, string> = { FlowRollup: 'flowRollup', FlowBatchSeen: 'flowBatchSeen' }

export function fakeDb() {
  const t: Record<string, Row[]> = { asset: [], assetAddress: [], securityEvent: [], securityConfig: [], workloadAddress: [], powerWindow: [], powerWindowRun: [], assetStateChange: [], expectedContainer: [], backupJob: [], flowRollup: [], flowBatchSeen: [], systemSetting: [], sourceHealth: [], environmentSourceHealth: [] }
  const txOptions: unknown[] = []
  const txUses: string[] = [] // properties read through the client a transaction callback receives
  const match = (name: string, row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, c]) => {
    if (k === 'OR') return (c as Row[]).some(w => match(name, row, w))
    if (k === 'NOT') return !match(name, row, c)
    if (k === 'asset') return match('asset', t.asset.find(a => a.id === row.assetId) ?? {}, c)
    const v = row[k] ?? null
    if (c && typeof c === 'object' && !(c instanceof Date)) {
      if ('equals' in c) return c.equals === Prisma.DbNull ? v === null : v === c.equals
      if ('not' in c) return v !== null && v !== c.not
      if ('gte' in c) return v !== null && v >= c.gte
      if ('gt' in c) return v !== null && v > c.gt
      if ('lt' in c) return v !== null && v < c.lt
      if ('lte' in c) return v !== null && v <= c.lte
      if ('in' in c) return c.in.includes(v)
      if ('notIn' in c) return !c.notIn.includes(v)
      if ('has' in c) return Array.isArray(v) && v.includes(c.has)
      if ('endsWith' in c) return typeof v === 'string' && v.endsWith(c.endsWith)
      if ('startsWith' in c) return typeof v === 'string' && v.startsWith(c.startsWith)
    }
    return c instanceof Date ? v instanceof Date && v.getTime() === c.getTime() : v === c
  })
  const model = (name: string, defaults: () => Row = () => ({})) => ({
    findUnique: async ({ where }: Row) => t[name].find(r => match(name, r, where)) ?? null,
    findFirst: async ({ where, orderBy }: Row) => {
      const rs = t[name].filter(r => match(name, r, where))
      const [[field, dir]] = Object.entries(orderBy ?? { '': 'asc' }) as [[string, string]]
      if (field) rs.sort((x, y) => (dir === 'desc' ? -1 : 1) * ((x[field]?.getTime?.() ?? x[field] ?? 0) - (y[field]?.getTime?.() ?? y[field] ?? 0)))
      return rs[0] ?? null
    },
    findMany: async ({ where }: Row = {}) => t[name].filter(r => match(name, r, where)),
    count: async ({ where }: Row = {}) => t[name].filter(r => match(name, r, where)).length,
    create: async ({ data }: Row) => {
      // Mirror the unique key and the partial unique index on open (kind, value) bindings.
      if (name === 'asset' && t.asset.some(r => r.key === data.key)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      if (name === 'assetAddress' && (data.validTo ?? null) === null && t.assetAddress.some(r => r.kind === data.kind && r.value === data.value && r.validTo === null)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
      const r = { id: `${name}-${++seq}`, tags: [], macRandomised: false, mergedIntoId: null, validTo: null, ...defaults(), ...data }; t[name].push(r); return r },
    createMany: async ({ data }: Row) => { for (const d of data as Row[]) t[name].push({ id: `${name}-${++seq}`, ...d }); return { count: (data as Row[]).length } },
    upsert: async ({ where, create, update }: Row) => {
      const vals = Object.values(where) as Row[] // a composite unique (environmentId_podUid_ip) unwraps to its fields
      const w = vals.length === 1 && vals[0] && typeof vals[0] === 'object' && !(vals[0] instanceof Date) ? vals[0] : where
      const r = t[name].find(x => match(name, x, w))
      if (r) { Object.assign(r, update); return r }
      const n = { id: `${name}-${++seq}`, validTo: null, ...create }; t[name].push(n); return n
    },
    update: async ({ where, data }: Row) => { const r = t[name].find(x => match(name, x, where))!; Object.assign(r, data); return r },
    deleteMany: async ({ where }: Row = {}) => { const n = t[name].length; t[name] = t[name].filter(r => !match(name, r, where)); return { count: n - t[name].length } },
    updateMany: async ({ where, data }: Row) => { const rs = t[name].filter(r => match(name, r, where)); rs.forEach(r => Object.assign(r, data)); return { count: rs.length } },
  })
  const prisma = {
    asset: model('asset', () => ({ known: false, expectedPower: 'unknown', state: 'unknown', stateSince: null, muteUntil: null, powerState: null, environmentId: null, primaryIp: null })), assetAddress: model('assetAddress'), securityEvent: model('securityEvent'), securityConfig: model('securityConfig'), workloadAddress: model('workloadAddress'),
    powerWindow: model('powerWindow'), powerWindowRun: model('powerWindowRun'), assetStateChange: model('assetStateChange'), expectedContainer: model('expectedContainer', () => ({ enabled: true, expectedState: 'running', restartCount: 0, observedState: null, health: null })),
    backupJob: model('backupJob'), flowRollup: model('flowRollup'), flowBatchSeen: model('flowBatchSeen'), systemSetting: model('systemSetting'), sourceHealth: model('sourceHealth'), environmentSourceHealth: model('environmentSourceHealth'),
    $transaction: async (fn: unknown, opts?: unknown) => { txOptions.push(opts)
      if (Array.isArray(fn)) return Promise.all(fn)
      const snap = Object.fromEntries(Object.entries(t).map(([k, rs]) => [k, rs.map(r => ({ ...r }))]))
      try { return await (fn as (tx: unknown) => Promise<unknown>)(new Proxy(prisma, { get: (o, p) => { txUses.push(String(p)); return o[p as string] } })) } catch (e) { Object.assign(t, snap); throw e } // a failed transaction rolls back
    }, $executeRaw: async () => 0,
    // Understands the flow purge predicates only: `"bucketSec" = N AND "bucketStart" < $1` and `"<col>" < $1`.
    $executeRawUnsafe: async (sql: string, cutoff: Date) => {
      const table = TABLES[/DELETE FROM "(\w+)"/.exec(sql)![1]]
      const where = /WHERE ("\w+" = \d+ AND )?"(\w+)" < \$1 LIMIT/.exec(sql)!
      const sec = where[1] ? Number(/= (\d+)/.exec(where[1])![1]) : null
      const n = t[table].length
      t[table] = t[table].filter(r => !((sec === null || r.bucketSec === sec) && r[where[2]] < cutoff))
      return n - t[table].length
    },
  } as Record<string, any>
  return { prisma, t, txOptions, txUses }
}
