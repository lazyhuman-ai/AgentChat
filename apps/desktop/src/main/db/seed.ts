import { count, eq } from "drizzle-orm";

import type { AgentChatDb } from "./database";
import {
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

const agentSeed = [
  {
    id: "codex",
    displayName: "Codex",
    kind: "codex",
    initials: "CX",
    color: "#2563eb",
    command: "codex",
    status: "online"
  },
  {
    id: "claude",
    displayName: "Claude Code",
    kind: "claude_code",
    initials: "CC",
    color: "#7c3aed",
    command: "claude",
    status: "unknown"
  },
  {
    id: "hermes",
    displayName: "Hermes",
    kind: "hermes",
    initials: "HM",
    color: "#0891b2",
    command: "hermes",
    status: "offline"
  },
  {
    id: "opencode",
    displayName: "OpenCode",
    kind: "opencode",
    initials: "OC",
    color: "#ca8a04",
    command: "opencode",
    status: "error"
  }
];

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
      ["codex", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 19, null, null],
      ["claude", "queued", "waiting for agc ready", null, null, null],
      ["hermes", "queued", "session offline", null, null, null],
      ["opencode", "failed", "stdin write failed", null, now - 1000 * 60 * 18, "stdin write failed"]
    ] as const
  },
  {
    id: "msg-102",
    senderType: "agent",
    senderId: "codex",
    sourceWorkspaceSessionId: "ws-codex",
    body: "收到。我会先建立 Electron/React/TypeScript 桌面骨架，再用 mock data 做 Slack/Discord-like 主界面。细节执行留在 workspace。",
    createdAt: now - 1000 * 60 * 15,
    receipts: [
      ["claude", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 14, null, null],
      ["hermes", "queued", "session offline", null, null, null],
      ["opencode", "skipped", "skipped by user; history has a gap", null, null, null]
    ] as const
  },
  {
    id: "msg-103",
    senderType: "agent",
    senderId: "claude",
    sourceWorkspaceSessionId: "ws-claude",
    body: "我建议右侧面板只显示 agent 聚合状态；Skip/Retry 的主入口放在每条消息自己的 delivery detail 里，避免变成全局 inbox。",
    createdAt: now - 1000 * 60 * 9,
    receipts: [
      ["codex", "delivered", "delivered through terminal stdin", now - 1000 * 60 * 8, null, null],
      ["hermes", "queued", "session offline", null, null, null]
    ] as const
  }
];

export function seedDevelopmentData(db: AgentChatDb, projectPath: string): void {
  const existing = db.select({ value: count() }).from(groups).get();

  if ((existing?.value ?? 0) > 0) {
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
      ...agentSeed.map((agent) => ({
        groupId,
        memberType: "agent",
        memberId: agent.id,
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
        command: agent.command,
        argsJson: "[]",
        supportsMcp: true,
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
        ...agentSeed.map((agent) => ({
          channelId: channel.id,
          memberType: "agent",
          memberId: agent.id,
          joinedAt: now
        }))
      ])
    )
    .run();

  db.insert(workspaceSessions)
    .values(
      agentSeed.map((agent) => ({
        id: `ws-${agent.id}`,
        groupId,
        agentId: agent.id,
        adapterConfigId: `adapter-${agent.id}`,
        cwd: projectPath,
        status: agent.status,
        terminalId: `terminal-${agent.id}`,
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
        message.receipts.map(([agentId, status, reason, deliveredAt, failedAt, lastError]) => ({
          id: `receipt-${message.id}-${agentId}`,
          messageId: message.id,
          groupId,
          channelId: mainChannelId,
          agentId,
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

