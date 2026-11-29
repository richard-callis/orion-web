import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from './dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))

import { checkWindows, observe, redfishPower } from './dco-power'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const events = (type?: string) => h.db.t.securityEvent.filter((e: any) => !type || e.type === type)
const mkAsset = (data: object = {}) => h.db.prisma.asset.create({ data: { key: `mac:${Math.random()}`, kind: 'nas', name: 'nas', primaryIp: '10.0.0.7', firstSeen: T0, ...data } })
const probe = async (id: string, reachable: boolean | null, min: number, power: 'on' | 'off' | null = null) =>
  observe({ ...(await h.db.prisma.asset.findUnique({ where: { id } })) }, { reachable, power }, at(min)) // a copy, as Prisma returns
const mkWindow = async (assetId: string, data: object = {}) => h.db.prisma.powerWindow.create({ data: { assetId, name: 'nas-backup', ownerRef: 'systemd:backup-window@mgmt', maxDurationMin: 120, graceMin: 30, heartbeatEveryMin: 5, ...data } })
const mkRun = (windowId: string, data: object = {}) => h.db.prisma.powerWindowRun.create({ data: { windowId, openedAt: at(0), lastHeartbeatAt: at(0), status: 'open', ...data } })

beforeEach(() => { h.db = fakeDb() })

describe('host state machine', () => {
  it('an always_on asset is down after 3 failed probes: one event, one state change, no event before the third', async () => {
    const a = await mkAsset({ expectedPower: 'always_on', state: 'up', stateSince: at(-10) })
    await probe(a.id, false, 1); await probe(a.id, false, 2)
    expect(events()).toEqual([])
    await probe(a.id, false, 3); await probe(a.id, false, 4)
    expect(events('dco.host.down')).toHaveLength(1)
    expect(events('dco.host.down')[0]).toMatchObject({ severity: 60, source: 'power_probe', title: 'Host down', dedupKey: `dco.host.down:${a.id}:${at(3).toISOString()}` })
    expect(events('dco.host.down')[0].rawEvent).toMatchObject({ assetId: a.id, src_ip: '10.0.0.7' })
    expect(h.db.t.assetStateChange).toHaveLength(1)
  })

  it('a successful probe resets the count, and recovery retitles the outage event', async () => {
    const a = await mkAsset({ expectedPower: 'always_on', state: 'up', stateSince: at(-10) })
    await probe(a.id, false, 1); await probe(a.id, false, 2); await probe(a.id, true, 3)
    await probe(a.id, false, 4); await probe(a.id, false, 5)
    expect(events()).toEqual([])
    await probe(a.id, false, 6); await probe(a.id, true, 16)
    expect(events('dco.host.down')).toHaveLength(1)
    expect(events('dco.host.down')[0].title).toBe('Host down (recovered after 10 min)')
    expect(events('dco.host.down')[0].rawEvent.recoveredAt).toEqual(at(16))
  })

  it('a probe that is not always_on, or a muted asset, raises no host.down; a BMC "off" is down at once', async () => {
    const m = await mkAsset({ expectedPower: 'always_on', state: 'up', stateSince: at(-10), muteUntil: at(60) })
    for (const i of [1, 2, 3]) await probe(m.id, false, i)
    const s = await mkAsset({ expectedPower: 'scheduled', state: 'up', stateSince: at(-10) })
    await probe(s.id, false, 1, 'off')
    expect(events()).toEqual([])
    expect(h.db.t.asset.find((x: any) => x.id === s.id)).toMatchObject({ state: 'down', powerState: 'off' })
  })

  it('a scheduled asset up past the grace with no open run is unplanned_up once; an open or just-closed window keeps it quiet', async () => {
    const a = await mkAsset({ expectedPower: 'scheduled' })
    await probe(a.id, true, 0)
    await probe(a.id, true, 20)
    expect(events()).toEqual([])
    await probe(a.id, true, 31); await probe(a.id, true, 32)
    expect(events('dco.power.unplanned_up')).toHaveLength(1)
    expect(events('dco.power.unplanned_up')[0]).toMatchObject({ severity: 60, dedupKey: `dco.power.unplanned_up:${a.id}:${at(0).toISOString()}` })

    const b = await mkAsset({ expectedPower: 'scheduled' })
    const w = await mkWindow(b.id)
    const run = await mkRun(w.id)
    await probe(b.id, true, 0); await probe(b.id, true, 90)
    expect(events('dco.power.unplanned_up')).toHaveLength(1) // window open: planned
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { closedAt: at(100), status: 'closed' } })
    await probe(b.id, true, 120) // closed 20 min ago: inside the grace
    expect(events('dco.power.unplanned_up')).toHaveLength(1)
    await probe(b.id, true, 131) // never shut down
    expect(events('dco.power.unplanned_up')).toHaveLength(2)
  })
})

