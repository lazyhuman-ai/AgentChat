import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { buildLocalApi } from "./localApi";

interface RunningAgent {
  process: ChildProcessWithoutNullStreams;
  stderr: string;
  stdout: string;
  workspaceSessionId: string;
}

function createVerifiedAutoAgentContact(repository: AgentChatRepository, displayName: string): string {
  const directory = repository.createAgentDirectoryItem({
    displayName: `${displayName} Auto Agent`,
    kind: "custom",
    adapter: {
      mode: "bridge",
      provider: "custom",
      command: process.execPath,
      args: [],
      supportsMcp: true,
      providerVersion: process.version,
      lastProbeJson: JSON.stringify({
        ok: true,
        provider: "custom",
        command: process.execPath,
        args: [],
        preflight: { ok: true },
        resume: {
          ok: true,
          reason: "Auto-agent compatibility helper owns its own session loop."
        }
      })
    }
  });
  const contact = directory.find((agent) => agent.displayName === `${displayName} Auto Agent`);

  if (!contact) {
    throw new Error(`Failed to create auto-agent contact: ${displayName}`);
  }

  return contact.id;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, errorMessage: () => string, timeoutMs = 20_000): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) {
      return;
    }

    await wait(100);
  }

  throw new Error(errorMessage());
}

describe("AgentChat auto-agent loop", () => {
  const agents: RunningAgent[] = [];
  let cleanupDir: string | undefined;

  afterEach(() => {
    for (const agent of agents.splice(0)) {
      agent.process.kill("SIGTERM");
    }

    if (cleanupDir) {
      rmSync(cleanupDir, { recursive: true, force: true });
      cleanupDir = undefined;
    }
  });

  it("runs four workspace agents through three user-message reply rounds", async () => {
    cleanupDir = mkdtempSync(join(tmpdir(), "agentchat-auto-agent-"));
    const db = openAgentChatDatabase(join(cleanupDir, "agentchat.sqlite"));
    seedDevelopmentData(db, join(cleanupDir, "project"));
    const repository = new AgentChatRepository(db);
    const stdinByWorkspace = new Map<string, NodeJS.WritableStream>();
    const api = buildLocalApi(repository, {
      writeToWorkspace: (workspaceSessionId, batchText) => {
        const stdin = stdinByWorkspace.get(workspaceSessionId);

        if (!stdin) {
          throw new Error(`No running auto-agent for workspace ${workspaceSessionId}`);
        }

        stdin.write(`${batchText}\n`);
      }
    });
    const address = await api.listen({ host: "127.0.0.1", port: 0 });
    const emptyGroupSnapshot = repository.createGroup({
      name: "Auto Agent E2E",
      projectPath: join(cleanupDir, "project")
    });
    let groupSnapshot = emptyGroupSnapshot;

    for (const agent of [
      ["Codex"],
      ["Claude Code"],
      ["Hermes"],
      ["OpenCode"]
    ] as const) {
      const contactId = createVerifiedAutoAgentContact(repository, agent[0]);

      groupSnapshot = repository.addAgentParticipant({
        groupId: emptyGroupSnapshot.activeGroupId,
        agentId: contactId,
        alias: agent[0]
      });
    }

    const channelId = groupSnapshot.channels[0]?.id;

    expect(channelId).toBeDefined();

    const cliPath = join(process.cwd(), "..", "agc", "dist", "index.js");

    for (const agent of groupSnapshot.agents) {
      const launchInfo = repository.getWorkspaceLaunchInfo(agent.id, groupSnapshot.activeGroupId);

      expect(launchInfo).toBeDefined();

      const child = spawn(process.execPath, [cliPath, "auto-agent"], {
        env: {
          ...process.env,
          AGENTCHAT_AGENT_ID: agent.agentId,
          AGENTCHAT_AGENT_NAME: agent.name,
          AGENTCHAT_PARTICIPANT_ID: agent.participantId,
          AGENTCHAT_PARTICIPANT_NAME: agent.name,
          AGENTCHAT_API_URL: address,
          AGENTCHAT_AUTH_TOKEN: `local-token-${launchInfo?.workspaceSessionId}`,
          AGENTCHAT_GROUP_ID: groupSnapshot.activeGroupId,
          AGENTCHAT_PROJECT_PATH: join(cleanupDir, "project"),
          AGENTCHAT_WORKSPACE_ID: launchInfo?.workspaceSessionId
        },
        stdio: ["pipe", "pipe", "pipe"]
      });
      const running: RunningAgent = {
        process: child,
        stderr: "",
        stdout: "",
        workspaceSessionId: launchInfo?.workspaceSessionId ?? ""
      };

      child.stdout.on("data", (chunk) => {
        running.stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        running.stderr += chunk.toString();
      });
      agents.push(running);
      stdinByWorkspace.set(running.workspaceSessionId, child.stdin);
    }

    await waitFor(
      () => agents.every((agent) => agent.stdout.includes("AgentChat auto-agent running")),
      () => `Auto agents did not start:\n${agents.map((agent) => agent.stdout + agent.stderr).join("\n---\n")}`
    );

    const expectedByRound = [
      {
        codex: "codex-round-1",
        claude: "claude-round-1",
        hermes: "hermes-round-1",
        opencode: "opencode-round-1"
      },
      {
        codex: "codex-round-2",
        claude: "claude-round-2",
        hermes: "hermes-round-2",
        opencode: "opencode-round-2"
      },
      {
        codex: "codex-round-3",
        claude: "claude-round-3",
        hermes: "hermes-round-3",
        opencode: "opencode-round-3"
      }
    ];

    for (const [roundIndex, expected] of expectedByRound.entries()) {
      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: groupSnapshot.activeGroupId,
          channelId,
          body: [
            `Round ${roundIndex + 1}.`,
            `Codex reply exactly: ${expected.codex};`,
            `Claude Code reply exactly: ${expected.claude};`,
            `Hermes reply exactly: ${expected.hermes};`,
            `OpenCode reply exactly: ${expected.opencode};`
          ].join(" ")
        }
      });

      await waitFor(
        () => {
          const bodies = repository.getSnapshot(groupSnapshot.activeGroupId).messages.map((message) => message.body);

          return Object.values(expected).every((body) => bodies.includes(body));
        },
        () => {
          const snapshot = repository.getSnapshot(groupSnapshot.activeGroupId);
          const bodies = snapshot.messages.map((message) => `${message.author}: ${message.body}`).join("\n");
          const logs = agents.map((agent) => `${agent.workspaceSessionId}\n${agent.stdout}\n${agent.stderr}`).join("\n---\n");

          return `Round ${roundIndex + 1} did not complete.\nMessages:\n${bodies}\nLogs:\n${logs}`;
        }
      );
    }

    const finalSnapshot = repository.getSnapshot(groupSnapshot.activeGroupId);
    const authorByAgentId: Record<string, string> = {
      claude: "Claude Code",
      codex: "Codex",
      hermes: "Hermes",
      opencode: "OpenCode"
    };

    for (const expected of expectedByRound) {
      for (const [agentId, body] of Object.entries(expected)) {
        const message = finalSnapshot.messages.find((candidate) => candidate.body === body);

        expect(message?.author).toBe(authorByAgentId[agentId]);
      }
    }

    await api.close();
  }, 30_000);
});
