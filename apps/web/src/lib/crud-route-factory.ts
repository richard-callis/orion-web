import { NextRequest, NextResponse } from 'next/server'
import type { ZodType } from 'zod'
import { prisma } from '@/lib/db'
import { parseBodyOrError } from '@/lib/validate'
import { requireServiceAuth } from '@/lib/auth'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Caller = any

export function makeCrudRoutes(config: {
  model: string | { findMany: (args: any) => Promise<unknown>; create: (args: any) => Promise<unknown> }
  createSchema: ZodType
  requireAuth?: boolean                  // default true
  include?: object
  orderBy?: object | object[]
  listFilters?: string[]                 // query param names forwarded as where filters
  take?: number                          // default 500
  scopeByCreatedBy?: boolean             // if true, non-admin/non-service GET is scoped to caller's records
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  transformData?: (data: any, caller: Caller) => Record<string, unknown>
  afterCreate?: (record: unknown, caller: Caller) => Promise<void>
}) {
  const needsAuth = config.requireAuth !== false
  // A Prisma model name, or an object with the two calls for rows that are more than one model.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const delegate = (): any => typeof config.model === 'string' ? (prisma as any)[config.model] : config.model

  return {
    GET: async (req: NextRequest) => {
      const caller: Caller = needsAuth ? await requireServiceAuth(req) : null
      const isService = caller === null && needsAuth
      const where: Record<string, unknown> = {}
      if (config.listFilters?.length) {
        const url = new URL(req.url)
        for (const f of config.listFilters) {
          const v = url.searchParams.get(f)
          if (v != null) where[f] = v
        }
      }
      // SOC2: scope list to the caller's own records unless they are admin or service/gateway
      if (config.scopeByCreatedBy && !isService && caller && caller.role !== 'admin') {
        where.createdBy = caller.id
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const records = await delegate().findMany({
        ...(Object.keys(where).length ? { where } : {}),
        ...(config.orderBy !== undefined ? { orderBy: config.orderBy } : {}),
        ...(config.include ? { include: config.include } : {}),
        take: config.take ?? 500,
      })
      return NextResponse.json(records)
    },

    POST: async (req: NextRequest) => {
      let caller: Caller = null
      if (needsAuth) {
        try {
          caller = await requireServiceAuth(req)
        } catch {
          return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
        }
        // SOC2 [M5]: session callers need write access — readonly users could
        // previously create notes/bugs/epics through every factory-built route.
        if (caller && caller.role === 'readonly') {
          return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
        }
      }
      const result = await parseBodyOrError(req, config.createSchema)
      if ('error' in result) return result.error

      const raw = result.data as Record<string, unknown>
      const data = config.transformData ? config.transformData(raw, caller) : raw

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const record = await delegate().create({
        data,
        ...(config.include ? { include: config.include } : {}),
      })

      if (config.afterCreate) {
        await config.afterCreate(record, caller).catch(() => {})
      }

      return NextResponse.json(record, { status: 201 })
    },
  }
}
