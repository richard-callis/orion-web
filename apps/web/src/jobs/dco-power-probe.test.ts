import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeDb } from '@/lib/security/dco-fake-db.testutil'

const h = vi.hoisted(() => ({ db: null as any, tcp: vi.fn(), redfish: vi.fn() }))
vi.mock('@/lib/db', () => ({ get prisma() { return h.db.prisma } }))
vi.mock('@/lib/vault', () => ({ readVaultSecret: vi.fn(async () => ({ username: 'ro', password: 'pw' })) }))
vi.mock('@/lib/security/dco-power', async orig => ({ ...(await orig<object>()), tcpProbe: h.tcp, redfishPower: h.redfish, bmcHttp: () => vi.fn() }))

import { runPowerProbe } from './dco-power-probe'

const T0 = new Date('2026-11-28T10:00:00Z')
const at = (min: number) => new Date(T0.getTime() + min * 60_000)
const events = () => h.db.t.securityEvent

beforeEach(() => {
  h.db = fakeDb()
  h.db.prisma.sourceHealth = { upsert: vi.fn(async () => ({})), deleteMany: vi.fn(async () => ({ count: 0 })) }
  h.db.prisma.powerWindowRun.count = async () => h.db.t.powerWindowRun.filter((r: any) => !r.closedAt).length
  h.tcp.mockReset(); h.redfish.mockReset()
})

describe('power probe job', () => {
  it('writes nothing while no asset has a probe and no window is open, and drops the health rows', async () => {
    await h.db.prisma.asset.create({ data: { key: 'a', kind: 'host', name: 'a' } })
    expect(await runPowerProbe(at(0))).toBe('skipped')
    expect(h.db.prisma.sourceHealth.upsert).not.toHaveBeenCalled()
    expect(h.db.prisma.sourceHealth.deleteMany).toHaveBeenCalled()
    expect(h.tcp).not.toHaveBeenCalled()
  })

  it('TCP + BMC for the same host feed one state machine: one event, and the BMC saying off wins at once', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'a', kind: 'nas', name: 'nas', primaryIp: '10.0.0.7', expectedPower: 'always_on', state: 'up', stateSince: at(-5), probe: { tcpPort: 443, bmcRef: 'bmc.example.com' } } })
    h.tcp.mockResolvedValue(false); h.redfish.mockResolvedValue('off')
    await runPowerProbe(at(0)); await runPowerProbe(at(1))
    expect(events().filter((e: any) => e.type === 'dco.host.down')).toHaveLength(1)
    expect(h.db.t.asset.find((x: any) => x.id === a.id)).toMatchObject({ state: 'down', powerState: 'off' })
    expect(h.db.prisma.sourceHealth.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { source: 'bmc' }, update: { lastSeenAt: at(1) } }))
  })

  it('a BMC that cannot be reached is not a failed probe and does not refresh bmc health', async () => {
    await h.db.prisma.asset.create({ data: { key: 'a', kind: 'nas', name: 'nas', expectedPower: 'always_on', state: 'up', stateSince: at(-5), probe: { bmcRef: 'bmc.example.com' } } })
    h.redfish.mockResolvedValue(null)
    for (const m of [0, 1, 2, 3]) await runPowerProbe(at(m))
    expect(events()).toEqual([])
    expect(h.db.prisma.sourceHealth.upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { source: 'bmc' }, update: {} }))
  })

  it('checks open windows even with no probed asset', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'a', kind: 'nas', name: 'nas' } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), lastHeartbeatAt: at(0), status: 'open' } })
    expect(await runPowerProbe(at(30))).toBe('ok')
    expect(events()[0]).toMatchObject({ type: 'dco.power.window', title: 'Power window orphaned · owner heartbeat lost: w' })
  })

  it('an invalid probe is skipped with a warning: the other probes and the window checks still run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bad = await h.db.prisma.asset.create({ data: { key: 'b', kind: 'nas', name: 'b', primaryIp: '10.0.0.8', expectedPower: 'always_on', probe: { tcpPort: 70000 } } })
    await h.db.prisma.asset.create({ data: { key: 'g', kind: 'nas', name: 'g', primaryIp: '10.0.0.9', expectedPower: 'always_on', state: 'up', stateSince: at(-5), probe: { tcpPort: 22 } } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: bad.id, name: 'w', ownerRef: 'o', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), lastHeartbeatAt: at(0), status: 'open' } })
    h.tcp.mockResolvedValue(true)
    expect(await runPowerProbe(at(30))).toBe('ok')
    expect(h.tcp).toHaveBeenCalledTimes(1)
    expect(h.tcp).toHaveBeenCalledWith('10.0.0.9', 22)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(bad.id))
    expect(events().map((e: any) => e.type)).toEqual(['dco.power.window'])
    warn.mockRestore()
  })

  it('an asset whose probe throws does not stop the other assets or the window checks', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await h.db.prisma.asset.create({ data: { key: 'a', kind: 'nas', name: 'a', primaryIp: '10.0.0.7', expectedPower: 'always_on', state: 'up', stateSince: at(-5), probe: { tcpPort: 22 } } })
    await h.db.prisma.asset.create({ data: { key: 'b', kind: 'nas', name: 'b', primaryIp: '10.0.0.8', expectedPower: 'always_on', state: 'up', stateSince: at(-5), probe: { tcpPort: 22 } } })
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: (h.db.t.asset[0]).id, name: 'w', ownerRef: 'o', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), lastHeartbeatAt: at(0), status: 'open' } })
    h.tcp.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(true)
    expect(await runPowerProbe(at(30))).toBe('ok')
    expect(h.tcp).toHaveBeenCalledTimes(2)
    expect(events().map((e: any) => e.type)).toEqual(['dco.power.window'])
    err.mockRestore()
  })

  it('drops the bmc health row once no probe has a bmcRef, and the power_probe row once no probe is left', async () => {
    const a = await h.db.prisma.asset.create({ data: { key: 'a', kind: 'nas', name: 'a', primaryIp: '10.0.0.7', probe: { tcpPort: 22 } } })
    h.tcp.mockResolvedValue(true)
    await runPowerProbe(at(0))
    expect(h.db.prisma.sourceHealth.deleteMany).toHaveBeenCalledWith({ where: { source: 'bmc' } })
    expect(h.db.prisma.sourceHealth.deleteMany).not.toHaveBeenCalledWith({ where: { source: 'power_probe' } })
    h.db.t.asset.find((x: any) => x.id === a.id).probe = null
    const w = await h.db.prisma.powerWindow.create({ data: { assetId: a.id, name: 'w', ownerRef: 'o', maxDurationMin: 60, graceMin: 30, heartbeatEveryMin: 5 } })
    await h.db.prisma.powerWindowRun.create({ data: { windowId: w.id, openedAt: at(0), lastHeartbeatAt: at(0), status: 'open' } })
    await runPowerProbe(at(1)) // a run is open, so the job continues, with no probe left
    expect(h.db.prisma.sourceHealth.deleteMany).toHaveBeenCalledWith({ where: { source: 'power_probe' } })
  })
})
