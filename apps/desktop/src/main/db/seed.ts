import { and, count, eq } from "drizzle-orm";

import type { AgentChatDb } from "./database";
import {
  agentParticipants,
  adapterConfigs,
  agents,
  channelMembers,
  channels,
  deliveryReceipts,
  groupMembers,
  groups,
  messages,
  workspaceSessions
} from "./schema";

const now = Date.now();
const userId = "user-local";
const groupId = "group-agentchat-product";
const mainChannelId = "main";
const demoProbeJson = JSON.stringify({
  ok: false,
  seededDemo: true,
  reason: "Demo contact only. Run Agent Directory probe to verify this provider before adding it to a new project."
});

const agentSeed = [
  {
    id: "codex",
    displayName: "Codex",
    kind: "codex",
    initials: "CX",
    color: "#2563eb",
    provider: "codex",
    command: "codex",
    args: [],
    status: "online"
  },
  {
    id: "claude",
    displayName: "Claude Code",
    kind: "claude_code",
    initials: "CC",
    color: "#7c3aed",
    provider: "claude",
    command: "claude",
    args: [],
    status: "online"
  },
  {
    id: "hermes",
    displayName: "Hermes",
    kind: "hermes",
    initials: "HM",
    color: "#0891b2",
    provider: "hermes",
    command: "hermes",
    args: [],
    status: "online"
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    kind: "opencode",
    initials: "OC",
    color: "#ca8a04",
    provider: "opencode",
    command: "opencode",
    args: [],
    status: "online"
  }
];

const participantSeed = agentSeed.map((agent) => ({
  id: `participant-${agent.id}`,
  agentId: agent.id,
  alias: agent.displayName,
  initials: agent.initials,
  color: agent.color
}));

const channelSeed = [
  {
    id: mainChannelId,
    type: "main",
    name: "main",
    parentChannelId: null
  },
  {
    id: "release-risk-review",
    type: "subgroup",
    name: "release-risk-review",
    parentChannelId: mainChannelId
  },
  {
    id: "cli-bridge",
    type: "subgroup",
    name: "cli-bridge",
    parentChannelId: mainChannelId
  }
];

const messageSeed = [
  {
    id: "msg-101",
    senderType: "user",
    senderId: userId,
    body: "Codex，先把 AgentChat 的 Milestone 0 和 Milestone 1 跑起来。界面先像 Slack/Discord，delivery detail 要按每条消息展示。",
    createdAt: now - 1000 * 60 * 20,
    receipts: [
      ["participant-codex", "codex", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 19, null, null],
      ["participant-claude", "claude", "queued", "waiting for agc ready", null, null, null],
      ["participant-hermes", "hermes", "queued", "session offline", null, null, null],
      ["participant-opencode", "opencode", "failed", "stdin write failed", null, now - 1000 * 60 * 18, "stdin write failed"]
    ] as const
  },
  {
    id: "msg-102",
    senderType: "participant",
    senderId: "participant-codex",
    senderParticipantId: "participant-codex",
    sourceWorkspaceSessionId: "ws-codex",
    body: "收到。我会先建立 Electron/React/TypeScript 桌面骨架，再用 mock data 做 Slack/Discord-like 主界面。细节执行留在 workspace。",
    createdAt: now - 1000 * 60 * 15,
    receipts: [
      ["participant-claude", "claude", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 14, null, null],
      ["participant-hermes", "hermes", "queued", "session offline", null, null, null],
      ["participant-opencode", "opencode", "skipped", "skipped by user; history has a gap", null, null, null]
    ] as const
  },
  {
    id: "msg-103",
    senderType: "participant",
    senderId: "participant-claude",
    senderParticipantId: "participant-claude",
    sourceWorkspaceSessionId: "ws-claude",
    body: "我建议右侧面板只显示 agent 聚合状态；Skip/Retry 的主入口放在每条消息自己的 delivery detail 里，避免变成全局 inbox。",
    createdAt: now - 1000 * 60 * 9,
    receipts: [
      ["participant-codex", "codex", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 8, null, null],
      ["participant-hermes", "hermes", "queued", "session offline", null, null, null]
    ] as const
  }
];

