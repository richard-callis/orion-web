// Bugs as tasks against a real PostgreSQL: the migration, the bugs API and recovery.
// Skipped unless ORION_TEST_DATABASE_URL points at a throwaway, migrated database
// (setup as in lib/agent-filters.db.test.ts).
import { describe, it, expect, vi, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/db', async () => {
  const { PrismaClient } = await import('@prisma/client')
  const { PrismaPg } = await import('@prisma/adapter-pg')
  return { prisma: new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.ORION_TEST_DATABASE_URL }) }) }
})
vi.mock('ioredis', () => ({ default: class { constructor() { throw new Error('no redis in tests') } } }))
vi.mock('@/lib/auth', () => ({ requireServiceAuth: async () => null }))

import { Client } from 'pg'
import { prisma } from '@/lib/db'
import { recoverStuckTasks } from '@/worker/recovery'
import { GET as listTasks } from '@/app/api/tasks/route'
import { POST } from '@/app/api/bugs/route'
import { GET, PUT, DELETE } from '@/app/api/bugs/[id]/route'

const url = process.env.ORION_TEST_DATABASE_URL

describe.skipIf(!url)('bugs as tasks against PostgreSQL', () => {
  const prefix = `bugdb-${Date.now()}-`
  const request = (body?: object, path = '') =>
    new Request(`http://example.com/${path}`, body && { method: 'POST', body: JSON.stringify(body) }) as never
  const params = (id: string) => ({ params: Promise.resolve({ id }) })
  const taskOf = (id: string) => prisma.task.findFirstOrThrow({ where: { bug: { id } } })

  afterAll(async () => {
    await prisma.task.deleteMany({ where: { title: { startsWith: prefix } } })
    await prisma.$disconnect()
  })

  it('migrates a bug in every state, twice, and the API answers as before', async () => {
    const at = new Date('2026-01-02T03:04:05.000Z')
    const states = { open: 'pending', triaged: 'pending', in_progress: 'in_progress', resolved: 'done', closed: 'done', wont_fix: 'done' }
    const before = []
    for (const status of Object.keys(states)) { // rows as the old code wrote them: no task
      const { taskId: _none, ...old } = await prisma.bug.create({
        data: { title: prefix + status, description: 'd', status, severity: 'critical', createdAt: at, updatedAt: at },
      })
      before.push({ ...old, assignedUser: null })
    }
    const sql = readFileSync(join(__dirname, '../../prisma/migrations/t20270101120000_bug_tasks/migration.sql'), 'utf8')
    const client = new Client({ connectionString: url })
    await client.connect()
    await client.query(sql)
    await client.query(sql)
    await client.end()

    for (const old of before) {
      expect(await taskOf(old.id)).toMatchObject({
        kind: 'bug', title: old.title, description: 'd', priority: 'urgent', createdAt: at, updatedAt: at,
        status: states[old.status as keyof typeof states], metadata: { bugStatus: old.status },
      })
      const now = await (await GET(request(), params(old.id))).json()
      expect(now).toStrictEqual(JSON.parse(JSON.stringify(old)))
      expect((await prisma.bug.findUniqueOrThrow({ where: { id: old.id } })).title).toBe(old.title)
    }
    expect(await prisma.task.count({ where: { title: { startsWith: prefix } } })).toBe(before.length)
  })

  it('creates, updates and deletes both rows through the API', async () => {
    const res = await POST(request({ title: `${prefix}new`, severity: 'high', area: 'Auth' }))
    const bug = await res.json()
    expect(res.status).toBe(201)
    expect(bug).toMatchObject({ title: `${prefix}new`, status: 'open', severity: 'high', area: 'Auth', reportedBy: 'admin', assignedUser: null })
    expect(bug).not.toHaveProperty('taskId')
    expect(await taskOf(bug.id)).toMatchObject({ kind: 'bug', status: 'pending', priority: 'high' })

    const updated = await (await PUT(request({ status: 'closed', severity: 'low' }), params(bug.id))).json()
    expect(updated).toMatchObject({ status: 'closed', severity: 'low', title: `${prefix}new` })
    const task = await taskOf(bug.id)
    expect(task).toMatchObject({ status: 'done', priority: 'high', metadata: { bugStatus: 'closed' } })

    const listed = await (await listTasks(request(undefined, '?limit=1000'))).json()
    expect(listed.filter((t: { kind: string }) => t.kind === 'bug')).toEqual([])
    const bugTasks = await (await listTasks(request(undefined, '?kind=bug'))).json()
    expect(bugTasks.map((t: { id: string }) => t.id)).toContain(task.id)

    await DELETE(request(), params(bug.id))
    expect(await prisma.task.findUnique({ where: { id: task.id } })).toBeNull()
    expect(await prisma.bug.findUnique({ where: { id: bug.id } })).toBeNull()
  })

  it('recovers a stale bug only if a worker claimed it', async () => {
    const old = new Date(Date.now() - 24 * 3_600_000)
    const stale = (name: string, data: object) =>
      prisma.task.create({ data: { title: prefix + name, status: 'in_progress', updatedAt: old, ...data } })
    const rows = [
      await stale('unclaimed-bug', { kind: 'bug' }),
      await stale('claimed-bug', { kind: 'bug', claimedBy: 'w', heartbeatAt: old }),
      await stale('plain-task', {}),
    ]
    await recoverStuckTasks()
    const after = await Promise.all(rows.map(r => prisma.task.findUniqueOrThrow({ where: { id: r.id } })))
    expect(after.map(t => t.status)).toEqual(['in_progress', 'pending', 'pending'])
  })
})
