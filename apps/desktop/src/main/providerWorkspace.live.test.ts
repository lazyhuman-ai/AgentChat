import type { BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { findProviderExecutable, runProviderPreflight, type PresetProvider } from "./agent/providerAdapters";
import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { buildLocalApi } from "./localApi";
import { TerminalSessionManager, workspaceTmuxSessionName, type WorkspaceLaunchInput } from "./terminal/sessionManager";
import type { MessageView } from "../shared/types";

interface TerminalEvent {
  channel: string;
  payload: unknown;
}

interface LiveWorkspace {
  provider: PresetProvider;
  participantId: string;
  workspaceSessionId: string;
  tmuxName: string;
}

const liveEnabled = process.env.AGENTCHAT_LIVE_PROVIDER_SMOKE === "1";
const restartSmokeEnabled = process.env.AGENTCHAT_LIVE_RESTART_SMOKE === "1";
const requestedProviders = parseProviders(process.env.AGENTCHAT_LIVE_PROVIDERS);
const providerDisplayName: Record<PresetProvider, string> = {
  codex: "Codex",
  claude: "Claude Code",
  hermes: "Hermes",
  opencode: "OpenCode"
};

function parseProviders(value: string | undefined): PresetProvider[] {
  if (!value?.trim()) {
    return ["codex", "claude", "hermes", "opencode"];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item === "codex" || item === "claude" || item === "hermes" || item === "opencode") {
        return item;
      }

      throw new Error(`Unsupported AGENTCHAT_LIVE_PROVIDERS item: ${item}`);
    });
}

function assertLiveProviderPreflight(provider: PresetProvider): string {
  const command = findProviderExecutable(provider);
  const preflight = runProviderPreflight({ provider, command });

  if (!preflight.ok) {
    throw new Error(
      [
        `${providerDisplayName[provider]} cannot start a real provider session because provider preflight failed.`,
        `Reason: ${preflight.reason ?? "unknown"}`,
        `Next: ${preflight.action ?? `Run ${command} --version and fix the provider setup.`}`,
        ...preflight.logs
      ].join("\n")
    );
  }

  return command;
}

async function createVerifiedPresetContact(api: ReturnType<typeof buildLocalApi>, provider: PresetProvider): Promise<string> {
  const probeResponse = await api.inject({
    method: "POST",
    url: "/agents/probe",
    payload: {
      provider,
      mode: "tmux"
    }
  });
  const probe = probeResponse.json() as {
    ok?: boolean;
    command?: string;
    version?: string;
    preflight?: { ok?: boolean };
    resume?: { ok?: boolean };
    logs?: string[];
  };

  expect(probeResponse.statusCode, `${provider} probe request should be handled`).toBe(200);
  expect(probe.ok, `${provider} Agent Directory probe must succeed before live smoke membership.\n${probe.logs?.join("\n") ?? ""}`).toBe(true);
  expect(probe.preflight?.ok, `${provider} probe preflight must succeed`).toBe(true);
  expect(probe.resume?.ok, `${provider} probe resume must succeed`).toBe(true);

  const saveResponse = await api.inject({
    method: "POST",
    url: "/agents",
    payload: {
      displayName: `${providerDisplayName[provider]} Live Verified`,
      kind: provider === "claude" ? "claude_code" : provider,
      adapter: {
        mode: "tmux",
        provider,
        command: probe.command,
        args: [],
        supportsMcp: true,
        providerVersion: probe.version,
        lastProbeJson: JSON.stringify(probe)
      }
    }
  });
  const directory = saveResponse.json() as Array<{ id: string; displayName: string; provider: string; verified: boolean; mode: string; command: string; args: string[] }>;
  const contact = directory.find((agent) => agent.displayName === `${providerDisplayName[provider]} Live Verified` && agent.provider === provider);

  expect(saveResponse.statusCode, `${provider} verified contact should save`).toBe(200);
  expect(contact, `${provider} verified contact should exist after save`).toBeDefined();
  expect(contact?.verified, `${provider} saved contact should be verified`).toBe(true);
  expect(contact?.mode, `${provider} saved contact must use tmux`).toBe("tmux");
  expect(`${contact?.command ?? ""} ${(contact?.args ?? []).join(" ")}`).not.toContain("agc real-agent");

  return contact?.id ?? provider;
}

