/**
 * System Epic seeding — runs on startup via instrumentation.ts.
 *
 * Seeds a permanent "System" epic with features that system agents use as
 * their communication space. All records are created idempotently (by title
 * for the epic/features, by featureId for rooms) so restarts are safe.
 *
 * Structure:
 *   Epic: "System"
 *     Feature: "Health"      → ChatRoom for Pulse reports + cluster health tasks
 *     Feature: "Operations"  → ChatRoom for Alpha/Veritas cycle summaries
 *     Feature: "Maintenance" → ChatRoom for scheduled upkeep, upgrades, patches
 *     Feature: "Security"    → ChatRoom for Warden incident triage + action proposals
 *     Feature: "Execution"   → ChatRoom for tool execution approval gating
 *
 * After seeding, room IDs are stored in SystemSetting:
 *   system.room.health      → ChatRoom ID for the Health feature
 *   system.room.operations  → ChatRoom ID for the Operations feature
 *   system.room.maintenance → ChatRoom ID for the Maintenance feature
 *   system.room.security    → ChatRoom ID for the Security feature
 *   system.room.execution   → ChatRoom ID for the Execution feature
 *
 * The worker reads these settings and injects them into each watcher's
 * enriched prompt so agents always know where to post.
 */

import { prisma } from './db'
import type { Prisma } from '@prisma/client'

interface SystemFeatureDef {
  title:       string
  description: string
  settingKey:  string   // SystemSetting key where the room ID is stored
  agents:      string[] // agent displayNames to add as members
}

const SYSTEM_FEATURES: SystemFeatureDef[] = [
  {
    title:       'Health',
    description: 'Cluster health monitoring. Pulse posts ingress and SSL status reports here. Fix tasks are tracked in this feature.',
    settingKey:  'system.room.health',
    agents:      ['Pulse', 'Alpha', 'Sentinel'],
  },
  {
    title:       'Operations',
    description: 'Day-to-day operational activity. Alpha and Veritas post cycle summaries here.',
    settingKey:  'system.room.operations',
    agents:      ['Alpha', 'Veritas', 'Mentor'],
  },
  {
    title:       'Maintenance',
    description: 'Scheduled maintenance, upgrades, and routine housekeeping tasks.',
    settingKey:  'system.room.maintenance',
    agents:      ['Alpha', 'Warden', 'Archivist'],
  },
  {
    title:       'Security',
    description: 'SIEM incident management. Warden posts incident triage summaries and proposed actions here.',
    settingKey:  'system.room.security',
    agents:      ['Warden'],
  },
  {
    title:       'Execution',
    description: 'Tool execution approval and gating. Warden approves/denies risky tool calls from agents and system services.',
    settingKey:  'system.room.execution',
    agents:      ['Warden'],
  },
]

export async function ensureSystemEpic(): Promise<void> {
  try {
    // 1. Upsert the System epic (match by title)
    let epic = await prisma.epic.findFirst({ where: { title: 'System' } })
    if (!epic) {
      epic = await prisma.epic.create({
        data: {
          title:       'System',
          description: 'Reserved for system-level operations. Features here are owned by system agents — Alpha, Veritas, Pulse, and other persistent watchers.',
          status:      'active',
          createdBy:   'system',
        },
      })
      console.log(`[seed] Created System epic (${epic.id})`)
    }

    for (const def of SYSTEM_FEATURES) {
      // 2. Upsert feature (match by epicId + title)
      let feature = await prisma.feature.findFirst({
        where: { epicId: epic.id, title: def.title },
      })
      if (!feature) {
        feature = await prisma.feature.create({
          data: {
            epicId:      epic.id,
            title:       def.title,
            description: def.description,
            status:      'active',
            createdBy:   'system',
            // Plan is required before tasks can be created under a feature.
            // System features are managed by system agents — no manual planning needed.
            plan:        'System-managed feature. Tasks are created automatically by system agents (Pulse, Alpha, Warden). No manual planning required.',
          },
        })
        console.log(`[seed] Created System feature: ${def.title} (${feature.id})`)
      } else if (!feature.plan) {
        // Backfill plan for existing System features that were created before this seed ran
        await prisma.feature.update({
          where: { id: feature.id },
          data:  { plan: 'System-managed feature. Tasks are created automatically by system agents (Pulse, Alpha, Warden). No manual planning required.' },
        })
      }

      // 3. Upsert ChatRoom (@@unique on featureId guarantees one room per feature)
      let room = await prisma.chatRoom.findFirst({ where: { featureId: feature.id } })
      if (!room) {
        room = await prisma.chatRoom.create({
          data: {
            name:       `System — ${def.title}`,
            description: def.description,
            type:       'ops',
            featureId:  feature.id,
            epicId:     epic.id,
            createdBy:  'system',
          },
        })
        console.log(`[seed] Created system chatroom: ${room.name} (${room.id})`)
      }

      // 4. Store room ID in SystemSetting so the worker can inject it into watch prompts
      await prisma.systemSetting.upsert({
        where:  { key: def.settingKey },
        update: { value: room.id },
        create: { key: def.settingKey, value: room.id },
      })

      // 5. Add system agents as members (skip if already a member)
      const agentRecords = await prisma.agent.findMany({
        where: { name: { in: def.agents } },
        select: { id: true, name: true },
      })

      for (const agent of agentRecords) {
        await prisma.chatRoomMember.upsert({
          where:  { roomId_agentId: { roomId: room.id, agentId: agent.id } },
          update: {},
          create: { roomId: room.id, agentId: agent.id, role: 'member' },
        })
      }

      // 5b. Active admins are real members of system rooms (rooms are members-only,
      //     with no admin bypass), so they see Execution approvals, Security, etc.
      await addActiveAdminsToRoom(room.id)
    }

    // 5c. Feature rooms with no human creator and no human member (created by the worker
    //     or a gateway-token call) hold agents' task progress: mark them adminManaged, so
    //     syncSystemRoomMembership keeps their admin members in line with roles, and add
    //     the active admins. Rooms already marked are skipped (one backfill per room).
    //     A creator that is neither a user nor an agent (e.g. a deleted agent) counts too,
    //     as long as no human ever posted in the room.
    const agentIds = (await prisma.agent.findMany({ select: { id: true } })).map(a => a.id)
    const userIds = (await prisma.user.findMany({ select: { id: true } })).map(u => u.id)
    const orphanRooms = await prisma.chatRoom.findMany({
      where:  {
        type: 'feature',
        OR: [
          { createdBy: 'system' },
          { createdBy: { in: agentIds } },
          { createdBy: { notIn: userIds }, messages: { none: { senderType: 'human' } } },
        ],
        members: { none: { userId: { not: null } } },
      },
      select: { id: true, metadata: true },
    })
    for (const r of orphanRooms) {
      const meta = (r.metadata ?? {}) as Record<string, unknown>
      if (meta.adminManaged === true) continue
      await prisma.chatRoom.update({ where: { id: r.id }, data: { metadata: { ...meta, adminManaged: true } as Prisma.InputJsonValue } })
      await addActiveAdminsToRoom(r.id)
    }
    // 6. Seed default ORION system service URLs (create-only — admin can override via UI)
    //    Uses internal Docker network hostnames so checks work from inside the container.
    const systemServices: Record<string, string> = {
      'system.service.orion':  'http://orion:3000',
      'system.service.gitea':  'http://gitea:3000',
      'system.service.vault':  'http://vault-proxy:8200',
    }
    for (const [key, value] of Object.entries(systemServices)) {
      const existing = await prisma.systemSetting.findUnique({ where: { key } })
      if (!existing) {
        await prisma.systemSetting.create({ data: { key, value } })
        console.log(`[seed] Registered system service: ${key} → ${value}`)
      }
    }
  } catch (err) {
    console.error('[seed] Failed to seed system epic:', err instanceof Error ? err.message : err)
  }
}

