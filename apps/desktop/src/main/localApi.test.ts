import { mkdtempSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it, vi } from "vitest";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { buildLocalApi } from "./localApi";

const execFileAsync = promisify(execFile);

function createApi(
  writeToWorkspace?: (workspaceSessionId: string, batchText: string) => void | Promise<void>,
  options: { attentionTimeoutMs?: number; readyDeliveryDelayMs?: number; onSnapshotChanged?: (snapshot: unknown) => void } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), "agentchat-api-"));
  const dbPath = join(dir, "agentchat.sqlite");
  const db = openAgentChatDatabase(dbPath);
  seedDevelopmentData(db, "/tmp/agentchat-api-project");
  const repository = new AgentChatRepository(db);
  const api = buildLocalApi(repository, { writeToWorkspace, ...options });

  return {
    api,
    repository,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

async function saveVerifiedPresetForTest(api: ReturnType<typeof buildLocalApi>, provider: "codex" | "claude" | "hermes" | "opencode") {
  const command = provider === "claude" ? "claude" : provider;
  const displayName = `${provider === "claude" ? "Claude Code" : provider} API Verified`;
  const response = await api.inject({
    method: "POST",
    url: "/agents",
    payload: {
      displayName,
      kind: provider === "claude" ? "claude_code" : provider,
      adapter: {
        mode: "tmux",
        provider,
        command,
        args: [],
        supportsMcp: true,
        providerVersion: "test",
        lastProbeJson: JSON.stringify({
          ok: true,
          provider,
          command,
          args: [],
          preflight: { ok: true },
          resume: { ok: true }
        })
      }
    }
  });
  const directory = response.json() as Array<{ id: string; displayName: string }>;
  const contact = directory.find((agent) => agent.displayName === displayName);

  expect(response.statusCode).toBe(200);
  expect(contact).toBeDefined();

  return contact?.id ?? provider;
}

describe("Local AgentChat API", () => {
  it("allows dev renderer loopback CORS requests", async () => {
    const { api, cleanup } = createApi();

    try {
      const snapshotResponse = await api.inject({
        method: "GET",
        url: "/snapshot",
        headers: {
          origin: "http://localhost:5173"
        }
      });
      const preflightResponse = await api.inject({
        method: "OPTIONS",
        url: "/messages",
        headers: {
          origin: "http://localhost:5173",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type"
        }
      });

      expect(snapshotResponse.statusCode).toBe(200);
      expect(snapshotResponse.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
      expect(preflightResponse.statusCode).toBe(204);
      expect(preflightResponse.headers["access-control-allow-methods"]).toContain("POST");
      expect(preflightResponse.headers["access-control-allow-headers"]).toContain("Content-Type");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("serves snapshots and creates messages with delivery receipts", async () => {
    const { api, cleanup } = createApi();

    try {
      const health = await api.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);

      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      expect(snapshot.messages).toHaveLength(3);

      const createResponse = await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Local API smoke message."
        }
      });
      const nextSnapshot = createResponse.json();
      const created = nextSnapshot.messages.find((message: { body: string }) =>
        message.body.includes("Local API smoke message.")
      );

      expect(createResponse.statusCode).toBe(200);
      expect(created).toBeDefined();
      expect(created.receipts).toHaveLength(4);
      expect(created.receipts.every((receipt: { state: string }) => receipt.state === "unread")).toBe(true);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("creates project groups and serves group-scoped snapshots", async () => {
    const { api, cleanup } = createApi();

    try {
      const createResponse = await api.inject({
        method: "POST",
        url: "/groups",
        payload: {
          name: "API Created Project",
          projectPath: "/tmp/agentchat-api-created"
        }
      });
      const createdSnapshot = createResponse.json();
      const groupId = createdSnapshot.activeGroupId;

      expect(createResponse.statusCode).toBe(200);
      expect(createdSnapshot.projects).toHaveLength(2);
      expect(createdSnapshot.projects.find((project: { id: string }) => project.id === groupId)?.active).toBe(true);
      expect(createdSnapshot.channels).toHaveLength(1);
      expect(createdSnapshot.channels[0].name).toBe("main");

      const originalSnapshotResponse = await api.inject({
        method: "GET",
        url: "/snapshot?groupId=group-agentchat-product"
      });
      const originalSnapshot = originalSnapshotResponse.json();

      expect(originalSnapshot.activeGroupId).toBe("group-agentchat-product");
      expect(originalSnapshot.channels).toHaveLength(3);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("probes and saves a custom CLI agent without adding it to a project", async () => {
    const { api, cleanup } = createApi();

    try {
      const probeResponse = await api.inject({
        method: "POST",
        url: "/agents/probe",
        payload: {
          provider: "custom",
          command: process.execPath,
          args: [],
          mode: "bridge"
        }
      });
      const probe = probeResponse.json();

      expect(probeResponse.statusCode).toBe(200);
      expect(probe.ok).toBe(true);
      expect(probe.resume.ok).toBe(true);

      const saveResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Custom Node Agent",
          kind: "custom",
          adapter: {
            mode: "bridge",
            provider: "custom",
            command: process.execPath,
            args: [],
            env: {
              SECRET_TOKEN: "plain-secret"
            },
            supportsMcp: true,
            providerVersion: probe.version,
            lastProbeJson: JSON.stringify(probe)
          }
        }
      });
      const directory = saveResponse.json();
      const custom = directory.find((agent: { displayName: string }) => agent.displayName === "Custom Node Agent");

      expect(saveResponse.statusCode).toBe(200);
      expect(custom).toMatchObject({
        displayName: "Custom Node Agent",
        provider: "custom",
        verified: true
      });
      expect(custom.env.SECRET_TOKEN).toBe("plain-secret");
      expect(custom.usedByProjects).toHaveLength(0);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("returns a structured failed probe when a preset provider preflight fails", async () => {
    const { api, cleanup } = createApi();

    try {
      const probeResponse = await api.inject({
        method: "POST",
        url: "/agents/probe",
        payload: {
          provider: "hermes",
          command: process.execPath,
          args: ["--model", "openrouter/test-model"],
          mode: "tmux"
        }
      });
      const probe = probeResponse.json();

      expect(probeResponse.statusCode).toBe(200);
      expect(probe.ok).toBe(false);
      expect(probe.args).toEqual(["--model", "openrouter/test-model"]);
      expect(probe.adapter.launch.args).toEqual(["--model", "openrouter/test-model", "--tui", "--yolo"]);
      expect(probe.adapter.launch.onboardingDelivery).toBe("stdin");
      expect(probe.adapter.resume.args).toEqual(["--tui", "--yolo", "--resume", "<session_id>", "--model", "openrouter/test-model"]);
      expect(probe.preflight.ok).toBe(false);
      expect(probe.preflight.action).toContain("hermes status");
      expect(probe.resume.ok).toBe(false);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("returns a structured failed probe when the CLI command is missing", async () => {
    const { api, cleanup } = createApi();

    try {
      const missingCustomResponse = await api.inject({
        method: "POST",
        url: "/agents/probe",
        payload: {
          provider: "custom",
          mode: "tmux"
        }
      });
      const missingCustom = missingCustomResponse.json();

      expect(missingCustomResponse.statusCode).toBe(200);
      expect(missingCustom.ok).toBe(false);
      expect(missingCustom.version).toBe("unknown");
      expect(missingCustom.preflight.ok).toBe(false);
      expect(missingCustom.preflight.action).toContain("Custom CLI command");
      expect(missingCustom.logs.join("\n")).toContain("probe=failed");

      const badCommandResponse = await api.inject({
        method: "POST",
        url: "/agents/probe",
        payload: {
          provider: "custom",
          command: "/definitely/missing/agentchat-cli",
          mode: "tmux"
        }
      });
      const badCommand = badCommandResponse.json();

      expect(badCommandResponse.statusCode).toBe(200);
      expect(badCommand.ok).toBe(false);
      expect(badCommand.preflight.reason).toContain("Provider CLI version check failed");
      expect(badCommand.preflight.action).toContain("/definitely/missing/agentchat-cli");
      expect(badCommand.logs.join("\n")).toContain("version=failed");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("returns a structured failed probe when a preset resume probe fails", async () => {
    const { api, cleanup } = createApi();

    try {
      const probeResponse = await api.inject({
        method: "POST",
        url: "/agents/probe",
        payload: {
          provider: "codex",
          command: process.execPath,
          mode: "tmux"
        }
      });
      const probe = probeResponse.json();

      expect(probeResponse.statusCode).toBe(200);
      expect(probe.ok).toBe(false);
      expect(probe.preflight.ok).toBe(true);
      expect(probe.resume.ok).toBe(false);
      expect(probe.resume.reason).toBeTruthy();
      expect(probe.resume.action).toContain("probe again");
      expect(probe.logs.join("\n")).toContain("resume=failed");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("rejects saving preset providers in bridge mode", async () => {
    const { api, cleanup } = createApi();

    try {
      const saveResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Bridge Codex",
          kind: "codex",
          adapter: {
            mode: "bridge",
            provider: "codex",
            command: "agc",
            args: ["real-agent", "--provider", "codex"],
            supportsMcp: true,
            providerVersion: "bridge",
            lastProbeJson: JSON.stringify({ ok: true })
          }
        }
      });
      const body = saveResponse.json();

      expect(saveResponse.statusCode).toBe(400);
      expect(body.error).toContain("Preset providers must use tmux or native_terminal");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("rejects saving preset providers that point at the legacy real-agent bridge even outside bridge mode", async () => {
    const { api, cleanup } = createApi();

    try {
      const saveResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Disguised Bridge Codex",
          kind: "codex",
          adapter: {
            mode: "tmux",
            provider: "codex",
            command: "/tmp/bin/agc",
            args: ["real-agent", "--provider", "codex"],
            supportsMcp: true,
            providerVersion: "bridge",
            lastProbeJson: JSON.stringify({ ok: true })
          }
        }
      });
      const body = saveResponse.json();

      expect(saveResponse.statusCode).toBe(400);
      expect(body.error).toContain("Preset providers cannot use agc real-agent");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("rejects saving preset providers with fake or mismatched successful probe JSON", async () => {
    const { api, cleanup } = createApi();

    try {
      const fakeProbeResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Fake Verified Codex",
          kind: "codex",
          adapter: {
            mode: "tmux",
            provider: "codex",
            command: "codex",
            args: [],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({ ok: true, provider: "codex", command: "codex", args: [] })
          }
        }
      });
      const fakeProbe = fakeProbeResponse.json();

      expect(fakeProbeResponse.statusCode).toBe(400);
      expect(fakeProbe.error).toContain("successful preflight");

      const mismatchedCommandResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Mismatched Codex",
          kind: "codex",
          adapter: {
            mode: "tmux",
            provider: "codex",
            command: "/tmp/other-codex",
            args: [],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({
              ok: true,
              provider: "codex",
              command: "codex",
              args: [],
              preflight: { ok: true },
              resume: { ok: true }
            })
          }
        }
      });
      const mismatchedCommand = mismatchedCommandResponse.json();

      expect(mismatchedCommandResponse.statusCode).toBe(400);
      expect(mismatchedCommand.error).toContain("probe command does not match");

      const mismatchedArgsResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Mismatched Args Codex",
          kind: "codex",
          adapter: {
            mode: "tmux",
            provider: "codex",
            command: "codex",
            args: ["--unexpected"],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({
              ok: true,
              provider: "codex",
              command: "codex",
              args: [],
              preflight: { ok: true },
              resume: { ok: true }
            })
          }
        }
      });
      const mismatchedArgs = mismatchedArgsResponse.json();

      expect(mismatchedArgsResponse.statusCode).toBe(400);
      expect(mismatchedArgs.error).toContain("probe args do not match");

      const missingResumeResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "No Resume Codex",
          kind: "codex",
          adapter: {
            mode: "tmux",
            provider: "codex",
            command: "codex",
            args: [],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({
              ok: true,
              provider: "codex",
              command: "codex",
              args: [],
              preflight: { ok: true }
            })
          }
        }
      });
      const missingResume = missingResumeResponse.json();

      expect(missingResumeResponse.statusCode).toBe(400);
      expect(missingResume.error).toContain("same-session resume");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("rejects saving custom CLI agents with fake or mismatched successful probe JSON", async () => {
    const { api, cleanup } = createApi();

    try {
      const fakeProbeResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Fake Custom Agent",
          kind: "custom",
          adapter: {
            mode: "tmux",
            provider: "custom",
            command: process.execPath,
            args: [],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({ ok: true, provider: "custom", command: process.execPath, args: [] })
          }
        }
      });
      const fakeProbe = fakeProbeResponse.json();

      expect(fakeProbeResponse.statusCode).toBe(400);
      expect(fakeProbe.error).toContain("successful preflight");

      const mismatchedCommandResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Mismatched Custom Agent",
          kind: "custom",
          adapter: {
            mode: "tmux",
            provider: "custom",
            command: process.execPath,
            args: [],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({
              ok: true,
              provider: "custom",
              command: "/tmp/other-custom-agent",
              args: [],
              preflight: { ok: true }
            })
          }
        }
      });
      const mismatchedCommand = mismatchedCommandResponse.json();

      expect(mismatchedCommandResponse.statusCode).toBe(400);
      expect(mismatchedCommand.error).toContain("probe command does not match");

      const mismatchedArgsResponse = await api.inject({
        method: "POST",
        url: "/agents",
        payload: {
          displayName: "Mismatched Custom Args Agent",
          kind: "custom",
          adapter: {
            mode: "tmux",
            provider: "custom",
            command: process.execPath,
            args: ["--changed"],
            supportsMcp: true,
            providerVersion: "fake",
            lastProbeJson: JSON.stringify({
              ok: true,
              provider: "custom",
              command: process.execPath,
              args: [],
              preflight: { ok: true }
            })
          }
        }
      });
      const mismatchedArgs = mismatchedArgsResponse.json();

      expect(mismatchedArgsResponse.statusCode).toBe(400);
      expect(mismatchedArgs.error).toContain("probe args do not match");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("skips and retries a specific delivery receipt through receipt-scoped endpoints", async () => {
    const { api, cleanup } = createApi();

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      const failedReceipt = snapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string }> }) => message.receipts)
        .find((receipt: { state: string }) => receipt.state === "failed");

      expect(failedReceipt).toBeDefined();

      const skipResponse = await api.inject({
        method: "POST",
        url: `/delivery-receipts/${failedReceipt.id}/skip`
      });
      const skippedSnapshot = skipResponse.json();
      const skippedReceipt = skippedSnapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string; detail: string }> }) => message.receipts)
        .find((receipt: { id: string }) => receipt.id === failedReceipt.id);

      expect(skipResponse.statusCode).toBe(200);
      expect(skippedReceipt.state).toBe("skipped");
      expect(skippedReceipt.detail).toContain("history has a gap");

      const retryResponse = await api.inject({
        method: "POST",
        url: `/delivery-receipts/${failedReceipt.id}/retry`
      });
      const retriedSnapshot = retryResponse.json();
      const retriedReceipt = retriedSnapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string; detail: string }> }) => message.receipts)
        .find((receipt: { id: string }) => receipt.id === failedReceipt.id);

      expect(retryResponse.statusCode).toBe(200);
      expect(retriedReceipt.state).toBe("unread");
      expect(retriedReceipt.detail).toBe("queued for retry");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("delivers queued messages through the workspace ready endpoint", async () => {
    let deliveredBatch = "";
    const { api, cleanup } = createApi((_workspaceSessionId, batchText) => {
      deliveredBatch = batchText;
    });

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Ready endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const readySnapshot = readyResponse.json();
      const message = readySnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Ready endpoint smoke.")
      );
      const codexReceipt = message.receipts.find((receipt: { agentId: string }) => receipt.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(deliveredBatch).toContain("Ready endpoint smoke.");
      expect(codexReceipt.state).toBe("read");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("marks ready delivery failed when workspace stdin write fails", async () => {
    const { api, cleanup } = createApi(() => {
      throw new Error("Provider CLI exited with status 7");
    });

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Ready failure endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const readySnapshot = readyResponse.json();
      const message = readySnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Ready failure endpoint smoke.")
      );
      const codexReceipt = message.receipts.find((receipt: { agentId: string }) => receipt.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(codexReceipt.state).toBe("failed");
      expect(codexReceipt.detail).toContain("Provider CLI exited with status 7");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("notifies subscribers after delayed ready delivery changes receipt state", async () => {
    let deliveredBatch = "";
    const onSnapshotChanged = vi.fn();
    let delayedCallback: (() => void) | undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, timeout, ...args) => {
      if (timeout === 5) {
        delayedCallback = () => callback(...args);
        const timer = originalSetTimeout(() => undefined, 0);
        clearTimeout(timer);
        return timer;
      }

      return originalSetTimeout(callback, timeout, ...args);
    });
    const { api, cleanup, repository } = createApi(
      (_workspaceSessionId, batchText) => {
        deliveredBatch = batchText;
      },
      {
        readyDeliveryDelayMs: 5,
        onSnapshotChanged
      }
    );

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      for (const workspaceSessionId of ["ws-codex", "ws-claude", "ws-hermes", "ws-opencode"]) {
        repository.updateWorkspaceSessionRuntime(workspaceSessionId, {
          status: "working",
          seen: true
        });
      }

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Delayed ready endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const immediateSnapshot = readyResponse.json();
      const immediateMessage = immediateSnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Delayed ready endpoint smoke.")
      );
      const immediateCodexReceipt = immediateMessage.receipts.find((receipt: { agentId: string }) => receipt.agentId === "codex");
      const immediateCodexAgent = immediateSnapshot.agents.find((agent: { agentId: string }) => agent.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(immediateCodexReceipt.state).toBe("unread");
      expect(immediateCodexAgent.status).toBe("online");
      expect(immediateCodexAgent.runtimeDetail).toBeUndefined();
      expect(deliveredBatch).toBe("");
      expect(onSnapshotChanged).not.toHaveBeenCalled();

      expect(delayedCallback).toBeDefined();
      delayedCallback?.();

      await vi.waitFor(() => {
        expect(onSnapshotChanged).toHaveBeenCalled();
      });

      const notifiedSnapshot = onSnapshotChanged.mock.calls.at(-1)?.[0] as {
        messages: Array<{ body: string; receipts: Array<{ agentId: string; state: string }> }>;
      };
      const notifiedMessage = notifiedSnapshot.messages.find((candidate) => candidate.body.includes("Delayed ready endpoint smoke."));
      const notifiedCodexReceipt = notifiedMessage?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(deliveredBatch).toContain("Delayed ready endpoint smoke.");
      expect(notifiedCodexReceipt?.state).toBe("read");
    } finally {
      setTimeoutSpy.mockRestore();
      await api.close();
      cleanup();
    }
  });

  it("keeps Hermes ready delivery delayed long enough for the tool turn to settle", async () => {
    let deliveredBatch = "";
    const onSnapshotChanged = vi.fn();
    let delayedCallback: (() => void) | undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, timeout, ...args) => {
      if (timeout === 20_000) {
        delayedCallback = () => callback(...args);
        const timer = originalSetTimeout(() => undefined, 0);
        clearTimeout(timer);
        return timer;
      }

      return originalSetTimeout(callback, timeout, ...args);
    });
    const { api, cleanup, repository } = createApi(
      (_workspaceSessionId, batchText) => {
        deliveredBatch = batchText;
      },
      {
        readyDeliveryDelayMs: 5,
        onSnapshotChanged
      }
    );

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      for (const workspaceSessionId of ["ws-codex", "ws-claude", "ws-hermes", "ws-opencode"]) {
        repository.updateWorkspaceSessionRuntime(workspaceSessionId, {
          status: "working",
          seen: true
        });
      }

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Hermes delayed ready endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-hermes/ready"
      });
      const immediateSnapshot = readyResponse.json();
      const immediateMessage = immediateSnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Hermes delayed ready endpoint smoke.")
      );
      const immediateHermesReceipt = immediateMessage.receipts.find((receipt: { agentId: string }) => receipt.agentId === "hermes");

      expect(readyResponse.statusCode).toBe(200);
      expect(immediateHermesReceipt.state).toBe("unread");
      expect(deliveredBatch).toBe("");

      expect(delayedCallback).toBeDefined();
      expect(deliveredBatch).toBe("");
      expect(onSnapshotChanged).not.toHaveBeenCalled();

      delayedCallback?.();

      await vi.waitFor(() => {
        expect(onSnapshotChanged).toHaveBeenCalled();
      });

      const notifiedSnapshot = onSnapshotChanged.mock.calls.at(-1)?.[0] as {
        messages: Array<{ body: string; receipts: Array<{ agentId: string; state: string }> }>;
      };
      const notifiedMessage = notifiedSnapshot.messages.find((candidate) =>
        candidate.body.includes("Hermes delayed ready endpoint smoke.")
      );
      const notifiedHermesReceipt = notifiedMessage?.receipts.find((receipt) => receipt.agentId === "hermes");

      expect(deliveredBatch).toContain("The full unread batch is saved at:");
      expect(deliveredBatch).not.toContain("Hermes delayed ready endpoint smoke.");
      expect(notifiedHermesReceipt?.state).toBe("read");
    } finally {
      setTimeoutSpy.mockRestore();
      await api.close();
      cleanup();
    }
  });

  it("marks a workspace online when delayed ready has no queued messages", async () => {
    const { api, cleanup, repository } = createApi(() => {
      throw new Error("should not write when there are no queued messages");
    }, {
      readyDeliveryDelayMs: 5
    });

    try {
      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "error",
        processId: null,
        lastError: "stale runtime error"
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const readySnapshot = readyResponse.json();
      const codexAgent = readySnapshot.agents.find((agent: { agentId: string }) => agent.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(codexAgent.status).toBe("online");
      expect(codexAgent.runtimeDetail).toBeUndefined();
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("marks stale working workspaces attention on snapshot and clears it on heartbeat", async () => {
    const { api, cleanup, repository } = createApi(undefined, {
      attentionTimeoutMs: 0
    });

    try {
      repository.updateWorkspaceSessionRuntime("ws-codex", {
        status: "working",
        lastError: null,
        seen: true
      });

      const staleResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const staleSnapshot = staleResponse.json();
      let codexAgent = staleSnapshot.agents.find((agent: { agentId: string }) => agent.agentId === "codex");

      expect(staleResponse.statusCode).toBe(200);
      expect(codexAgent.status).toBe("attention");
      expect(codexAgent.runtimeDetail).toContain("Attention required");

      const heartbeatResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/heartbeat",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          note: "still working"
        }
      });
      const heartbeatSnapshot = heartbeatResponse.json();
      codexAgent = heartbeatSnapshot.agents.find((agent: { agentId: string }) => agent.agentId === "codex");

      expect(heartbeatResponse.statusCode).toBe(200);
      expect(codexAgent.status).toBe("working");
      expect(codexAgent.runtimeDetail).toBeUndefined();
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("notifies subscribers after delayed ready delivery fails", async () => {
    const onSnapshotChanged = vi.fn();
    let delayedCallback: (() => void) | undefined;
    const originalSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, timeout, ...args) => {
      if (timeout === 5) {
        delayedCallback = () => callback(...args);
        const timer = originalSetTimeout(() => undefined, 0);
        clearTimeout(timer);
        return timer;
      }

      return originalSetTimeout(callback, timeout, ...args);
    });
    const { api, cleanup, repository } = createApi(
      () => {
        throw new Error("Provider preflight failed: missing model provider");
      },
      {
        readyDeliveryDelayMs: 5,
        onSnapshotChanged
      }
    );

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      for (const workspaceSessionId of ["ws-codex", "ws-claude", "ws-hermes", "ws-opencode"]) {
        repository.updateWorkspaceSessionRuntime(workspaceSessionId, {
          status: "working",
          seen: true
        });
      }

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Delayed ready failure endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const immediateSnapshot = readyResponse.json();
      const immediateMessage = immediateSnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Delayed ready failure endpoint smoke.")
      );
      const immediateCodexReceipt = immediateMessage.receipts.find((receipt: { agentId: string }) => receipt.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(immediateCodexReceipt.state).toBe("unread");
      expect(onSnapshotChanged).not.toHaveBeenCalled();

      expect(delayedCallback).toBeDefined();
      delayedCallback?.();

      await vi.waitFor(() => {
        expect(onSnapshotChanged).toHaveBeenCalled();
      });

      const notifiedSnapshot = onSnapshotChanged.mock.calls.at(-1)?.[0] as {
        messages: Array<{ body: string; receipts: Array<{ agentId: string; state: string; detail: string }> }>;
      };
      const notifiedMessage = notifiedSnapshot.messages.find((candidate) => candidate.body.includes("Delayed ready failure endpoint smoke."));
      const notifiedCodexReceipt = notifiedMessage?.receipts.find((receipt) => receipt.agentId === "codex");

      expect(notifiedCodexReceipt?.state).toBe("failed");
      expect(notifiedCodexReceipt?.detail).toContain("Provider preflight failed: missing model provider");
    } finally {
      setTimeoutSpy.mockRestore();
      await api.close();
      cleanup();
    }
  });

  it("creates agent messages with workspace identity and does not deliver back to the sender", async () => {
    const { api, cleanup } = createApi();

    try {
      const response = await api.inject({
        method: "POST",
        url: "/agent/messages",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          channelId: "main",
          body: "Codex reporting through agc send."
        }
      });
      const snapshot = response.json();
      const message = snapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Codex reporting through agc send.")
      );

      expect(response.statusCode).toBe(200);
      expect(message.source).toBe("via workspace #codex");
      expect(message.receipts).toHaveLength(3);
      expect(message.receipts.some((receipt: { agentId: string }) => receipt.agentId === "codex")).toBe(false);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("stores and appends workspace channel notes", async () => {
    const { api, cleanup } = createApi();

    try {
      const setResponse = await api.inject({
        method: "PUT",
        url: "/channel-notes",
        payload: {
          workspaceSessionId: "ws-codex",
          agentId: "codex",
          channelId: "main",
          note: "Main user-facing project channel."
        }
      });
      const appendResponse = await api.inject({
        method: "POST",
        url: "/channel-notes/append",
        payload: {
          workspaceSessionId: "ws-codex",
          agentId: "codex",
          channelId: "main",
          note: "Report concise progress here."
        }
      });
      const note = appendResponse.json();

      expect(setResponse.statusCode).toBe(200);
      expect(appendResponse.statusCode).toBe(200);
      expect(note.note).toContain("Main user-facing project channel.");
      expect(note.note).toContain("Report concise progress here.");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("creates subgroups from workspace-authenticated agents", async () => {
    const { api, cleanup } = createApi();

    try {
      const response = await api.inject({
        method: "POST",
        url: "/subgroups",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          name: "cli-subgroup-smoke",
          memberAgentIds: ["claude"],
          message: "Claude, this is the initial subgroup message."
        }
      });
      const snapshot = response.json();

      expect(response.statusCode).toBe(200);

      const subgroup = snapshot.channels.find((channel: { name: string }) => channel.name === "cli-subgroup-smoke");
      const initialMessage = snapshot.messages.find(
        (message: { channelId: string; body: string }) =>
          message.channelId === subgroup.id && message.body.includes("initial subgroup message")
      );

      expect(subgroup.type).toBe("subgroup");
      expect(initialMessage.receipts).toHaveLength(1);
      expect(initialMessage.receipts[0].agentId).toBe("claude");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("serves only workspace-visible channels and rejects non-member agent messages", async () => {
    const { api, cleanup } = createApi();

    try {
      const subgroupResponse = await api.inject({
        method: "POST",
        url: "/subgroups",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          name: "claude-only-api-subgroup",
          memberAgentIds: ["claude"],
          message: "Claude, only you should see this subgroup."
        }
      });
      const createdSnapshot = subgroupResponse.json();
      const subgroup = createdSnapshot.channels.find((channel: { name: string }) => channel.name === "claude-only-api-subgroup");
      const visibleResponse = await api.inject({
        method: "GET",
        url: "/workspaces/ws-opencode/channels",
        headers: {
          authorization: "Bearer local-token-ws-opencode",
          "x-agentchat-agent-id": "opencode",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-opencode"
        }
      });
      const visibleChannels = visibleResponse.json() as Array<{ id: string; name: string }>;
      const sendResponse = await api.inject({
        method: "POST",
        url: "/agent/messages",
        headers: {
          authorization: "Bearer local-token-ws-opencode",
          "x-agentchat-agent-id": "opencode",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-opencode"
        },
        payload: {
          channelId: subgroup.id,
          body: "OpenCode should not be allowed into this channel."
        }
      });

      expect(subgroupResponse.statusCode).toBe(200);
      expect(visibleResponse.statusCode).toBe(200);
      expect(visibleChannels.some((channel) => channel.id === subgroup.id)).toBe(false);
      expect(sendResponse.statusCode).toBe(400);
      expect(sendResponse.json().error).toContain("not a member of the target channel");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("accepts real agc CLI send and subgroup commands over the Local API", async () => {
    const { api, cleanup } = createApi();

    try {
      const address = await api.listen({ host: "127.0.0.1", port: 0 });
      const cliEnv = {
        ...process.env,
        AGENTCHAT_API_URL: address,
        AGENTCHAT_AUTH_TOKEN: "local-token-ws-codex",
        AGENTCHAT_WORKSPACE_ID: "ws-codex",
        AGENTCHAT_AGENT_ID: "codex",
        AGENTCHAT_GROUP_ID: "group-agentchat-product"
      };
      const cliPath = join(process.cwd(), "..", "agc", "dist", "index.js");

      await execFileAsync(process.execPath, [cliPath, "send", "--channel", "main", "CLI smoke from agc."], {
        env: cliEnv
      });
      await execFileAsync(
        process.execPath,
        [
          cliPath,
          "subgroup",
          "create",
          "--name",
          "cli-real-smoke",
          "--members",
          "claude",
          "opencode",
          "--message",
          "Claude and OpenCode, this subgroup was created by the real agc CLI."
        ],
        {
          env: cliEnv
        }
      );

      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      const cliMessage = snapshot.messages.find((message: { body: string }) => message.body.includes("CLI smoke from agc."));
      const subgroup = snapshot.channels.find((channel: { name: string }) => channel.name === "cli-real-smoke");
      const subgroupMessage = snapshot.messages.find(
        (message: { channelId: string; body: string }) =>
          message.channelId === subgroup.id && message.body.includes("created by the real agc CLI")
      );
      const subgroupReceiptAgentIds = subgroupMessage.receipts.map((receipt: { agentId: string }) => receipt.agentId).sort();

      expect(cliMessage.author).toBe("Codex");
      expect(cliMessage.receipts.some((receipt: { agentId: string }) => receipt.agentId === "codex")).toBe(false);
      expect(subgroup.type).toBe("subgroup");
      expect(subgroupMessage.receipts).toHaveLength(2);
      expect(subgroupReceiptAgentIds).toEqual(["claude", "opencode"]);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("accepts real MCP tool calls over the same Local API path as agc", async () => {
    const { api, cleanup } = createApi();
    let client: Client | undefined;

    try {
      const address = await api.listen({ host: "127.0.0.1", port: 0 });
      const codexContactId = await saveVerifiedPresetForTest(api, "codex");
      const groupResponse = await api.inject({
        method: "POST",
        url: "/groups",
        payload: {
          name: "MCP Project",
          projectPath: "/tmp/agentchat-mcp-project"
        }
      });
      const groupSnapshot = groupResponse.json();
      const groupId = groupSnapshot.activeGroupId;
      const mainChannel = groupSnapshot.channels.find((channel: { type: string }) => channel.type === "main");
      const participantResponse = await api.inject({
        method: "POST",
        url: `/groups/${groupId}/participants`,
        payload: {
          agentId: codexContactId,
          alias: "Codex MCP"
        }
      });
      const participantSnapshot = participantResponse.json();
      const participant = participantSnapshot.agents.find((agent: { name: string }) => agent.name === "Codex MCP");

      expect(mainChannel.id).not.toBe("main");
      expect(participant).toBeDefined();

      client = new Client({ name: "agentchat-test-client", version: "0.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(process.cwd(), "..", "mcp-server", "dist", "index.js")],
        cwd: join(process.cwd(), "..", ".."),
        stderr: "pipe",
        env: {
          AGENTCHAT_API_URL: address,
          AGENTCHAT_AUTH_TOKEN: `local-token-ws-${participant.participantId}`,
          AGENTCHAT_WORKSPACE_ID: `ws-${participant.participantId}`,
          AGENTCHAT_AGENT_ID: codexContactId,
          AGENTCHAT_PARTICIPANT_ID: participant.participantId,
          AGENTCHAT_GROUP_ID: groupId
        }
      });

      await client.connect(transport);
      await client.callTool({
        name: "agc_send_message",
        arguments: {
          channel_id: "main",
          text: "MCP smoke from agc_send_message."
        }
      });

      const snapshotResponse = await api.inject({ method: "GET", url: `/snapshot?groupId=${encodeURIComponent(groupId)}` });
      const snapshot = snapshotResponse.json();
      const mcpMessage = snapshot.messages.find((message: { body: string }) =>
        message.body.includes("MCP smoke from agc_send_message.")
      );

      expect(mcpMessage.channelId).toBe(mainChannel.id);
      expect(mcpMessage.author).toBe("Codex MCP");
      expect(mcpMessage.receipts.some((receipt: { participantId: string }) => receipt.participantId === participant.participantId)).toBe(false);
    } finally {
      await client?.close();
      await api.close();
      cleanup();
    }
  });

  it("archives groups/channels and edits channel/project members through management endpoints", async () => {
    const { api, cleanup, repository } = createApi();

    try {
      const subgroupSnapshot = repository.createSubgroup({
        groupId: "group-agentchat-product",
        creatorAgentId: "codex",
        creatorWorkspaceSessionId: "ws-codex",
        name: "api-membership-edits",
        memberAgentIds: ["claude"],
        message: "Claude only before API membership edits."
      });
      const subgroup = subgroupSnapshot.channels.find((channel) => channel.name === "api-membership-edits");

      const addMemberResponse = await api.inject({
        method: "POST",
        url: `/groups/group-agentchat-product/channels/${subgroup?.id}/members/participant-opencode`
      });
      const afterAdd = addMemberResponse.json();
      const channelAfterAdd = afterAdd.channels.find((channel: { id: string }) => channel.id === subgroup?.id);

      expect(addMemberResponse.statusCode).toBe(200);
      expect(channelAfterAdd.memberParticipantIds).toContain("participant-opencode");

      const removeMemberResponse = await api.inject({
        method: "DELETE",
        url: `/groups/group-agentchat-product/channels/${subgroup?.id}/members/participant-opencode`
      });
      const afterRemove = removeMemberResponse.json();
      const channelAfterRemove = afterRemove.channels.find((channel: { id: string }) => channel.id === subgroup?.id);

      expect(removeMemberResponse.statusCode).toBe(200);
      expect(channelAfterRemove.memberParticipantIds).not.toContain("participant-opencode");

      const deleteChannelResponse = await api.inject({
        method: "DELETE",
        url: `/groups/group-agentchat-product/channels/${subgroup?.id}`
      });
      const afterDeleteChannel = deleteChannelResponse.json();

      expect(deleteChannelResponse.statusCode).toBe(200);
      expect(afterDeleteChannel.channels.some((channel: { id: string }) => channel.id === subgroup?.id)).toBe(false);

      const deleteMainResponse = await api.inject({
        method: "DELETE",
        url: "/groups/group-agentchat-product/channels/main"
      });

      expect(deleteMainResponse.statusCode).toBe(400);
      expect(deleteMainResponse.json().error).toContain("Main channel cannot be deleted");

      const removeParticipantResponse = await api.inject({
        method: "DELETE",
        url: "/groups/group-agentchat-product/participants/participant-opencode"
      });
      const afterRemoveParticipant = removeParticipantResponse.json();

      expect(removeParticipantResponse.statusCode).toBe(200);
      expect(afterRemoveParticipant.agents.some((agent: { participantId: string }) => agent.participantId === "participant-opencode")).toBe(false);

      const createGroupResponse = await api.inject({
        method: "POST",
        url: "/groups",
        payload: {
          name: "API Archive Group",
          projectPath: "/tmp/agentchat-api-archive-group"
        }
      });
      const createdGroup = createGroupResponse.json();
      const deleteGroupResponse = await api.inject({
        method: "DELETE",
        url: `/groups/${createdGroup.activeGroupId}`
      });
      const afterDeleteGroup = deleteGroupResponse.json();

      expect(createGroupResponse.statusCode).toBe(200);
      expect(deleteGroupResponse.statusCode).toBe(200);
      expect(afterDeleteGroup.projects.some((project: { id: string }) => project.id === createdGroup.activeGroupId)).toBe(false);
      expect(afterDeleteGroup.activeGroupId).toBe("group-agentchat-product");
    } finally {
      await api.close();
      cleanup();
    }
  });
});