function createWindowRecorder() {
  const events: TerminalEvent[] = [];
  const window = {
    webContents: {
      send: (channel: string, payload: unknown) => {
        events.push({ channel, payload });
      }
    }
  } as unknown as BrowserWindow;

  return {
    events,
    window
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, failure: () => string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) {
      return;
    }

    await wait(1_000);
  }

  throw new Error(failure());
}

function tmuxHasSession(tmuxName: string): boolean {
  try {
    execFileSync("tmux", ["-L", "agentchat", "has-session", "-t", tmuxName], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function killTmuxSession(tmuxName: string): void {
  try {
    execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
  } catch {
    // Smoke cleanup only.
  }
}

function captureTmux(tmuxName: string): string {
  try {
    return execFileSync("tmux", ["-L", "agentchat", "capture-pane", "-pt", tmuxName, "-S", "-5000"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function isWorkspaceTrustPrompt(output: string): boolean {
  return (
    output.includes("Do you trust the contents of this directory?") ||
    output.includes("Quick safety check: Is this a project you created or one you trust?")
  );
}

function isHermesSetupRequired(output: string): boolean {
  return (
    output.includes("Hermes needs a model provider before the TUI can start a session.") ||
    output.includes("AgentChat provider preflight failed.")
  );
}

function summarizeSnapshot(repository: AgentChatRepository, groupId: string): string {
  const snapshot = repository.getSnapshot(groupId);
  const messages = snapshot.messages.map((message) => `${message.author}: ${message.body}`).join("\n");
  const receipts = snapshot.messages
    .flatMap((message) =>
      message.receipts.map((receipt) => `${message.id} -> ${receipt.agentName}: ${receipt.state} (${receipt.detail})`)
    )
    .join("\n");

  return `Messages:\n${messages}\n\nReceipts:\n${receipts}`;
}

function writeOpenCodeSmokeConfig(projectPath: string): void {
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(
    join(projectPath, "opencode.json"),
    `${JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        permission: {
          bash: "allow",
          external_directory: "allow",
          edit: "allow",
          webfetch: "allow"
        }
      },
      null,
      2
    )}\n`,
    "utf8"
  );
}

function providerTokenMessagesArrived(repository: AgentChatRepository, groupId: string, tokenByProvider: Record<PresetProvider, string>): boolean {
  const messages = repository.getSnapshot(groupId).messages;

  return Object.entries(tokenByProvider).every(([provider, token]) =>
    messages.some((message) => message.author === providerDisplayName[provider as PresetProvider] && message.body.includes(token))
  );
}

function buildRoundPrompt(round: number, tokenByProvider: Record<PresetProvider, string>, subgroup?: { creator: PresetProvider; memberId: string; name: string }) {
  const lines = [
    `Live provider smoke round ${round}.`,
    "Each named agent must receive this through AgentChat, then use agc from its own workspace.",
    ...requestedProviders.map(
      (provider) =>
        `${providerDisplayName[provider]}, first acknowledge receipt, then run: agc send --channel main "${tokenByProvider[provider]}"`
    )
  ];

  if (subgroup) {
    lines.push(
      `${providerDisplayName[subgroup.creator]}, also create a subgroup by running: agc subgroup create --name "${subgroup.name}" --members ${subgroup.memberId} --message "Live smoke subgroup created from a real provider workspace."`
    );
  }

  return lines.join("\n");
}

function findUserRoundMessage(repository: AgentChatRepository, groupId: string, tokenByProvider: Record<PresetProvider, string>): MessageView | undefined {
  const tokens = requestedProviders.map((provider) => tokenByProvider[provider]);

  return repository
    .getSnapshot(groupId)
    .messages.find((message) => message.author === "Leileqi" && tokens.every((token) => message.body.includes(token)));
}

function expectUserRoundReceipts(
  repository: AgentChatRepository,
  groupId: string,
  tokenByProvider: Record<PresetProvider, string>,
  participantIdByProvider: Map<PresetProvider, string>,
  expectedState: "read" | "unread"
): void {
  const message = findUserRoundMessage(repository, groupId, tokenByProvider);

  expect(message, summarizeSnapshot(repository, groupId)).toBeDefined();

  for (const provider of requestedProviders) {
    const receipt = message?.receipts.find((item) => item.participantId === participantIdByProvider.get(provider));

    expect(receipt, `${providerDisplayName[provider]} receipt missing\n${summarizeSnapshot(repository, groupId)}`).toBeDefined();
    expect(
      receipt?.state,
      `${providerDisplayName[provider]} receipt should be ${expectedState}\n${summarizeSnapshot(repository, groupId)}`
    ).toBe(expectedState);

    if (expectedState === "read") {
      expect(receipt?.detail).toMatch(/^delivered through terminal stdin/);
      expect(receipt?.deliveredAt).toBeTruthy();
    }
  }
}

describe.runIf(liveEnabled)("live provider tmux workspaces", () => {
  let cleanupDir: string | undefined;
  let manager: TerminalSessionManager | undefined;
  const tmuxNames: string[] = [];

  afterEach(() => {
    manager?.dispose();
    manager = undefined;

    for (const tmuxName of tmuxNames.splice(0)) {
      killTmuxSession(tmuxName);
    }

    if (cleanupDir) {
      rmSync(cleanupDir, { recursive: true, force: true });
      cleanupDir = undefined;
    }
  });

  it("runs real preset providers through AgentChat ready/send/subgroup paths", async () => {
    for (const provider of requestedProviders) {
      assertLiveProviderPreflight(provider);
    }

    cleanupDir = mkdtempSync(join(tmpdir(), "agentchat-live-provider-"));
    const projectPath = join(cleanupDir, "project");
    writeOpenCodeSmokeConfig(projectPath);
    const db = openAgentChatDatabase(join(cleanupDir, "agentchat.sqlite"));
    seedDevelopmentData(db, projectPath);
    const repository = new AgentChatRepository(db);
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window);
    const api = buildLocalApi(repository, {
      readyDeliveryDelayMs: Number(process.env.AGENTCHAT_LIVE_PROVIDER_READY_DELAY_MS ?? 5_000),
      writeToWorkspace: (workspaceSessionId, batchText) => manager?.writeWorkspaceSession(workspaceSessionId, batchText)
    });
    const verifiedPresetContacts = new Map<PresetProvider, string>();

    for (const provider of requestedProviders) {
      verifiedPresetContacts.set(provider, await createVerifiedPresetContact(api, provider));
    }

    const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
    const groupSnapshot = repository.createGroup({
      name: "Live Provider Smoke",
      projectPath
    });
    const groupId = groupSnapshot.activeGroupId;
    const channelId = groupSnapshot.channels[0]?.id;

    expect(channelId).toBeDefined();

    let snapshot = groupSnapshot;
    for (const provider of requestedProviders) {
      snapshot = repository.addAgentParticipant({
        groupId,
        agentId: verifiedPresetContacts.get(provider) ?? provider,
        alias: providerDisplayName[provider]
      });
    }

    const workspaces: LiveWorkspace[] = [];
    for (const agent of snapshot.agents) {
      const launchInfo = repository.getWorkspaceLaunchInfo(agent.participantId, groupId);

      expect(launchInfo).toBeDefined();
      expect(launchInfo?.agentMode).toBe("tmux");
      expect(`${launchInfo?.agentCommand ?? ""} ${(launchInfo?.agentArgs ?? []).join(" ")}`).not.toContain("agc real-agent");

      const opened = manager.openWorkspace({
        ...(launchInfo as WorkspaceLaunchInput),
        apiBaseUrl: baseUrl,
        authToken: `local-token-${launchInfo?.workspaceSessionId}`
      });
      const provider = launchInfo?.agentProvider as PresetProvider;
      const tmuxName = workspaceTmuxSessionName(opened.workspaceSessionId);

      tmuxNames.push(tmuxName);
      workspaces.push({
        provider,
        participantId: agent.participantId,
        workspaceSessionId: opened.workspaceSessionId,
        tmuxName
      });
    }

    await waitFor(
      () => workspaces.every((workspace) => tmuxHasSession(workspace.tmuxName)),
      () => `Not all tmux sessions started:\n${workspaces.map((workspace) => `${workspace.provider}: ${workspace.tmuxName}`).join("\n")}`,
      30_000
    );

    await wait(Number(process.env.AGENTCHAT_LIVE_PROVIDER_STARTUP_WAIT_MS ?? 15_000));

    for (const workspace of workspaces) {
      if (isWorkspaceTrustPrompt(captureTmux(workspace.tmuxName))) {
        manager.writeWorkspaceSession(workspace.workspaceSessionId, "1");
      }
    }

    await wait(5_000);

    for (const workspace of workspaces) {
      const output = captureTmux(workspace.tmuxName);

      if (workspace.provider === "hermes" && isHermesSetupRequired(output)) {
        throw new Error(
          "Hermes is installed but cannot start a real agent session because no model provider is configured. Run `hermes setup --quick` or `hermes model`, then rerun this smoke."
        );
      }
    }

    const subgroupCreator = workspaces.find((workspace) => workspace.provider === "codex") ?? workspaces[0];
    const subgroupMember = workspaces.find((workspace) => workspace.provider !== subgroupCreator.provider);
    const allExpectedProviderTokens: Array<{ provider: PresetProvider; token: string }> = [];
    const participantIdByProvider = new Map(workspaces.map((workspace) => [workspace.provider, workspace.participantId]));

    for (const round of [1, 2, 3]) {
      const tokenByProvider = Object.fromEntries(
        requestedProviders.map((provider) => {
          const token = `${provider}-live-r${round}-${Date.now().toString(36)}`;
          allExpectedProviderTokens.push({ provider, token });

          return [provider, token];
        })
      ) as Record<PresetProvider, string>;
      const subgroup =
        round === 1 && subgroupCreator && subgroupMember
          ? {
              creator: subgroupCreator.provider,
              memberId: subgroupMember.participantId,
              name: `live-smoke-${Date.now().toString(36)}`
            }
          : undefined;

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId,
          channelId,
          body: buildRoundPrompt(round, tokenByProvider, subgroup)
        }
      });

      expectUserRoundReceipts(repository, groupId, tokenByProvider, participantIdByProvider, "unread");

      for (const workspace of workspaces) {
        manager.writeWorkspaceSession(
          workspace.workspaceSessionId,
          "AgentChat live smoke operator prompt: execute the shell command `agc ready` now from this real provider workspace. Do not merely say you are ready. After the AgentChat unread batch arrives, follow its instructions by executing the requested agc commands such as `agc send --channel main ...`, then stop writing and wait."
        );
      }

      await waitFor(
        () => workspaces.every((workspace) => !captureTmux(workspace.tmuxName).includes("AgentChat configured CLI exited with status")),
        () =>
          [
            "One or more provider panes exited back to the workspace shell.",
            ...workspaces.map((workspace) => `${workspace.provider}:\n${captureTmux(workspace.tmuxName)}`)
          ].join("\n\n"),
        15_000
      );

      await waitFor(
        () => {
          return providerTokenMessagesArrived(repository, groupId, tokenByProvider);
        },
        () =>
          [
            `Live smoke round ${round} did not receive every provider response.`,
            summarizeSnapshot(repository, groupId),
            ...workspaces.map((workspace) => `\n--- ${workspace.provider} ${workspace.tmuxName} ---\n${captureTmux(workspace.tmuxName)}`)
          ].join("\n"),
          Number(process.env.AGENTCHAT_LIVE_PROVIDER_ROUND_TIMEOUT_MS ?? 420_000)
      );

      expectUserRoundReceipts(repository, groupId, tokenByProvider, participantIdByProvider, "read");

      const receiptStates = repository
        .getSnapshot(groupId)
        .messages.flatMap((message) => message.receipts)
        .map((receipt) => receipt.state);

      expect(receiptStates).not.toContain("failed");

      if (subgroup) {
        const creator = subgroupCreator;

        manager.writeWorkspaceSession(
          creator.workspaceSessionId,
          [
            "AgentChat live smoke operator prompt:",
            `Use your real provider workspace capability to create the subgroup now with this command: agc subgroup create --name "${subgroup.name}" --members ${subgroup.memberId} --message "Live smoke subgroup created from a real provider workspace."`,
            "After creating it, use agc send --channel main to briefly report that the subgroup was created."
          ].join("\n")
        );

        await waitFor(
          () =>
            repository
              .getSnapshot(groupId)
              .channels.some((channel) => channel.type === "subgroup" && channel.name === subgroup.name),
          () =>
            [
              `Live smoke subgroup was not created by ${providerDisplayName[subgroup.creator]}.`,
              summarizeSnapshot(repository, groupId),
              ...workspaces.map((workspace) => `\n--- ${workspace.provider} ${workspace.tmuxName} ---\n${captureTmux(workspace.tmuxName)}`)
            ].join("\n"),
          Number(process.env.AGENTCHAT_LIVE_PROVIDER_SUBGROUP_TIMEOUT_MS ?? 420_000)
        );

        let subgroupSnapshot = repository.getSnapshot(groupId);
        const subgroupChannel = subgroupSnapshot.channels.find((channel) => channel.type === "subgroup" && channel.name === subgroup.name);
        const subgroupInitialMessage = subgroupSnapshot.messages.find(
          (message) => message.channelId === subgroupChannel?.id && message.body.includes("Live smoke subgroup created from a real provider workspace.")
        );
        const creatorReceipt = subgroupInitialMessage?.receipts.find((receipt) => receipt.participantId === creator.participantId);
        const memberReceipt = subgroupInitialMessage?.receipts.find((receipt) => receipt.participantId === subgroup.memberId);

        expect(
          subgroupInitialMessage,
          [`Live smoke subgroup initial message was not persisted.`, summarizeSnapshot(repository, groupId)].join("\n\n")
        ).toBeDefined();
        expect(creatorReceipt, "Subgroup creator must not receive its own initial message through AgentChat delivery.").toBeUndefined();
        expect(memberReceipt?.state, "Subgroup member should have a delivery receipt for the initial subgroup message.").not.toBe("failed");
        expect(memberReceipt?.state, "Subgroup member should have a delivery receipt for the initial subgroup message.").not.toBe("skipped");

        if (memberReceipt?.state !== "read") {
          const memberWorkspace = workspaces.find((workspace) => workspace.participantId === subgroup.memberId);

          expect(memberWorkspace).toBeDefined();
          manager.writeWorkspaceSession(
            memberWorkspace?.workspaceSessionId ?? "",
            "AgentChat live smoke operator prompt: execute the shell command `agc ready` now so the new subgroup initial message enters this real provider workspace. Do not merely say you are ready."
          );

          await waitFor(
            () => {
              subgroupSnapshot = repository.getSnapshot(groupId);
              const nextSubgroupChannel = subgroupSnapshot.channels.find((channel) => channel.type === "subgroup" && channel.name === subgroup.name);
              const nextSubgroupInitialMessage = subgroupSnapshot.messages.find(
                (message) =>
                  message.channelId === nextSubgroupChannel?.id && message.body.includes("Live smoke subgroup created from a real provider workspace.")
              );
              const nextMemberReceipt = nextSubgroupInitialMessage?.receipts.find((receipt) => receipt.participantId === subgroup.memberId);

              return nextMemberReceipt?.state === "read";
            },
            () =>
              [
                `Live smoke subgroup initial message was not delivered to ${subgroup.memberId} after agc ready.`,
                summarizeSnapshot(repository, groupId),
                ...workspaces.map((workspace) => `\n--- ${workspace.provider} ${workspace.tmuxName} ---\n${captureTmux(workspace.tmuxName)}`)
              ].join("\n"),
            Number(process.env.AGENTCHAT_LIVE_PROVIDER_SUBGROUP_TIMEOUT_MS ?? 420_000)
          );
        }
      }
    }

    const finalSnapshot = repository.getSnapshot(groupId);
    for (const { provider, token } of allExpectedProviderTokens) {
      expect(finalSnapshot.messages.some((message) => message.author === providerDisplayName[provider] && message.body.includes(token))).toBe(true);
    }

    expect(requestedProviders.length <= 1 || finalSnapshot.channels.some((channel) => channel.type === "subgroup" && channel.name.startsWith("live-smoke-"))).toBe(true);

    await api.close();
  }, Number(process.env.AGENTCHAT_LIVE_PROVIDER_TEST_TIMEOUT_MS ?? 1_800_000));

  it.runIf(restartSmokeEnabled)("restarts a real provider workspace with recovery history and preserves queued receipts", async () => {
    const provider = requestedProviders[0] ?? "codex";

    assertLiveProviderPreflight(provider);

    cleanupDir = mkdtempSync(join(tmpdir(), "agentchat-live-restart-"));
    const projectPath = join(cleanupDir, "project");
    writeOpenCodeSmokeConfig(projectPath);
    const db = openAgentChatDatabase(join(cleanupDir, "agentchat.sqlite"));
    seedDevelopmentData(db, projectPath);
    const repository = new AgentChatRepository(db);
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window);
    const api = buildLocalApi(repository, {
      readyDeliveryDelayMs: Number(process.env.AGENTCHAT_LIVE_PROVIDER_READY_DELAY_MS ?? 5_000),
      writeToWorkspace: (workspaceSessionId, batchText) => manager?.writeWorkspaceSession(workspaceSessionId, batchText)
    });

    try {
      const verifiedContactId = await createVerifiedPresetContact(api, provider);
      const baseUrl = await api.listen({ host: "127.0.0.1", port: 0 });
      const groupSnapshot = repository.createGroup({
        name: "Live Restart Smoke",
        projectPath
      });
      const groupId = groupSnapshot.activeGroupId;
      const channelId = groupSnapshot.channels[0]?.id;

      expect(channelId).toBeDefined();

      const participantSnapshot = repository.addAgentParticipant({
        groupId,
        agentId: verifiedContactId,
        alias: providerDisplayName[provider]
      });
      const participant = participantSnapshot.agents.find((agent) => agent.name === providerDisplayName[provider]);

      expect(participant).toBeDefined();

      const launchInfo = repository.getWorkspaceLaunchInfo(participant?.participantId ?? "", groupId);

      expect(launchInfo).toBeDefined();
      expect(launchInfo?.agentMode).toBe("tmux");
      expect(`${launchInfo?.agentCommand ?? ""} ${(launchInfo?.agentArgs ?? []).join(" ")}`).not.toContain("agc real-agent");

      const opened = manager.openWorkspace({
        ...(launchInfo as WorkspaceLaunchInput),
        apiBaseUrl: baseUrl,
        authToken: `local-token-${launchInfo?.workspaceSessionId}`
      });
      const tmuxName = workspaceTmuxSessionName(opened.workspaceSessionId);

      tmuxNames.push(tmuxName);

      await waitFor(
        () => tmuxHasSession(tmuxName),
        () => `Restart smoke tmux session did not start:\n${captureTmux(tmuxName)}`,
        30_000
      );
      await wait(Number(process.env.AGENTCHAT_LIVE_PROVIDER_STARTUP_WAIT_MS ?? 15_000));

      if (isWorkspaceTrustPrompt(captureTmux(tmuxName))) {
        manager.writeWorkspaceSession(opened.workspaceSessionId, "1");
        await wait(5_000);
      }

      if (provider === "hermes" && isHermesSetupRequired(captureTmux(tmuxName))) {
        throw new Error(
          "Hermes is installed but cannot start a real agent session because no model provider is configured. Run `hermes setup --quick` or `hermes model`, then rerun this smoke."
        );
      }

      await wait(Number(process.env.AGENTCHAT_LIVE_PROVIDER_READY_DELAY_MS ?? 5_000) + 2_000);

      const restartLaunchInfo = repository.getWorkspaceLaunchInfo(participant?.participantId ?? "", groupId);
      const restarted = manager.restartWorkspace({
        ...(restartLaunchInfo as WorkspaceLaunchInput),
        apiBaseUrl: baseUrl,
        authToken: `local-token-${restartLaunchInfo?.workspaceSessionId}`
      });

      expect(restarted.workspaceSessionId).toBe(opened.workspaceSessionId);
      expect(workspaceTmuxSessionName(restarted.workspaceSessionId)).toBe(tmuxName);

      await waitFor(
        () => tmuxHasSession(tmuxName),
        () => `Restart smoke tmux session disappeared after restart:\n${captureTmux(tmuxName)}`,
        30_000
      );
      await wait(Number(process.env.AGENTCHAT_LIVE_PROVIDER_RESTART_WAIT_MS ?? 15_000));

      if (isWorkspaceTrustPrompt(captureTmux(tmuxName))) {
        manager.writeWorkspaceSession(restarted.workspaceSessionId, "1");
        await wait(5_000);
      }

      const afterRestartToken = `${provider}-restart-after-${Date.now().toString(36)}`;
      const queuedMessageText = [
        `${providerDisplayName[provider]}, this message arrived while the workspace was restarting.`,
        "It must remain unread until this workspace calls agc ready after restart recovery.",
        `When you receive it in an unread batch, execute: agc send --channel main "${afterRestartToken}"`
      ].join("\n");

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId,
          channelId,
          body: queuedMessageText
        }
      });

      const queuedBeforeRecovery = repository
        .getSnapshot(groupId)
        .messages.find((message) => message.body.includes(afterRestartToken))
        ?.receipts.find((receipt) => receipt.participantId === participant?.participantId);

      expect(
        queuedBeforeRecovery?.state,
        [`Restart smoke receipt should be unread before recovery injection.`, summarizeSnapshot(repository, groupId), captureTmux(tmuxName)].join("\n\n")
      ).toBe("unread");

      const recoveryHistory = repository.buildWorkspaceRecoveryHistory(restarted.workspaceSessionId);

      manager.writeWorkspaceSession(restarted.workspaceSessionId, `\n${recoveryHistory}\n`);

      const queuedAfterRecovery = repository
        .getSnapshot(groupId)
        .messages.find((message) => message.body.includes(afterRestartToken))
        ?.receipts.find((receipt) => receipt.participantId === participant?.participantId);

      expect(
        queuedAfterRecovery?.state,
        [`Restart recovery must not mark queued receipts read.`, summarizeSnapshot(repository, groupId), captureTmux(tmuxName)].join("\n\n")
      ).toBe("unread");

      if (provider === "codex") {
        await waitFor(
          () => captureTmux(tmuxName).includes("--- AgentChat workspace restart recovery ---"),
          () => `Restart recovery text did not appear in provider workspace:\n${captureTmux(tmuxName)}`,
          60_000
        );
      }

      manager.writeWorkspaceSession(
        restarted.workspaceSessionId,
        "AgentChat restart smoke operator prompt: now execute the shell command `agc ready`. Do not merely say you are ready. After the unread batch arrives, execute its requested agc send command."
      );

      await waitFor(
        () => {
          const snapshot = repository.getSnapshot(groupId);
          const queuedReceipt = snapshot.messages
            .find((message) => message.body.includes(afterRestartToken))
            ?.receipts.find((receipt) => receipt.participantId === participant?.participantId);
          const providerSentToken = snapshot.messages.some(
            (message) => message.author === providerDisplayName[provider] && message.body.includes(afterRestartToken)
          );

          return queuedReceipt?.state === "read" && providerSentToken;
        },
        () => [`Restart smoke queued message was not delivered after agc ready.`, summarizeSnapshot(repository, groupId), captureTmux(tmuxName)].join("\n\n"),
        Number(process.env.AGENTCHAT_LIVE_PROVIDER_ROUND_TIMEOUT_MS ?? 420_000)
      );
    } finally {
      await api.close();
    }
  }, Number(process.env.AGENTCHAT_LIVE_PROVIDER_TEST_TIMEOUT_MS ?? 1_800_000));
});
