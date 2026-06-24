import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { applyWorkspaceRuntimeEvent, recordWorkspaceRuntimeError } from "./workspaceRuntimeState";

function createRepository(dbPath: string): AgentChatRepository {
  const db = openAgentChatDatabase(dbPath);
  seedDevelopmentData(db, "/tmp/agentchat-runtime-state-test");

  return new AgentChatRepository(db);
}

describe("workspace runtime state", () => {
  it("records restart recovery injection failures as visible workspace errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-runtime-state-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const changedGroups: string[] = [];

    try {
      const repository = createRepository(dbPath);

      recordWorkspaceRuntimeError(
        repository,
        (groupId) => changedGroups.push(groupId),
        "ws-claude",
        "AgentChat recovery history injection failed: tmux session missing"
      );

      const claude = repository.getSnapshot().agents.find((agent) => agent.agentId === "claude");

      expect(claude?.status).toBe("error");
      expect(claude?.runtimeDetail).toBe("AgentChat recovery history injection failed: tmux session missing");
      expect(repository.getWorkspaceSession("ws-claude")?.lastError).toBe(
        "AgentChat recovery history injection failed: tmux session missing"
      );
      expect(changedGroups).toEqual(["group-agentchat-product"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies provider runtime lifecycle events through the same snapshot path", () => {
    const dir = mkdtempSync(join(tmpdir(), "agentchat-runtime-state-"));
    const dbPath = join(dir, "agentchat.sqlite");
    const changedGroups: string[] = [];

    try {
      const repository = createRepository(dbPath);

      applyWorkspaceRuntimeEvent(repository, (groupId) => changedGroups.push(groupId), {
        workspaceSessionId: "ws-codex",
        terminalId: "terminal-codex",
        status: "online",
        processId: 1234,
        seen: true
      });

      let codex = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");
      expect(codex?.status).toBe("online");
      expect(codex?.runtimeDetail).toBeUndefined();

      applyWorkspaceRuntimeEvent(repository, (groupId) => changedGroups.push(groupId), {
        workspaceSessionId: "ws-codex",
        terminalId: "terminal-codex",
        status: "error",
        processId: null,
        error: "provider exited with code 1"
      });

      codex = repository.getSnapshot().agents.find((agent) => agent.agentId === "codex");
      expect(codex?.status).toBe("error");
      expect(codex?.runtimeDetail).toBe("provider exited with code 1");
      expect(changedGroups).toEqual(["group-agentchat-product", "group-agentchat-product"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