describe('power windows', () => {
  const setup = async (run: object = {}, win: object = {}) => {
    const a = await mkAsset({ expectedPower: 'scheduled' })
    const w = await mkWindow(a.id, win)
    return { a, w, run: await mkRun(w.id, run) }
  }

  it('a healthy open window raises nothing', async () => {
    const { run } = await setup({ lastHeartbeatAt: at(100) })
    await checkWindows(at(101))
    expect(events()).toEqual([])
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).status).toBe('open')
  })

  it('orphaned: heartbeats stopped (the timer host rebooted) alerts after 3 intervals, before the window is overdue', async () => {
    const { run } = await setup({ lastHeartbeatAt: at(10) })
    await checkWindows(at(24)) // 14 min: not yet
    expect(events()).toEqual([])
    await checkWindows(at(26))
    expect(events('dco.power.window')).toHaveLength(1)
    expect(events('dco.power.window')[0]).toMatchObject({ severity: 50, title: 'Power window orphaned · owner heartbeat lost: nas-backup', dedupKey: `dco.power.window:${run.id}` })
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).status).toBe('orphaned')
  })

  it('overdue: past min(expectedOffAt, openedAt + maxDuration) + grace; one event per run that escalates its title when the heartbeat is lost too', async () => {
    const { a, run } = await setup({ expectedOffAt: at(60), lastHeartbeatAt: at(0) })
    for (let m = 1; m <= 14; m++) { await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: at(m) } }); await checkWindows(at(m)) }
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: at(91) } })
    await checkWindows(at(90)) // 60 + 30 grace: exactly at the limit is not overdue
    expect(events()).toEqual([])
    await checkWindows(at(92))
    expect(events('dco.power.window')).toHaveLength(1)
    expect(events('dco.power.window')[0].title).toBe('Power window overdue: nas-backup')
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).status).toBe('overdue')
    await checkWindows(at(200)) // heartbeat lost as well
    expect(events('dco.power.window')).toHaveLength(1)
    expect(events('dco.power.window')[0]).toMatchObject({ title: 'Power window overdue · owner heartbeat lost: nas-backup' })
    expect(events('dco.power.window')[0].rawEvent).toMatchObject({ assetId: a.id, runId: run.id, overdue: true, orphaned: true })
  })

  it('maxDurationMin bounds a run with no expectedOffAt; a closed run and a muted asset raise nothing', async () => {
    const { run } = await setup({ lastHeartbeatAt: at(150) }, { maxDurationMin: 120 })
    await checkWindows(at(151)) // 120 + 30 grace = 150
    expect(events('dco.power.window')).toHaveLength(1)
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { closedAt: at(152), status: 'closed' } })
    await checkWindows(at(400))
    expect(events()).toHaveLength(1)
    h.db.t.securityEvent.length = 0
    const muted = await mkAsset({ muteUntil: at(1000) })
    const mw = await mkWindow(muted.id)
    await mkRun(mw.id)
    await checkWindows(at(400))
    expect(events()).toEqual([])
  })

  it('no title carries "scan" from a window name, owner, asset name or device report', async () => {
    await setup({}, { name: 'port_scan scan', ownerRef: 'scan' })
    await checkWindows(at(500))
    const b = await mkAsset({ name: 'scan-host', expectedPower: 'scheduled' })
    const c = await mkAsset({ name: 'scan-host', expectedPower: 'always_on', state: 'up', stateSince: at(0) })
    await probe(b.id, true, 0); await probe(b.id, true, 60)
    for (const m of [1, 2, 3]) await probe(c.id, false, m)
    expect(events().length).toBeGreaterThan(1)
    for (const e of events()) expect(e.title).not.toMatch(/scan/)
  })
})

