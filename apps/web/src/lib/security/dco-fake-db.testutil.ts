/** Minimal in-memory stand-in for the Prisma models the DCO inventory sync touches (tests only). */
type Row = Record<string, any>
let seq = 0

export function fakeDb() {
  const t: Record<string, Row[]> = { asset: [], assetAddress: [], securityEvent: [] }
  const match = (name: string, row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, c]) => {
    if (k === 'asset') return match('asset', t.asset.find(a => a.id === row.assetId) ?? {}, c)
    const v = row[k] ?? null
    if (c && typeof c === 'object' && !(c instanceof Date)) {
      if ('not' in c) return v !== c.not
      if ('in' in c) return c.in.includes(v)
      if ('notIn' in c) return !c.notIn.includes(v)
      if ('startsWith' in c) return typeof v === 'string' && v.startsWith(c.startsWith)
    }
    return v === c
  })
  const model = (name: string, defaults: () => Row = () => ({})) => ({
    findUnique: async ({ where }: Row) => t[name].find(r => match(name, r, where)) ?? null,
    findFirst: async ({ where }: Row) => t[name].find(r => match(name, r, where)) ?? null,
    findMany: async ({ where }: Row = {}) => t[name].filter(r => match(name, r, where)),
    count: async ({ where }: Row = {}) => t[name].filter(r => match(name, r, where)).length,
    create: async ({ data }: Row) => { const r = { id: `${name}-${++seq}`, tags: [], macRandomised: false, mergedIntoId: null, validTo: null, ...defaults(), ...data }; t[name].push(r); return r },
    update: async ({ where, data }: Row) => { const r = t[name].find(x => match(name, x, where))!; Object.assign(r, data); return r },
    updateMany: async ({ where, data }: Row) => { const rs = t[name].filter(r => match(name, r, where)); rs.forEach(r => Object.assign(r, data)); return { count: rs.length } },
  })
  const prisma = {
    asset: model('asset'), assetAddress: model('assetAddress'), securityEvent: model('securityEvent'),
  }
  return { prisma, t }
}