export function seedDevelopmentData(db: AgentChatDb, projectPath: string): void {
  const existing = db.select({ value: count() }).from(groups).get();

  if ((existing?.value ?? 0) > 0) {
    ensureDefaultRealAgentAdapters(db);
    ensureDefaultParticipants(db, projectPath);
    return;
  }

  db.insert(groups)
    .values({
      id: groupId,
      name: "AgentChat Product Design",
      description: "Boss-facing project group for AgentChat V1 development.",
      projectPath,
      createdByUserId: userId,
      createdAt: now,
      updatedAt: now
    })
    .run();

  db.insert(groupMembers)
    .values([
      { groupId, memberType: "user", memberId: userId, role: "owner", joinedAt: now },
      ...participantSeed.map((participant) => ({
        groupId,
        memberType: "participant",
        memberId: participant.id,
        role: "member",
        joinedAt: now
      }))
    ])
    .run();

  db.insert(adapterConfigs)
    .values(
      agentSeed.map((agent) => ({
        id: `adapter-${agent.id}`,
        agentId: agent.id,
        name: agent.displayName,
        mode: "tmux",
        provider: agent.provider,
        command: agent.command,
        argsJson: JSON.stringify(agent.args),
        lastProbeJson: demoProbeJson,
        supportsMcp: true,
        createdAt: now,
        updatedAt: now
      }))
    )
    .run();

  db.insert(agentParticipants)
    .values(
      participantSeed.map((participant) => ({
        id: participant.id,
        groupId,
        agentId: participant.agentId,
        alias: participant.alias,
        initials: participant.initials,
        color: participant.color,
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now
      }))
    )
    .run();

  db.insert(agents)
    .values(
      agentSeed.map((agent) => ({
        id: agent.id,
        displayName: agent.displayName,
        kind: agent.kind,
        adapterConfigId: `adapter-${agent.id}`,
        color: agent.color,
        initials: agent.initials,
        createdAt: now,
        updatedAt: now
      }))
    )
    .run();

  db.insert(channels)
    .values(
      channelSeed.map((channel) => ({
        id: channel.id,
        groupId,
        type: channel.type,
        name: channel.name,
        createdByType: "user",
        createdById: userId,
        parentChannelId: channel.parentChannelId,
        createdAt: now
      }))
    )
    .run();

  db.insert(channelMembers)
    .values(
      channelSeed.flatMap((channel) => [
        { channelId: channel.id, memberType: "user", memberId: userId, joinedAt: now },
        ...participantSeed.map((participant) => ({
          channelId: channel.id,
          memberType: "participant",
          memberId: participant.id,
          joinedAt: now
        }))
      ])
    )
    .run();

  db.insert(workspaceSessions)
    .values(
      participantSeed.map((participant) => ({
        id: `ws-${participant.agentId}`,
        groupId,
        agentId: participant.agentId,
        participantId: participant.id,
        adapterConfigId: `adapter-${participant.agentId}`,
        cwd: projectPath,
        status: agentSeed.find((agent) => agent.id === participant.agentId)?.status ?? "online",
        terminalId: `terminal-${participant.agentId}`,
        createdAt: now,
        updatedAt: now
      }))
    )
    .run();

  db.insert(messages)
    .values(
      messageSeed.map((message) => ({
        id: message.id,
        groupId,
        channelId: mainChannelId,
        senderType: message.senderType,
        senderId: message.senderId,
        senderParticipantId: "senderParticipantId" in message ? message.senderParticipantId : null,
        senderDisplayName:
          "senderParticipantId" in message
            ? participantSeed.find((participant) => participant.id === message.senderParticipantId)?.alias
            : "Leileqi",
        senderInitials:
          "senderParticipantId" in message
            ? participantSeed.find((participant) => participant.id === message.senderParticipantId)?.initials
            : "LQ",
        senderColor:
          "senderParticipantId" in message
            ? participantSeed.find((participant) => participant.id === message.senderParticipantId)?.color
            : "#111827",
        sourceWorkspaceSessionId: "sourceWorkspaceSessionId" in message ? message.sourceWorkspaceSessionId : null,
        body: message.body,
        bodyFormat: "plain",
        createdAt: message.createdAt
      }))
    )
    .run();

  db.insert(deliveryReceipts)
    .values(
      messageSeed.flatMap((message) =>
        message.receipts.map(([participantId, agentId, status, reason, deliveredAt, failedAt, lastError]) => ({
          id: `receipt-${message.id}-${participantId}`,
          messageId: message.id,
          groupId,
          channelId: mainChannelId,
          agentId,
          participantId,
          workspaceSessionId: `ws-${agentId}`,
          status,
          reason,
          attemptCount: status === "failed" ? 1 : 0,
          deliveredAt,
          failedAt,
          skippedAt: status === "skipped" ? message.createdAt + 1000 : null,
          lastError,
          createdAt: message.createdAt,
          updatedAt: message.createdAt
        }))
      )
    )
    .run();

  db.select().from(groups).where(eq(groups.id, groupId)).get();
}