describe('power window follow-ups', () => {
  const setup = async (run: object = {}, win: object = {}) => {
    const a = await mkAsset({ expectedPower: 'scheduled', state: 'up', stateSince: at(-10) })
    const w = await mkWindow(a.id, win)
    return { a, w, run: await mkRun(w.id, run) }
  }

  it('an orphaned run is closed when its scheduled asset goes down; a later unplanned power-on past the grace raises unplanned_up', async () => {
    const { a, run } = await setup({ lastHeartbeatAt: at(0) })
    await checkWindows(at(20))
    expect(events('dco.power.window')).toHaveLength(1)
    await probe(a.id, null, 21, 'off')
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id)).toMatchObject({ status: 'closed', closedAt: at(21), detail: { closeReason: 'asset went down' } })
    const before = events('dco.power.window')[0].lastSeen
    await checkWindows(at(60)) // a closed run is not refreshed
    expect(events('dco.power.window')[0].lastSeen).toEqual(before)
    await probe(a.id, true, 100)
    await probe(a.id, true, 131) // up 31 min, no run
    expect(events('dco.power.unplanned_up')).toHaveLength(1)
  })

  it('a healthy run survives its asset being down while heartbeats continue; no unplanned_up after it is back up', async () => {
    const { a, run } = await setup({ lastHeartbeatAt: at(0) })
    for (const m of [1, 2, 3]) { await probe(a.id, false, m); await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: at(m) } }) }
    expect(h.db.t.asset.find((x: any) => x.id === a.id).state).toBe('down')
    await checkWindows(at(4))
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id)).toMatchObject({ status: 'open' })
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).closedAt).toBeFalsy()
    await probe(a.id, true, 5)
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: at(40) } })
    await probe(a.id, true, 40)
    expect(events('dco.power.unplanned_up')).toEqual([])
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).closedAt).toBeFalsy()
  })

  it('a run that turns orphaned after its asset is already down is closed by checkWindows', async () => {
    const { a, run } = await setup({ lastHeartbeatAt: at(0) })
    await probe(a.id, null, 1, 'off')
    await checkWindows(at(20))
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id)).toMatchObject({ status: 'closed', closedAt: at(20), detail: { closeReason: 'asset went down' } })
    expect(events('dco.power.window')).toEqual([])
  })

  it('a state change from the k8s inventory is recorded with that origin', async () => {
    const a = await mkAsset({ expectedPower: 'always_on', state: 'up', stateSince: at(-10) })
    for (const m of [1, 2, 3]) await observe({ ...(await h.db.prisma.asset.findUnique({ where: { id: a.id } })) }, { reachable: false, power: null }, at(m), 'k8s_inventory')
    expect(h.db.t.assetStateChange[0]).toMatchObject({ source: 'k8s_inventory', reason: 'k8s NotReady' })
  })

  it('a repeat unplanned period after a later window has its own event', async () => {
    const { a, run } = await setup()
    await probe(a.id, true, 0)
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { closedAt: at(100), status: 'closed' } })
    await probe(a.id, true, 131)
    const run2 = await mkRun((await h.db.prisma.powerWindow.findMany({ where: { assetId: a.id } }))[0].id, { openedAt: at(200) })
    await h.db.prisma.powerWindowRun.update({ where: { id: run2.id }, data: { closedAt: at(300), status: 'closed' } })
    await probe(a.id, true, 340)
    expect(events('dco.power.unplanned_up').map((e: any) => e.dedupKey)).toEqual([`dco.power.unplanned_up:${a.id}:${at(100).toISOString()}`, `dco.power.unplanned_up:${a.id}:${at(300).toISOString()}`])
  })

  it('resumed heartbeats retitle the orphaned event once; the run is open again', async () => {
    const { run } = await setup({ lastHeartbeatAt: at(0) })
    await checkWindows(at(20))
    await h.db.prisma.powerWindowRun.update({ where: { id: run.id }, data: { lastHeartbeatAt: at(21) } })
    await checkWindows(at(22)); await checkWindows(at(23))
    expect(events('dco.power.window')).toHaveLength(1)
    expect(events('dco.power.window')[0]).toMatchObject({ title: 'Power window orphaned (heartbeat resumed): nas-backup' })
    expect(events('dco.power.window')[0].rawEvent.resumedAt).toEqual(at(22))
    expect(h.db.t.powerWindowRun.find((r: any) => r.id === run.id).status).toBe('open')
  })

  it('the window name joins the title only as a short slug: names with "scan" or spaces are dropped', async () => {
    for (const name of ['nas-scan', 'port_scan scan', 'has space', 'x'.repeat(65), 'Upper']) {
      h.db.t.securityEvent.length = 0
      await setup({ lastHeartbeatAt: at(0) }, { name })
      await checkWindows(at(20))
      expect(events('dco.power.window').at(-1).title).toBe('Power window orphaned · owner heartbeat lost')
      h.db.t.powerWindowRun.length = 0
    }
  })

  it('a device-chosen asset name or IP containing "scan" never reaches a title', async () => {
    const a = await mkAsset({ name: 'port_scan scan', primaryIp: 'scan.example', expectedPower: 'always_on', state: 'up', stateSince: at(0) })
    for (const m of [1, 2, 3]) await probe(a.id, false, m)
    expect(events('dco.host.down')).toHaveLength(1)
    expect(events('dco.host.down')[0].title).toBe('Host down')
    expect(events('dco.host.down')[0].rawEvent.src_ip).toBe('scan.example')
  })
})

