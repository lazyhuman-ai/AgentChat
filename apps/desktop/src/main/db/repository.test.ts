import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { openAgentChatDatabase } from "./database";
import { AgentChatRepository } from "./repository";
import { seedDevelopmentData } from "./seed";
import { adapterConfigs, deliveryReceipts } from "./schema";

function createRepository(dbPath: string, projectPath = "/tmp/agentchat-test-project"): AgentChatRepository {
  const db = openAgentChatDatabase(dbPath);
  seedDevelopmentData(db, projectPath);

  return new AgentChatRepository(db);
}

function createVerifiedPresetForTest(repository: AgentChatRepository, provider: "codex" | "claude" | "hermes" | "opencode") {
  const displayName = provider === "claude" ? "Claude Code Verified" : `${provider[0].toUpperCase()}${provider.slice(1)} Verified`;
  const directory = repository.createAgentDirectoryItem({
    displayName,
    kind: provider === "claude" ? "claude_code" : provider,
    adapter: {
      mode: "tmux",
      provider,
      command: provider === "claude" ? "claude" : provider,
      args: [],
      supportsMcp: true,
      lastProbeJson: JSON.stringify({
        ok: true,
        provider,
        command: provider === "claude" ? "claude" : provider,
        args: [],
        preflight: { ok: true },
        resume: { ok: true }
      })
    }
  });

  const created = directory.find((agent) => agent.displayName === displayName);

  if (!created) {
    throw new Error(`Failed to create verified test preset: ${provider}`);
  }

  return created;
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

  it("returns parent-group scoped workspace launch info for a verified project participant", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const projectPath = join(dir, "verified-launch-project");

    try {
      const repository = createRepository(dbPath);
      const verifiedCodex = createVerifiedPresetForTest(repository, "codex");
      const groupSnapshot = repository.createGroup({
        name: "Verified Launch",
        projectPath
      });
      const participantSnapshot = repository.addAgentParticipant({
        groupId: groupSnapshot.activeGroupId,
        agentId: verifiedCodex.id,
        alias: "Codex Verified Launch"
      });
      const participant = participantSnapshot.agents.find((agent) => agent.name === "Codex Verified Launch");
      const launchInfo = repository.getWorkspaceLaunchInfo(participant?.participantId ?? "", groupSnapshot.activeGroupId);

      expect(launchInfo).toMatchObject({
        agentId: verifiedCodex.id,
        agentName: "Codex Verified Launch",
        participantId: participant?.participantId,
        agentProvider: "codex",
        agentMode: "tmux",
        agentCommand: "codex",
        agentArgs: [],
        groupId: groupSnapshot.activeGroupId,
        workspaceSessionId: `ws-${participant?.participantId}`
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("generates and reuses a Claude Code external provider session id for launch", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const verifiedClaude = createVerifiedPresetForTest(repository, "claude");
      const groupSnapshot = repository.createGroup({
        name: "Claude Session Identity",
        projectPath: join(dir, "claude-session-project")
      });
      const participantSnapshot = repository.addAgentParticipant({
        groupId: groupSnapshot.activeGroupId,
        agentId: verifiedClaude.id,
        alias: "Claude Session Owner"
      });
      const participant = participantSnapshot.agents.find((agent) => agent.name === "Claude Session Owner");
      const firstLaunch = repository.getWorkspaceLaunchInfo(participant?.participantId ?? "", groupSnapshot.activeGroupId);
      const secondLaunch = repository.getWorkspaceLaunchInfo(participant?.participantId ?? "", groupSnapshot.activeGroupId);
      const session = firstLaunch?.workspaceSessionId ? repository.getWorkspaceSession(firstLaunch.workspaceSessionId) : undefined;

      expect(firstLaunch?.agentProvider).toBe("claude");
      expect(firstLaunch?.externalSessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(secondLaunch?.externalSessionId).toBe(firstLaunch?.externalSessionId);
      expect(session?.externalSessionId).toBe(firstLaunch?.externalSessionId);
      expect(session?.externalSessionMetaJson).toContain("stable-provider-session-id");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not treat stale ok-only probe JSON as verified for directory display or project membership", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const db = openAgentChatDatabase(dbPath);
      seedDevelopmentData(db, "/tmp/agentchat-test-project");
      db.update(adapterConfigs)
        .set({
          lastProbeJson: JSON.stringify({ ok: true })
        })
        .where(eq(adapterConfigs.id, "adapter-codex"))
        .run();

      const repository = new AgentChatRepository(db);
      const codexContact = repository.getAgentDirectory().find((agent) => agent.id === "codex");

      expect(codexContact?.verified).toBe(false);
      expect(repository.getWorkspaceLaunchInfo("codex", "group-agentchat-product")).toBeUndefined();
      expect(() =>
        repository.addAgentParticipant({
          groupId: "group-agentchat-product",
          agentId: "codex",
          alias: "Codex Fake Verified"
        })
      ).toThrow("Only verified agents can be added to a project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("updates workspace runtime status for agent visibility", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "starting",
        processId: 1234,
        started: true
      });
      let codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");

      expect(codexAgent?.status).toBe("starting");
      expect(codexAgent?.runtimeDetail).toBeUndefined();

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "online",
        processId: 1234,
        seen: true
      });
      codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");

      expect(codexAgent?.status).toBe("online");
      expect(codexAgent?.runtimeDetail).toBeUndefined();

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "error",
        processId: null,
        lastError: "provider exited with code 1"
      });
      codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");

      expect(codexAgent?.status).toBe("error");
      expect(codexAgent?.runtimeDetail).toBe("provider exited with code 1");
      expect(repository.getWorkspaceSession("ws-codex")?.lastError).toBe("provider exited with code 1");

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "starting",
        processId: 5678,
        started: true
      });
      codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");

      expect(codexAgent?.status).toBe("starting");
      expect(codexAgent?.runtimeDetail).toBeUndefined();
      expect(repository.getWorkspaceSession("ws-codex")?.lastError).toBeNull();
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

      expect(createdSnapshot.activeGroupId).not.toBe("group-agentchat-product");
      expect(createdSnapshot.projects).toHaveLength(2);
      expect(createdSnapshot.projects.find((project) => project.name === "Launch Plan")?.active).toBe(true);
      expect(createdSnapshot.channels).toHaveLength(1);
      expect(mainChannel?.name).toBe("main");
      expect(createdSnapshot.agents).toHaveLength(0);

      const verifiedContacts = (["codex", "claude", "hermes", "opencode"] as const).map((provider) =>
        createVerifiedPresetForTest(repository, provider)
      );

      for (const contact of verifiedContacts) {
        repository.addAgentParticipant({
          groupId: createdSnapshot.activeGroupId,
          agentId: contact.id,
          alias: contact.provider === "claude" ? "Claude Code" : contact.provider[0].toUpperCase() + contact.provider.slice(1)
        });
      }

      const participantSnapshot = repository.getSnapshot(createdSnapshot.activeGroupId);
      const launchInfo = repository.getWorkspaceLaunchInfo(participantSnapshot.agents[0]?.id ?? "", createdSnapshot.activeGroupId);

      expect(participantSnapshot.agents).toHaveLength(4);
      expect(launchInfo).toMatchObject({
        agentProvider: "codex",
        groupId: createdSnapshot.activeGroupId,
        projectPath,
        workspaceSessionId: participantSnapshot.agents[0]?.participantId
          ? `ws-${participantSnapshot.agents[0].participantId}`
          : expect.any(String)
      });

      const messageSnapshot = repository.createUserMessage({
        groupId: createdSnapshot.activeGroupId,
        channelId: mainChannel?.id ?? "",
        body: "New project group delivery smoke."
      });
      const message = messageSnapshot.messages.find((candidate) => candidate.body.includes("New project group delivery smoke."));
      const codexParticipant = participantSnapshot.agents.find((agent) => agent.name === "Codex");

      expect(message?.receipts).toHaveLength(4);
      expect(message?.receipts.find((receipt) => receipt.participantId === codexParticipant?.participantId)?.workspace).toContain("terminal-participant-");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses an isolated AgentChat workspace path when a project path is not provided", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const workspaceRoot = join(dir, "agentchat-workspaces");
    const previousRoot = process.env.AGENTCHAT_PROJECTS_DIR;

    process.env.AGENTCHAT_PROJECTS_DIR = workspaceRoot;

    try {
      const repository = createRepository(dbPath);
      const createdSnapshot = repository.createGroup({
        name: "Courier Game Build"
      });
      const createdGroup = repository.getGroup(createdSnapshot.activeGroupId);

      expect(createdGroup?.projectPath).toContain(workspaceRoot);
      expect(createdGroup?.projectPath).toContain("courier-game-build");
      expect(existsSync(createdGroup?.projectPath ?? "")).toBe(true);
      expect(createdGroup?.projectPath).not.toBe(process.cwd());
    } finally {
      if (previousRoot === undefined) {
        delete process.env.AGENTCHAT_PROJECTS_DIR;
      } else {
        process.env.AGENTCHAT_PROJECTS_DIR = previousRoot;
      }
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
      const codexAgent = deliveredSnapshot.agents.find((agent) => agent.agentId === "codex");

      expect(deliveredBatch).toContain("--- AgentChat unread batch ---");
      expect(deliveredBatch).toContain("## Channel: main");
      expect(deliveredBatch).toContain("Codex should receive this through agc ready.");
      expect(codexReceipt?.state).toBe("read");
      expect(codexReceipt?.detail).toBe("delivered through terminal stdin");
      expect(codexAgent?.status).toBe("working");
      expect(codexAgent?.runtimeDetail).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks inactive working workspaces as attention until the agent reports activity or ready", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const now = Date.now();

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "working",
        lastError: null,
        seen: true
      });
      repository.createUserMessage({
        groupId: "group-agentchat-product",
        channelId: "main",
        body: "Codex attention receipt detail smoke."
      });

      expect(repository.markStaleWorkspaceSessionsAttention(10_000, now + 9_000)).toEqual([]);

      const changedGroups = repository.markStaleWorkspaceSessionsAttention(10_000, now + 11_000);
      let codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");
      const codexReceipt = repository
        .getSnapshot()
        .messages.flatMap((message) => message.receipts)
        .find((receipt) => receipt.agentId === "codex" && receipt.state === "unread" && receipt.detail.includes("Attention required"));

      expect(changedGroups).toEqual(["group-agentchat-product"]);
      expect(codexAgent?.status).toBe("attention");
      expect(codexAgent?.runtimeDetail).toContain("Attention required: no workspace activity");
      expect(codexReceipt).toBeDefined();

      repository.recordWorkspaceActivity("ws-codex");
      codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");
      expect(codexAgent?.status).toBe("working");
      expect(codexAgent?.runtimeDetail).toBeUndefined();

      repository.markWorkspaceReady("ws-codex");
      codexAgent = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");
      expect(codexAgent?.status).toBe("online");
      expect(codexAgent?.runtimeDetail).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("treats agc ready with no queued messages as a workspace heartbeat that clears stale runtime errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);

      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "error",
        processId: null,
        lastError: "previous delivery failed"
      });

      const readySnapshot = await repository.deliverQueuedWorkspaceMessages("ws-codex", () => {
        throw new Error("should not write when there are no queued messages");
      });
      const codexAgent = readySnapshot.agents.find((agent) => agent.agentId === "codex");

      expect(codexAgent?.status).toBe("online");
      expect(codexAgent?.runtimeDetail).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds full visible workspace recovery history, persists it, and does not change delivery receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const projectPath = join(dir, "project");

    try {
      const repository = createRepository(dbPath, projectPath);
      const initialSnapshot = repository.getSnapshot();

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: "Codex recovery should include this visible history message."
      });
      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: `Long restart recovery note\n\n${"Recovery must preserve long message file indirection.\n".repeat(180)}`
      });

      const recoveryHistory = repository.buildWorkspaceRecoveryHistory("ws-codex");
      const afterRecoverySnapshot = repository.getSnapshot(initialSnapshot.activeGroupId);
      const message = afterRecoverySnapshot.messages.find((candidate) =>
        candidate.body.includes("Codex recovery should include this visible history message.")
      );
      const codexReceipt = message?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(recoveryHistory).toContain("--- AgentChat workspace restart recovery ---");
      expect(recoveryHistory).toContain("This is recovery context, not new unread messages.");
      expect(recoveryHistory).toContain("## Channel: main");
      expect(recoveryHistory).toContain("Codex recovery should include this visible history message.");
      expect(recoveryHistory).toContain("This message is too long to inline.");
      expect(recoveryHistory).toContain(join(projectPath, ".agentchat", "messages"));
      expect(recoveryHistory).toContain(
        "Delivery state for this workspace: unread/queued; this message may still arrive later through agc ready"
      );
      expect(codexReceipt?.state).toBe("unread");
      const batchDir = join(projectPath, ".agentchat", "batches");
      const batchFiles = readdirSync(batchDir).filter((fileName) => fileName.startsWith("recovery-") && fileName.endsWith(".md"));
      const longMessagePath = recoveryHistory.match(/Full content is saved at:\n(?<path>.+\.md)/)?.groups?.path;

      expect(batchFiles).toHaveLength(1);
      expect(readFileSync(join(batchDir, batchFiles[0]), "utf8")).toBe(recoveryHistory);
      expect(longMessagePath).toContain(join(projectPath, ".agentchat", "messages"));
      expect(longMessagePath ? readFileSync(longMessagePath, "utf8") : "").toContain("Long restart recovery note");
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
      const codexAgent = failedSnapshot.agents.find((agent) => agent.agentId === "codex");

      expect(codexReceipt?.state).toBe("failed");
      expect(codexReceipt?.detail).toBe("terminal offline");
      expect(codexAgent?.status).toBe("error");
      expect(codexAgent?.runtimeDetail).toBe("terminal offline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("increments each delivery receipt attempt count from its own history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const db = openAgentChatDatabase(dbPath);
      seedDevelopmentData(db, "/tmp/agentchat-test-project");
      const repository = new AgentChatRepository(db);
      const initialSnapshot = repository.getSnapshot();

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: "Codex attempt count first message."
      });

      let snapshot = await repository.deliverQueuedWorkspaceMessages("ws-codex", () => {
        throw new Error("first delivery failed");
      });
      const firstReceipt = snapshot.messages
        .find((message) => message.body.includes("Codex attempt count first message."))
        ?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(firstReceipt?.state).toBe("failed");

      repository.retryDeliveryReceipt(firstReceipt?.id ?? "");
      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body: "Codex attempt count second message."
      });

      snapshot = await repository.deliverQueuedWorkspaceMessages("ws-codex", () => {
        throw new Error("second delivery failed");
      });

      const firstReceiptAfterRetry = snapshot.messages
        .find((message) => message.body.includes("Codex attempt count first message."))
        ?.receipts.find((receipt) => receipt.agentId === "codex");
      const secondReceipt = snapshot.messages
        .find((message) => message.body.includes("Codex attempt count second message."))
        ?.receipts.find((receipt) => receipt.agentId === "codex");
      const rows = db
        .select()
        .from(deliveryReceipts)
        .where(inArray(deliveryReceipts.id, [firstReceiptAfterRetry?.id ?? "", secondReceipt?.id ?? ""]))
        .all();
      const attemptById = new Map(rows.map((receipt) => [receipt.id, receipt.attemptCount]));

      expect(attemptById.get(firstReceiptAfterRetry?.id ?? "")).toBe(2);
      expect(attemptById.get(secondReceipt?.id ?? "")).toBe(1);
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

  it("sends Hermes a compact unread batch pointer and stores the full batch under .agentchat", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const projectPath = join(dir, "project");

    try {
      const repository = createRepository(dbPath, projectPath);
      const initialSnapshot = repository.getSnapshot();
      const body = "Hermes must read this exact full-batch instruction from the batch file.";

      repository.createUserMessage({
        groupId: initialSnapshot.activeGroupId,
        channelId: "main",
        body
      });

      let deliveredBatch = "";
      await repository.deliverQueuedWorkspaceMessages("ws-hermes", (_workspaceSessionId, batchText) => {
        deliveredBatch = batchText;
      });

      const pathMatch = deliveredBatch.match(/The full unread batch is saved at:\n(?<path>.+\.md)/);
      const batchPath = pathMatch?.groups?.path;

      expect(deliveredBatch).toContain("Read that file before acting.");
      expect(deliveredBatch).not.toContain(body);
      expect(batchPath).toContain(join(projectPath, ".agentchat", "batches"));
      expect(batchPath ? existsSync(batchPath) : false).toBe(true);
      expect(batchPath ? readFileSync(batchPath, "utf8") : "").toContain(body);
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

  it("limits visible workspace channels and agent sends to actual channel members", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const snapshot = repository.createSubgroup({
        groupId: "group-agentchat-product",
        creatorAgentId: "codex",
        creatorWorkspaceSessionId: "ws-codex",
        name: "claude-only-subgroup",
        memberAgentIds: ["claude"],
        message: "Claude, this subgroup should not be visible to OpenCode."
      });
      const subgroup = snapshot.channels.find((channel) => channel.name === "claude-only-subgroup");

      expect(subgroup).toBeDefined();
      expect(repository.getChannelsForWorkspace("ws-claude").some((channel) => channel.id === subgroup?.id)).toBe(true);
      expect(repository.getChannelsForWorkspace("ws-opencode").some((channel) => channel.id === subgroup?.id)).toBe(false);
      expect(() =>
        repository.createAgentMessage({
          groupId: "group-agentchat-product",
          agentId: "opencode",
          participantId: "participant-opencode",
          workspaceSessionId: "ws-opencode",
          channelId: subgroup?.id ?? "",
          body: "OpenCode should not be able to post into a subgroup it is not a member of."
        })
      ).toThrow("not a member of the target channel");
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

  it("archives subgroup channels and skips their queued receipts", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const db = openAgentChatDatabase(dbPath);
      seedDevelopmentData(db, "/tmp/agentchat-test-project");
      const repository = new AgentChatRepository(db);
      const createdSnapshot = repository.createSubgroup({
        groupId: "group-agentchat-product",
        creatorAgentId: "codex",
        creatorWorkspaceSessionId: "ws-codex",
        name: "archive-me",
        memberAgentIds: ["claude"],
        message: "Claude, this subgroup will be archived."
      });
      const subgroup = createdSnapshot.channels.find((channel) => channel.name === "archive-me");

      expect(subgroup?.memberParticipantIds).toEqual(expect.arrayContaining(["participant-codex", "participant-claude"]));
      expect(subgroup?.memberParticipantIds).toHaveLength(2);

      const archivedSnapshot = repository.archiveChannel("group-agentchat-product", subgroup?.id ?? "");
      const archivedReceiptRows = db
        .select()
        .from(deliveryReceipts)
        .where(eq(deliveryReceipts.channelId, subgroup?.id ?? ""))
        .all();

      expect(archivedSnapshot.channels.some((channel) => channel.id === subgroup?.id)).toBe(false);
      expect(archivedReceiptRows.length).toBeGreaterThan(0);
      expect(archivedReceiptRows.every((receipt) => receipt.status === "skipped")).toBe(true);
      expect(() =>
        repository.createUserMessage({
          groupId: "group-agentchat-product",
          channelId: subgroup?.id ?? "",
          body: "This should not queue into an archived channel."
        })
      ).toThrow("Target channel does not exist in this group");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds and removes subgroup members for future delivery only", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const createdSnapshot = repository.createSubgroup({
        groupId: "group-agentchat-product",
        creatorAgentId: "codex",
        creatorWorkspaceSessionId: "ws-codex",
        name: "membership-edits",
        memberAgentIds: ["claude"],
        message: "Claude only at first."
      });
      const subgroup = createdSnapshot.channels.find((channel) => channel.name === "membership-edits");

      expect(subgroup?.memberParticipantIds).toEqual(expect.arrayContaining(["participant-codex", "participant-claude"]));
      expect(subgroup?.memberParticipantIds).toHaveLength(2);

      const afterAdd = repository.addChannelMember("group-agentchat-product", subgroup?.id ?? "", "participant-opencode");
      const channelAfterAdd = afterAdd.channels.find((channel) => channel.id === subgroup?.id);

      expect(channelAfterAdd?.memberParticipantIds).toContain("participant-opencode");

      repository.createUserMessage({
        groupId: "group-agentchat-product",
        channelId: subgroup?.id ?? "",
        body: "OpenCode should receive this before removal."
      });

      const afterRemove = repository.removeChannelMember("group-agentchat-product", subgroup?.id ?? "", "participant-opencode");
      const channelAfterRemove = afterRemove.channels.find((channel) => channel.id === subgroup?.id);
      const previousMessage = afterRemove.messages.find((message) => message.body.includes("before removal"));
      const skippedOpenCodeReceipt = previousMessage?.receipts.find((receipt) => receipt.participantId === "participant-opencode");

      expect(channelAfterRemove?.memberParticipantIds).not.toContain("participant-opencode");
      expect(skippedOpenCodeReceipt?.state).toBe("skipped");

      const finalSnapshot = repository.createUserMessage({
        groupId: "group-agentchat-product",
        channelId: subgroup?.id ?? "",
        body: "OpenCode should not receive this after removal."
      });
      const finalMessage = finalSnapshot.messages.find((message) => message.body.includes("after removal"));

      expect(finalMessage?.receipts.some((receipt) => receipt.participantId === "participant-opencode")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes project participants from active members and future delivery", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const removedSnapshot = repository.removeParticipantFromGroup("group-agentchat-product", "participant-opencode");
      const mainChannel = removedSnapshot.channels.find((channel) => channel.id === "main");

      expect(removedSnapshot.agents.some((agent) => agent.participantId === "participant-opencode")).toBe(false);
      expect(mainChannel?.memberParticipantIds).not.toContain("participant-opencode");
      expect(repository.getWorkspaceLaunchInfo("participant-opencode", "group-agentchat-product")).toBeUndefined();
      expect(repository.getWorkspaceSession("ws-opencode")?.archivedAt).toBeTruthy();

      const messageSnapshot = repository.createUserMessage({
        groupId: "group-agentchat-product",
        channelId: "main",
        body: "Removed participant should not get a receipt."
      });
      const message = messageSnapshot.messages.find((candidate) => candidate.body.includes("Removed participant"));

      expect(message?.receipts.some((receipt) => receipt.participantId === "participant-opencode")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("archives project groups and falls back to the next active group", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-db-"));
    const dbPath = join(dir, "agentchat.sqlite");

    try {
      const repository = createRepository(dbPath);
      const createdSnapshot = repository.createGroup({
        name: "Archive Project",
        projectPath: join(dir, "archive-project")
      });
      const groupId = createdSnapshot.activeGroupId;
      const archivedSnapshot = repository.archiveGroup(groupId);

      expect(archivedSnapshot.activeGroupId).toBe("group-agentchat-product");
      expect(archivedSnapshot.projects.some((project) => project.id === groupId)).toBe(false);
      expect(repository.getGroup(groupId)?.archivedAt).toBeTruthy();
      expect(repository.getSnapshot(groupId).activeGroupId).toBe("group-agentchat-product");
      expect(() => repository.archiveGroup("group-agentchat-product")).toThrow("Cannot delete the last project group");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
