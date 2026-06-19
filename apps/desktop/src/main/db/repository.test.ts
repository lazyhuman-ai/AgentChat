import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { openAgentChatDatabase } from "./database";
import { AgentChatRepository } from "./repository";
import { seedDevelopmentData } from "./seed";

function createRepository(dbPath: string, projectPath = "/tmp/agentchat-test-project"): AgentChatRepository {
  const db = openAgentChatDatabase(dbPath);
  seedDevelopmentData(db, projectPath);

  return new AgentChatRepository(db);
}

describe("AgentChatRepository", () => {
  it("seeds the V1 model and preserves user-created messages after reopening SQLite", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const firstRepository = createRepository(dbPath);
      const firstSnapshot = firstRepository.getSnapshot();
      const mainChannel = firstSnapshot.channels.find((channel) => channel.id === "main");

      expect(firstSnapshot.projects).toHaveLength(1);
      expect(firstSnapshot.channels).toHaveLength(3);
      expect(firstSnapshot.agents.map((agent) => agent.name)).toEqual([
        "Codex",
        "Claude Code",
        "Hermes",
        "OpenCode"
      ]);
      expect(firstSnapshot.messages).toHaveLength(3);
      expect(mainChannel).toBeDefined();

      firstRepository.createUserMessage({
        groupId: firstSnapshot.activeGroupId,
        channelId: mainChannel?.id ?? "main",
        body: "Persistence smoke message from Vitest."
      });

      const reopenedRepository = createRepository(dbPath);
      const reopenedSnapshot = reopenedRepository.getSnapshot();
      const persistedMessage = reopenedSnapshot.messages.find((message) =>
        message.body.includes("Persistence smoke message from Vitest.")
      );

      expect(persistedMessage).toBeDefined();
      expect(persistedMessage?.receipts).toHaveLength(4);
      expect(persistedMessage?.receipts.every((receipt) => receipt.state === "unread")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips and retries one delivery receipt without changing sibling receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const initialSnapshot = repository.getSnapshot();
      const failedReceipt = initialSnapshot.messages
        .flatMap((message) => message.receipts)
        .find((receipt) => receipt.state === "failed");

      expect(failedReceipt).toBeDefined();

      const skippedSnapshot = repository.skipDeliveryReceipt(failedReceipt?.id ?? "");
      const skippedReceipt = skippedSnapshot.messages
        .flatMap((message) => message.receipts)
        .find((receipt) => receipt.id === failedReceipt?.id);
      const untouchedReadReceipt = skippedSnapshot.messages
        .flatMap((message) => message.receipts)
        .find((receipt) => receipt.id !== failedReceipt?.id && receipt.state === "read");

      expect(skippedReceipt?.state).toBe("skipped");
      expect(skippedReceipt?.detail).toContain("history has a gap");
      expect(untouchedReadReceipt?.state).toBe("read");

      const retriedSnapshot = repository.retryDeliveryReceipt(failedReceipt?.id ?? "");
      const retriedReceipt = retriedSnapshot.messages
        .flatMap((message) => message.receipts)
        .find((receipt) => receipt.id === failedReceipt?.id);

      expect(retriedReceipt?.state).toBe("unread");
      expect(retriedReceipt?.detail).toBe("queued for retry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns parent-group scoped workspace launch info for an agent", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const launchInfo = repository.getWorkspaceLaunchInfo("codex");

      expect(launchInfo).toMatchObject({
        agentId: "codex",
        agentName: "Codex",
        agentCommand: "codex",
        agentArgs: [],
        groupId: "group-agentchat-product",
        workspaceSessionId: "ws-codex"
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates project groups with their own channels, members, and workspace sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const projectPath = join(dir, "new-project");

    try {
      const repository = createRepository(dbPath);
      const createdSnapshot = repository.createGroup({
        name: "Launch Plan",
        projectPath
      });
      const mainChannel = createdSnapshot.channels.find((channel) => channel.type === "main");
      const launchInfo = repository.getWorkspaceLaunchInfo("codex", createdSnapshot.activeGroupId);

      expect(createdSnapshot.activeGroupId).not.toBe("group-agentchat-product");
      expect(createdSnapshot.projects).toHaveLength(2);
      expect(createdSnapshot.projects.find((project) => project.name === "Launch Plan")?.active).toBe(true);
      expect(createdSnapshot.channels).toHaveLength(1);
      expect(mainChannel?.name).toBe("main");
      expect(createdSnapshot.agents).toHaveLength(4);
      expect(launchInfo).toMatchObject({
        agentId: "codex",
        groupId: createdSnapshot.activeGroupId,
        projectPath,
        workspaceSessionId: `ws-${createdSnapshot.activeGroupId}-codex`
      });

      const messageSnapshot = repository.createUserMessage({
        groupId: createdSnapshot.activeGroupId,
        channelId: mainChannel?.id ?? "",
        body: "New project group delivery smoke."
      });
      const message = messageSnapshot.messages.find((candidate) => candidate.body.includes("New project group delivery smoke."));

      expect(message?.receipts).toHaveLength(4);
      expect(message?.receipts.find((receipt) => receipt.agentId === "codex")?.workspace).toBe(
        `terminal-${createdSnapshot.activeGroupId}-codex`
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("delivers queued workspace messages as one unread batch and marks receipts read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const initialSnapshot = repository.getSnapshot();
      const mainChannel = initialSnapshot.channels.find((channel) => channel.id === "main");

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: mainChannel?.id ?? "main",
        body: "Codex should receive this through agc ready."
      });

      let deliveredBatch = "";
      const deliveredSnapshot = await repository.deliverQueuedWorkspaceMessages("ws-codex", (_workspaceSessionId, batchText) => {
        deliveredBatch = batchText;
      });
      const deliveredMessage = deliveredSnapshot.messages.find((message) =>
        message.body.includes("Codex should receive this through agc ready.")
      );
      const codexReceipt = deliveredMessage?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(deliveredBatch).toContain("--- AgentChat unread batch ---");
      expect(deliveredBatch).toContain("## Channel: main");
      expect(deliveredBatch).toContain("Codex should receive this through agc ready.");
      expect(codexReceipt?.state).toBe("read");
      expect(codexReceipt?.detail).toBe("delivered through terminal stdin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks queued workspace messages failed when stdin write fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const initialSnapshot = repository.getSnapshot();

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: "Codex write failure smoke."
      });

      const failedSnapshot = await repository.deliverQueuedWorkspaceMessages("ws-codex", () => {
        throw new Error("terminal offline");
      });
      const failedMessage = failedSnapshot.messages.find((message) => message.body.includes("Codex write failure smoke."));
      const codexReceipt = failedMessage?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(codexReceipt?.state).toBe("failed");
      expect(codexReceipt?.detail).toBe("stdin write failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stores long messages under the project .agentchat directory and sends a file path in the batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const projectPath = join(dir, "project");

    try {
      const repository = createRepository(dbPath, projectPath);
      const initialSnapshot = repository.getSnapshot();
      const longBody = `Long design note\n\n${"AgentChat message delivery details.\n".repeat(180)}`;

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: longBody
      });

      let deliveredBatch = "";
      await repository.deliverQueuedWorkspaceMessages("ws-codex", (_workspaceSessionId, batchText) => {
        deliveredBatch = batchText;
      });

      const pathMatch = deliveredBatch.match(/Full content is saved at:\n(?<path>.+\.md)/);

      expect(deliveredBatch).toContain("This message is too long to inline.");
      expect(pathMatch?.groups?.path).toContain(join(projectPath, ".agentchat", "messages"));
      expect(pathMatch?.groups?.path ? existsSync(pathMatch.groups.path) : false).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates agent subgroups with creator inclusion, initial receipts, and parent system notification", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const snapshot = repository.createSubgroup({
        groupId: "group-agentchat-product",
        creatorAgentId: "codex",
        creatorWorkspaceSessionId: "ws-codex",
        name: "release-hardening",
        memberAgentIds: ["claude"],
        message: "Claude, please review release hardening. Context: package and delivery smoke."
      });
      const subgroup = snapshot.channels.find((channel) => channel.name === "release-hardening");
      const initialMessage = snapshot.messages.find(
        (message) => message.channelId === subgroup?.id && message.body.includes("please review release hardening")
      );
      const parentNotification = snapshot.messages.find(
        (message) => message.channelId === "main" && message.body.includes("created subgroup #release-hardening")
      );

      expect(subgroup).toMatchObject({
        type: "subgroup",
        groupId: "group-agentchat-product"
      });
      expect(initialMessage?.author).toBe("Codex");
      expect(initialMessage?.source).toBe("via workspace #codex");
      expect(initialMessage?.receipts).toHaveLength(1);
      expect(initialMessage?.receipts[0]).toMatchObject({
        agentId: "claude",
        state: "unread"
      });
      expect(initialMessage?.receipts.some((receipt) => receipt.agentId === "codex")).toBe(false);
      expect(parentNotification).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects subgroup members outside the parent group", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);

      expect(() =>
        repository.createSubgroup({
          groupId: "group-agentchat-product",
          creatorAgentId: "codex",
          creatorWorkspaceSessionId: "ws-codex",
          name: "invalid-member",
          memberAgentIds: ["not-a-member"],
          message: "This should fail."
        })
      ).toThrow("Subgroup members must already be parent group members");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