describe('Redfish', () => {
  const http = (map: Record<string, { status: number; body: unknown }>) => vi.fn(async (r: { path: string; headers: Record<string, string> }) => {
    const hit = map[r.path]
    return { status: hit?.status ?? 404, headers: {}, body: JSON.stringify(hit?.body ?? {}) }
  })
  const auth = { username: 'ro', password: 'pw' }

  it('reads PowerState of the first system with GET and basic auth only', async () => {
    const on = http({ '/redfish/v1/Systems': { status: 200, body: { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] } }, '/redfish/v1/Systems/1': { status: 200, body: { PowerState: 'On' } } })
    expect(await redfishPower(on, auth)).toBe('on')
    expect(on.mock.calls.every(c => (c[0] as any).method === 'GET')).toBe(true)
    expect((on.mock.calls[0][0] as any).headers.Authorization).toBe(`Basic ${Buffer.from('ro:pw').toString('base64')}`)
    const off = http({ '/redfish/v1/Systems': { status: 200, body: { Members: [{ '@odata.id': '/redfish/v1/Systems/1' }] } }, '/redfish/v1/Systems/1': { status: 200, body: { PowerState: 'Off' } } })
    expect(await redfishPower(off, auth)).toBe('off')
  })

  it('unreachable, unauthorised or odd answers are null, and a member link outside /redfish/v1/Systems/ is never followed', async () => {
    expect(await redfishPower(http({}), auth)).toBeNull()
    expect(await redfishPower(vi.fn(async () => { throw new Error('ECONNREFUSED') }), auth)).toBeNull()
    const evil = http({ '/redfish/v1/Systems': { status: 200, body: { Members: [{ '@odata.id': '/api/other' }] } } })
    expect(await redfishPower(evil, auth)).toBeNull()
    expect(evil).toHaveBeenCalledTimes(1)
  })
})