/**
 * Make every active admin a member of a room with no human creator (system rooms,
 * agent-created feature rooms), so those rooms are still readable by someone.
 */
export async function addActiveAdminsToRoom(roomId: string): Promise<void> {
  const admins = await prisma.user.findMany({ where: { role: 'admin', active: true }, select: { id: true } })
  for (const admin of admins) {
    await prisma.chatRoomMember.upsert({
      where:  { roomId_userId: { roomId, userId: admin.id } },
      update: {},
      create: { roomId, userId: admin.id, role: 'member' },
    })
  }
}

const SYSTEM_ROOM_KEYS = SYSTEM_FEATURES.map(f => f.settingKey)

/**
 * Keep a user's admin-granted room membership in line with their role: an active
 * admin is a member of every system room and every adminManaged feature room (see
 * step 5c); anyone else is removed from them. Call it wherever a user is created,
 * promoted, demoted or deactivated.
 */
export async function syncSystemRoomMembership(userId: string, isActiveAdmin: boolean): Promise<void> {
  const settings = await prisma.systemSetting.findMany({ where: { key: { in: SYSTEM_ROOM_KEYS } } })
  const roomIds = settings.map(s => s.value).filter((v): v is string => typeof v === 'string')
  // Agent-only feature rooms whose admin members follow the admin role (see step 5c).
  const managed = await prisma.chatRoom.findMany({
    where:  { metadata: { path: ['adminManaged'], equals: true } },
    select: { id: true },
  })
  roomIds.push(...managed.map(r => r.id))
  if (!isActiveAdmin) {
    if (roomIds.length) await prisma.chatRoomMember.deleteMany({ where: { userId, roomId: { in: roomIds } } })
    return
  }
  for (const roomId of roomIds) {
    await prisma.chatRoomMember.upsert({
      where:  { roomId_userId: { roomId, userId } },
      update: {},
      create: { roomId, userId, role: 'member' },
    })
  }
}

/**
 * Look up a system room ID by its setting key.
 * Returns null if the system epic hasn't been seeded yet.
 */
export async function getSystemRoomId(key: 'system.room.health' | 'system.room.operations' | 'system.room.maintenance' | 'system.room.security'): Promise<string | null> {
  const setting = await prisma.systemSetting.findUnique({ where: { key } })
  return typeof setting?.value === 'string' ? setting.value : null
}

/**
 * Returns all three system room IDs as a keyed object.
 * Missing rooms return null — callers should handle gracefully.
 */
export async function getSystemRooms(): Promise<Record<string, string | null>> {
  const settings = await prisma.systemSetting.findMany({
    where: { key: { in: ['system.room.health', 'system.room.operations', 'system.room.maintenance', 'system.room.security'] } },
  })
  const map: Record<string, string | null> = {
    'system.room.health':      null,
    'system.room.operations':  null,
    'system.room.maintenance': null,
    'system.room.security':    null,
  }
  for (const s of settings) {
    if (typeof s.value === 'string') map[s.key] = s.value
  }
  return map
}