function ensureDefaultRealAgentAdapters(db: AgentChatDb): void {
  if (process.env.AGENTCHAT_PRESERVE_ADAPTERS === "1") {
    return;
  }

  for (const agent of agentSeed) {
    const existing = db.select().from(adapterConfigs).where(eq(adapterConfigs.id, `adapter-${agent.id}`)).get();
    const lastProbeJson = existing?.lastProbeJson && isSeedProbeJson(existing.lastProbeJson) ? demoProbeJson : existing?.lastProbeJson;

    db.update(adapterConfigs)
      .set({
        name: agent.displayName,
        mode: "tmux",
        provider: agent.provider,
        command: agent.command,
        argsJson: JSON.stringify(agent.args),
        lastProbeJson,
        supportsMcp: true,
        updatedAt: Date.now()
      })
      .where(eq(adapterConfigs.id, `adapter-${agent.id}`))
      .run();
  }
}

function isSeedProbeJson(value: string): boolean {
  try {
    const parsed = JSON.parse(value) as { seeded?: unknown; seededDemo?: unknown };

    return parsed.seeded === true || parsed.seededDemo === true;
  } catch {
    return false;
  }
}

function ensureDefaultParticipants(db: AgentChatDb, projectPath: string): void {
  const group = db.select().from(groups).where(eq(groups.id, groupId)).get();

  if (!group) {
    return;
  }

  const mainChannels = db.select().from(channels).where(eq(channels.groupId, groupId)).all();

  for (const participant of participantSeed) {
    const existingParticipant = db.select().from(agentParticipants).where(eq(agentParticipants.id, participant.id)).get();

    if (!existingParticipant) {
      db.insert(agentParticipants)
        .values({
          id: participant.id,
          groupId,
          agentId: participant.agentId,
          alias: participant.alias,
          initials: participant.initials,
          color: participant.color,
          createdByUserId: userId,
          createdAt: Date.now(),
          updatedAt: Date.now()
        })
        .run();
    }

    const existingWorkspace = db.select().from(workspaceSessions).where(eq(workspaceSessions.id, `ws-${participant.agentId}`)).get();

    if (!existingWorkspace) {
      db.insert(workspaceSessions)
        .values({
          id: `ws-${participant.agentId}`,
          groupId,
          agentId: participant.agentId,
          participantId: participant.id,
          adapterConfigId: `adapter-${participant.agentId}`,
          cwd: group.projectPath ?? projectPath,
          status: "offline",
          terminalId: `terminal-${participant.agentId}`,
          createdAt: Date.now(),
          updatedAt: Date.now()
        })
        .run();
    } else if (!existingWorkspace.participantId) {
      db.update(workspaceSessions)
        .set({
          participantId: participant.id,
          updatedAt: Date.now()
        })
        .where(eq(workspaceSessions.id, existingWorkspace.id))
        .run();
    }

    const groupMembership = db
      .select()
      .from(groupMembers)
      .where(eq(groupMembers.memberId, participant.id))
      .get();

    if (!groupMembership) {
      db.insert(groupMembers)
        .values({
          groupId,
          memberType: "participant",
          memberId: participant.id,
          role: "member",
          joinedAt: Date.now()
        })
        .run();
    }

    for (const channel of mainChannels) {
      const existingChannelMember = db
        .select()
        .from(channelMembers)
        .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participant.id)))
        .get();

      if (!existingChannelMember) {
        db.insert(channelMembers)
          .values({
            channelId: channel.id,
            memberType: "participant",
            memberId: participant.id,
            joinedAt: Date.now()
          })
          .run();
      }
    }
  }
}
