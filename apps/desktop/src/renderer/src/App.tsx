import "./styles.css";

import { useEffect, useMemo, useState, type ReactElement } from "react";

import { MembersPanel } from "./components/MembersPanel";
import { MessageList } from "./components/MessageList";
import { ProjectRail } from "./components/ProjectRail";
import { Sidebar } from "./components/Sidebar";
import { WorkspaceTerminal } from "./components/WorkspaceTerminal";
import type { AgentChatSnapshot, AgentDirectoryItem } from "../../shared/types";
import { isPresetProviderId, presetProviderGuides } from "../../shared/providerCatalog";
import {
  addChannelMember,
  addAgentParticipant,
  createAgentDirectoryItem,
  createGroup,
  createMessage,
  deleteChannel,
  deleteProjectGroup,
  getAgentDirectory,
  getSnapshot,
  probeAgent,
  removeAgentParticipant,
  removeChannelMember,
  retryDeliveryReceipt,
  skipDeliveryReceipt
} from "./services/agentchatApi";

type ActiveView =
  | { type: "channel"; channelId: string }
  | { type: "workspace"; agentId: string }
  | { type: "agent-directory" };

type ProbeResult = Awaited<ReturnType<typeof probeAgent>>;

function formatProbeLog(probe: ProbeResult): string {
  return [
    `provider=${probe.provider}`,
    `command=${probe.command}`,
    `args=${probe.args.length > 0 ? probe.args.join(" ") : "(none)"}`,
    ...probe.logs,
    probe.adapter?.launch ? `adapter launch=${[probe.adapter.launch.command, ...probe.adapter.launch.args].filter(Boolean).join(" ")}` : undefined,
    probe.adapter?.resume ? `adapter resume=${probe.adapter.resume.args.join(" ")}` : undefined,
    probe.preflight?.reason ? `preflight reason=${probe.preflight.reason}` : undefined,
    probe.preflight?.action ? `preflight action=${probe.preflight.action}` : undefined,
    probe.resume?.reason ? `resume reason=${probe.resume.reason}` : undefined,
    probe.resume?.action ? `resume action=${probe.resume.action}` : undefined
  ]
    .filter(Boolean)
    .join("\n");
}

function formatSavedProbeSummary(value?: string): string {
  if (!value) {
    return "No probe log saved.";
  }

  try {
    const probe = JSON.parse(value) as {
      ok?: boolean;
      provider?: string;
      command?: string;
      args?: string[];
      version?: string;
      adapter?: {
        launch?: { command?: string; args?: string[]; summary?: string };
        resume?: { args?: string[]; summary?: string };
      };
      preflight?: { ok?: boolean; reason?: string; action?: string };
      resume?: { ok?: boolean; reason?: string; action?: string; sessionId?: string };
    };

    return [
      `probe=${probe.ok ? "ok" : "failed"}`,
      probe.provider ? `provider=${probe.provider}` : undefined,
      probe.command ? `command=${probe.command}` : undefined,
      probe.args ? `args=${probe.args.length > 0 ? probe.args.join(" ") : "(none)"}` : undefined,
      probe.version ? `version=${probe.version}` : undefined,
      probe.preflight ? `preflight=${probe.preflight.ok ? "ok" : "failed"}` : undefined,
      probe.preflight?.reason ? `preflight reason=${probe.preflight.reason}` : undefined,
      probe.preflight?.action ? `preflight action=${probe.preflight.action}` : undefined,
      probe.resume ? `resume=${probe.resume.ok ? "ok" : "failed"}` : undefined,
      probe.resume?.sessionId ? `resume session=${probe.resume.sessionId}` : undefined,
      probe.resume?.reason ? `resume reason=${probe.resume.reason}` : undefined,
      probe.resume?.action ? `resume action=${probe.resume.action}` : undefined,
      probe.adapter?.launch ? `adapter launch=${[probe.adapter.launch.command, ...(probe.adapter.launch.args ?? [])].filter(Boolean).join(" ")}` : undefined,
      probe.adapter?.launch?.summary ? `adapter launch summary=${probe.adapter.launch.summary}` : undefined,
      probe.adapter?.resume ? `adapter resume=${(probe.adapter.resume.args ?? []).join(" ")}` : undefined,
      probe.adapter?.resume?.summary ? `adapter resume summary=${probe.adapter.resume.summary}` : undefined
    ]
      .filter(Boolean)
      .join("\n");
  } catch {
    return "Saved probe log could not be parsed.";
  }
}

export function App(): ReactElement {
  const [snapshot, setSnapshot] = useState<AgentChatSnapshot | null>(null);
  const [activeView, setActiveView] = useState<ActiveView>({ type: "channel", channelId: "main" });
  const [apiBaseUrl, setApiBaseUrl] = useState<string>("");
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [terminalAgentName, setTerminalAgentName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const [isAddAgentOpen, setIsAddAgentOpen] = useState(false);
  const [directory, setDirectory] = useState<AgentDirectoryItem[]>([]);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newParticipantAgentId, setNewParticipantAgentId] = useState("");
  const [newParticipantAlias, setNewParticipantAlias] = useState("");
  const [newAgentProvider, setNewAgentProvider] = useState("codex");
  const [newAgentName, setNewAgentName] = useState("Codex");
  const [newAgentMode, setNewAgentMode] = useState<"tmux" | "native_terminal">("tmux");
  const [customAgentName, setCustomAgentName] = useState("");
  const [customCommand, setCustomCommand] = useState("");
  const [customArgs, setCustomArgs] = useState("");
  const [customEnv, setCustomEnv] = useState("");
  const [customMode, setCustomMode] = useState<"tmux" | "native_terminal" | "bridge">("tmux");
  const [probeLog, setProbeLog] = useState<string>("");

  useEffect(() => {
    window.agentchat
      .getApiBaseUrl()
      .then(async (baseUrl) => {
        setApiBaseUrl(baseUrl);
        const [nextSnapshot, items] = await Promise.all([getSnapshot(baseUrl), getAgentDirectory(baseUrl)]);

        return { items, nextSnapshot };
      })
      .then(({ items, nextSnapshot }) => {
        setSnapshot(nextSnapshot);
        setActiveView({ type: "channel", channelId: nextSnapshot.channels[0]?.id ?? "main" });
        setDirectory(items);
      })
      .catch((unknownError: unknown) => {
        setError(unknownError instanceof Error ? unknownError.message : "Failed to load AgentChat data.");
      });
  }, []);

  useEffect(() => {
    if (!apiBaseUrl || !snapshot?.activeGroupId) {
      return;
    }

    const interval = window.setInterval(() => {
      void getSnapshot(apiBaseUrl, snapshot.activeGroupId)
        .then((nextSnapshot) => setSnapshot(nextSnapshot))
        .catch(() => {
          // Keep the current view usable if a transient local API refresh fails.
        });
    }, 1_000);

    return () => window.clearInterval(interval);
  }, [apiBaseUrl, snapshot?.activeGroupId]);

  useEffect(() => {
    return window.agentchat.onSnapshotChanged((nextSnapshot) => {
      setSnapshot((currentSnapshot) => {
        if (!currentSnapshot || currentSnapshot.activeGroupId !== nextSnapshot.activeGroupId) {
          return currentSnapshot;
        }

        return nextSnapshot;
      });
    });
  }, []);

  const activateSnapshot = (nextSnapshot: AgentChatSnapshot) => {
    setSnapshot(nextSnapshot);
    setActiveView({ type: "channel", channelId: nextSnapshot.channels[0]?.id ?? "main" });
    setActiveTerminalId(null);
    setTerminalAgentName(null);
  };

  const applySnapshot = (nextSnapshot: AgentChatSnapshot) => {
    const currentView = activeView;
    const nextView =
      currentView.type === "channel" && nextSnapshot.channels.some((channel) => channel.id === currentView.channelId)
        ? currentView
        : currentView.type === "workspace" && nextSnapshot.agents.some((agent) => agent.id === currentView.agentId)
          ? currentView
          : currentView.type === "agent-directory"
            ? currentView
            : { type: "channel" as const, channelId: nextSnapshot.channels[0]?.id ?? "main" };

    if (nextView.type !== "workspace") {
      setActiveTerminalId(null);
      setTerminalAgentName(null);
    }

    setSnapshot(nextSnapshot);
    setActiveView(nextView);
  };

  const activeChannelId = activeView.type === "channel" ? activeView.channelId : snapshot?.channels[0]?.id;
  const selectedChannel = snapshot?.channels.find((channel) => channel.id === activeChannelId) ?? snapshot?.channels[0];
  const selectedAgent = activeView.type === "workspace" ? snapshot?.agents.find((agent) => agent.id === activeView.agentId) : undefined;
  const activeProject = snapshot?.projects.find((project) => project.active);
  const isDemoProject = activeProject?.name === "AgentChat Product Design";
  const selectedMessages = useMemo(
    () => snapshot?.messages.filter((message) => message.channelId === selectedChannel?.id) ?? [],
    [selectedChannel?.id, snapshot?.messages]
  );
  const selectedPresetGuide = isPresetProviderId(newAgentProvider) ? presetProviderGuides[newAgentProvider] : undefined;

  const sendMessage = async (body: string) => {
    if (!snapshot || !selectedChannel) {
      return;
    }

    const nextSnapshot = await createMessage(apiBaseUrl, {
      groupId: snapshot.activeGroupId,
      channelId: selectedChannel.id,
      body
    });

    setSnapshot(nextSnapshot);
  };

  const skipReceipt = async (receiptId: string) => {
    if (!apiBaseUrl) {
      return;
    }

    setSnapshot(await skipDeliveryReceipt(apiBaseUrl, receiptId));
  };

  const retryReceipt = async (receiptId: string) => {
    if (!apiBaseUrl) {
      return;
    }

    setSnapshot(await retryDeliveryReceipt(apiBaseUrl, receiptId));
  };

  const selectProject = async (projectId: string) => {
    if (!apiBaseUrl || projectId === snapshot?.activeGroupId) {
      return;
    }

    activateSnapshot(await getSnapshot(apiBaseUrl, projectId));
  };

  const createProject = async () => {
    if (!apiBaseUrl) {
      return;
    }

    if (!newProjectName.trim()) {
      return;
    }

    activateSnapshot(
      await createGroup(apiBaseUrl, {
        name: newProjectName.trim(),
        projectPath: newProjectPath.trim() || undefined
      })
    );
    setNewProjectName("");
    setNewProjectPath("");
    setIsCreateProjectOpen(false);
  };

  const refreshDirectory = async () => {
    if (!apiBaseUrl) {
      return;
    }

    setDirectory(await getAgentDirectory(apiBaseUrl));
  };

  const savePresetAgent = async () => {
    if (!apiBaseUrl || !newAgentName.trim()) {
      return;
    }

    const providerName = newAgentProvider === "claude" ? "Claude Code" : newAgentProvider[0].toUpperCase() + newAgentProvider.slice(1);
    const probe = await probeAgent(apiBaseUrl, {
      provider: newAgentProvider,
      mode: newAgentMode
    });

    setProbeLog(formatProbeLog(probe));

    if (!probe.ok) {
      return;
    }

    setDirectory(
      await createAgentDirectoryItem(apiBaseUrl, {
        displayName: newAgentName.trim(),
        kind: newAgentProvider === "claude" ? "claude_code" : newAgentProvider,
        adapter: {
          mode: newAgentMode,
          provider: newAgentProvider,
          command: probe.command,
          args: [],
          supportsMcp: true,
          lastProbeJson: JSON.stringify(probe),
          providerVersion: probe.version || providerName
        }
      })
    );
    setNewAgentName(providerName);
  };

  const parseArgs = (value: string) => value.split(/\s+/).map((part) => part.trim()).filter(Boolean);

  const parseEnv = (value: string) =>
    Object.fromEntries(
      value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const equalsAt = line.indexOf("=");

          if (equalsAt === -1) {
            return [line, ""];
          }

          return [line.slice(0, equalsAt), line.slice(equalsAt + 1)];
        })
    );

  const saveCustomAgent = async () => {
    if (!apiBaseUrl || !customAgentName.trim() || !customCommand.trim()) {
      return;
    }

    const args = parseArgs(customArgs);
    const env = parseEnv(customEnv);
    const probe = await probeAgent(apiBaseUrl, {
      provider: "custom",
      command: customCommand.trim(),
      args,
      mode: customMode
    });

    setProbeLog(formatProbeLog(probe));

    if (!probe.ok) {
      return;
    }

    setDirectory(
      await createAgentDirectoryItem(apiBaseUrl, {
        displayName: customAgentName.trim(),
        kind: "custom",
        adapter: {
          mode: customMode,
          provider: "custom",
          command: customCommand.trim(),
          args,
          env,
          supportsMcp: true,
          lastProbeJson: JSON.stringify(probe),
          providerVersion: probe.version
        }
      })
    );
    setCustomAgentName("");
    setCustomCommand("");
    setCustomArgs("");
    setCustomEnv("");
  };

  const addSelectedAgentToProject = async () => {
    if (!apiBaseUrl || !snapshot?.activeGroupId || !newParticipantAgentId || !newParticipantAlias.trim()) {
      return;
    }

    const nextSnapshot = await addAgentParticipant(apiBaseUrl, {
      groupId: snapshot.activeGroupId,
      agentId: newParticipantAgentId,
      alias: newParticipantAlias.trim()
    });
    const created = nextSnapshot.agents.find((agent) => agent.agentId === newParticipantAgentId && agent.name === newParticipantAlias.trim());

    setSnapshot(nextSnapshot);
    setIsAddAgentOpen(false);
    setNewParticipantAgentId("");
    setNewParticipantAlias("");

    if (created) {
      void ensureWorkspaceStarted(created.id, nextSnapshot).catch((unknownError: unknown) => {
        console.error("AgentChat background workspace start failed", unknownError);
      });
    }
  };

  const deleteProject = async (projectId: string) => {
    if (!apiBaseUrl || !snapshot) {
      return;
    }

    const project = snapshot.projects.find((candidate) => candidate.id === projectId);

    if (!project) {
      return;
    }

    if (!window.confirm(`Delete project group "${project.name}"? Messages stay in SQLite history, but the group will leave the active workspace list.`)) {
      return;
    }

    try {
      activateSnapshot(await deleteProjectGroup(apiBaseUrl, projectId));
    } catch (unknownError) {
      window.alert(unknownError instanceof Error ? unknownError.message : "Project group delete failed.");
    }
  };

  const deleteSelectedChannel = async (channelId: string) => {
    if (!apiBaseUrl || !snapshot) {
      return;
    }

    const channel = snapshot.channels.find((candidate) => candidate.id === channelId);

    if (!channel || channel.type === "main") {
      return;
    }

    if (!window.confirm(`Delete channel #${channel.name}? Historical messages remain in SQLite, but future delivery stops.`)) {
      return;
    }

    try {
      applySnapshot(await deleteChannel(apiBaseUrl, snapshot.activeGroupId, channelId));
    } catch (unknownError) {
      window.alert(unknownError instanceof Error ? unknownError.message : "Channel delete failed.");
    }
  };

  const removeProjectAgent = async (participantId: string) => {
    if (!apiBaseUrl || !snapshot) {
      return;
    }

    const agent = snapshot.agents.find((candidate) => candidate.participantId === participantId);

    if (!agent) {
      return;
    }

    if (!window.confirm(`Remove ${agent.name} from this project group? Its workspace session will be archived.`)) {
      return;
    }

    try {
      applySnapshot(await removeAgentParticipant(apiBaseUrl, snapshot.activeGroupId, participantId));
    } catch (unknownError) {
      window.alert(unknownError instanceof Error ? unknownError.message : "Agent remove failed.");
    }
  };

  const addAgentToSelectedChannel = async (participantId: string) => {
    if (!apiBaseUrl || !snapshot || !selectedChannel || selectedChannel.type !== "subgroup") {
      return;
    }

    try {
      applySnapshot(await addChannelMember(apiBaseUrl, snapshot.activeGroupId, selectedChannel.id, participantId));
    } catch (unknownError) {
      window.alert(unknownError instanceof Error ? unknownError.message : "Channel member add failed.");
    }
  };

  const removeAgentFromSelectedChannel = async (participantId: string) => {
    if (!apiBaseUrl || !snapshot || !selectedChannel || selectedChannel.type !== "subgroup") {
      return;
    }

    const agent = snapshot.agents.find((candidate) => candidate.participantId === participantId);

    if (!window.confirm(`Remove ${agent?.name ?? "this agent"} from #${selectedChannel.name}?`)) {
      return;
    }

    try {
      applySnapshot(await removeChannelMember(apiBaseUrl, snapshot.activeGroupId, selectedChannel.id, participantId));
    } catch (unknownError) {
      window.alert(unknownError instanceof Error ? unknownError.message : "Channel member remove failed.");
    }
  };

  const ensureWorkspaceStarted = async (agentId: string, sourceSnapshot = snapshot) => {
    await window.agentchat.openWorkspace(agentId, sourceSnapshot?.activeGroupId);
  };

  const openWorkspace = async (agentId: string, sourceSnapshot = snapshot) => {
    const agent = sourceSnapshot?.agents.find((candidate) => candidate.id === agentId);

    setActiveTerminalId(agent?.workspace ?? null);
    setTerminalAgentName(agent?.name ?? agentId);
    setActiveView({ type: "workspace", agentId });

    const result = await window.agentchat.openWorkspace(agentId, sourceSnapshot?.activeGroupId);

    setActiveTerminalId(result.terminalId);
    setTerminalAgentName(agent?.name ?? agentId);
  };

  const restartWorkspace = async () => {
    if (activeView.type !== "workspace") {
      return;
    }

    const agent = snapshot?.agents.find((candidate) => candidate.id === activeView.agentId);

    setTerminalAgentName(agent?.name ?? activeView.agentId);
    const result = await window.agentchat.restartWorkspace(activeView.agentId, snapshot?.activeGroupId);

    setActiveTerminalId(result.terminalId);
    setTerminalAgentName(agent?.name ?? activeView.agentId);
  };

  if (error) {
    return (
      <main className="boot-state">
        <strong>AgentChat failed to load</strong>
        <span>{error}</span>
      </main>
    );
  }

  if (!snapshot) {
    return (
      <main className="boot-state">
        <strong>Loading AgentChat</strong>
        <span>Opening the local SQLite workspace...</span>
      </main>
    );
  }

  return (
    <main className={`app-shell ${activeView.type === "workspace" ? "workspace-mode" : ""}`}>
      <ProjectRail
        onDeleteProject={(projectId) => void deleteProject(projectId)}
        onOpenAgentDirectory={() => {
          void refreshDirectory();
          setActiveView({ type: "agent-directory" });
        }}
        onOpenCreateProject={() => setIsCreateProjectOpen(true)}
        onSelectProject={(projectId) => void selectProject(projectId)}
        projects={snapshot.projects}
      />
      <Sidebar
        activeAgentId={activeView.type === "workspace" ? activeView.agentId : undefined}
        agents={snapshot.agents}
        channels={snapshot.channels}
        isDemoProject={isDemoProject}
        onDeleteChannel={(channelId) => void deleteSelectedChannel(channelId)}
        onOpenAddAgent={() => setIsAddAgentOpen(true)}
        onOpenWorkspace={(agentId) => void openWorkspace(agentId)}
        onSelectChannel={(channelId) => setActiveView({ type: "channel", channelId })}
        projectName={activeProject?.name ?? "AgentChat"}
        selectedChannelId={activeView.type === "channel" ? selectedChannel?.id : undefined}
        viewMode={activeView.type === "workspace" ? "workspace" : "channel"}
      />
      <div className={`channel-region ${activeView.type === "channel" ? "" : "hidden"}`}>
        {selectedChannel ? (
          <>
          <MessageList
            activeGroupId={snapshot.activeGroupId}
            messages={selectedMessages}
            onRetryReceipt={retryReceipt}
            onSendMessage={sendMessage}
            onSkipReceipt={skipReceipt}
            isDemoProject={isDemoProject}
            selectedChannelId={selectedChannel.id}
            selectedChannelName={selectedChannel.name}
          />
          <MembersPanel
            agents={snapshot.agents}
            onAddAgentToChannel={(participantId) => void addAgentToSelectedChannel(participantId)}
            onOpenWorkspace={(agentId) => void openWorkspace(agentId)}
            onRemoveAgentFromChannel={(participantId) => void removeAgentFromSelectedChannel(participantId)}
            onRemoveAgentFromProject={(participantId) => void removeProjectAgent(participantId)}
            selectedChannel={selectedChannel}
          />
          </>
        ) : null}
      </div>
      <WorkspaceTerminal
        activeTerminalId={activeTerminalId}
        agentName={selectedAgent?.name ?? terminalAgentName}
        agentStatus={selectedAgent?.status}
        onRestartWorkspace={activeView.type === "workspace" ? () => void restartWorkspace() : undefined}
        runtimeDetail={selectedAgent?.runtimeDetail}
        visible={activeView.type === "workspace"}
        workspaceSessionId={selectedAgent?.workspaceSessionId}
      />
      {activeView.type === "agent-directory" ? (
        <section className="directory-view">
          <header className="directory-header">
            <div>
              <h1>Agent Directory</h1>
              <span>Global contacts. Add verified agents to project groups as role aliases.</span>
            </div>
            <button onClick={() => void savePresetAgent()} type="button">
              Add preset
            </button>
          </header>
          <div className="preset-row">
            <select
              value={newAgentProvider}
              onChange={(event) => {
                const provider = event.target.value;
                setNewAgentProvider(provider);
                setNewAgentName(provider === "claude" ? "Claude Code" : provider[0].toUpperCase() + provider.slice(1));
              }}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
              <option value="hermes">Hermes</option>
              <option value="opencode">OpenCode</option>
            </select>
            <input value={newAgentName} onChange={(event) => setNewAgentName(event.target.value)} />
            <details className="advanced-options">
              <summary>Advanced</summary>
              <select value={newAgentMode} onChange={(event) => setNewAgentMode(event.target.value as "tmux" | "native_terminal")}>
                <option value="tmux">Tmux workspace</option>
                <option value="native_terminal">Native Terminal</option>
              </select>
            </details>
          </div>
          {selectedPresetGuide ? (
            <section className="provider-guide" aria-label={`${selectedPresetGuide.displayName} provider adapter details`}>
              <div>
                <strong>{selectedPresetGuide.displayName} preset adapter</strong>
                <span>Default command: {selectedPresetGuide.defaultCommand}</span>
              </div>
              <dl>
                <div>
                  <dt>Interactive launch</dt>
                  <dd>{selectedPresetGuide.interactiveLaunch.join(" ")}</dd>
                </div>
                <div>
                  <dt>Onboarding</dt>
                  <dd>{selectedPresetGuide.onboarding}</dd>
                </div>
                <div>
                  <dt>Preflight</dt>
                  <dd>{selectedPresetGuide.preflight}</dd>
                </div>
                <div>
                  <dt>Resume probe</dt>
                  <dd>{selectedPresetGuide.resumeProbe}</dd>
                </div>
                <div>
                  <dt>stdin delivery</dt>
                  <dd>{selectedPresetGuide.stdinDelivery}</dd>
                </div>
              </dl>
            </section>
          ) : null}
          <form
            className="custom-agent-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveCustomAgent();
            }}
          >
            <header>
              <strong>Add Custom CLI</strong>
              <span>Probe must pass before saving. Env values are stored in local SQLite.</span>
            </header>
            <input
              placeholder="Display name"
              value={customAgentName}
              onChange={(event) => setCustomAgentName(event.target.value)}
            />
            <input
              placeholder="/path/to/agent-cli"
              value={customCommand}
              onChange={(event) => setCustomCommand(event.target.value)}
            />
            <input
              placeholder="Args, space separated"
              value={customArgs}
              onChange={(event) => setCustomArgs(event.target.value)}
            />
            <textarea
              placeholder={"ENV_KEY=value\nSECRET=value"}
              value={customEnv}
              onChange={(event) => setCustomEnv(event.target.value)}
            />
            <details className="advanced-options">
              <summary>Advanced</summary>
              <select value={customMode} onChange={(event) => setCustomMode(event.target.value as "tmux" | "native_terminal" | "bridge")}>
                <option value="tmux">Tmux workspace</option>
                <option value="native_terminal">Native Terminal</option>
                <option value="bridge">Bridge (test only)</option>
              </select>
            </details>
            <button disabled={!customAgentName.trim() || !customCommand.trim()} type="submit">
              Probe and save custom
            </button>
          </form>
          {probeLog ? <pre className="probe-log">{probeLog}</pre> : null}
          <div className="directory-list">
            {directory.map((agent) => (
              <article className="directory-card" key={agent.id}>
                <div>
                  <strong>{agent.displayName}</strong>
                  <span>
                    {agent.provider} · {agent.mode === "tmux" ? "Tmux workspace" : agent.mode === "native_terminal" ? "Native Terminal" : "Bridge"} ·{" "}
                    {agent.verified ? "Verified" : "Not verified"}
                  </span>
                </div>
                <small>
                  {agent.usedByProjects.length > 0
                    ? agent.usedByProjects.map((project) => `${project.groupName} as ${project.alias}`).join(", ")
                    : "Not used by any project"}
                </small>
                <details className="directory-card-details">
                  <summary>Adapter details</summary>
                  <dl>
                    <div>
                      <dt>Command</dt>
                      <dd>{[agent.command, ...agent.args].filter(Boolean).join(" ") || "(none)"}</dd>
                    </div>
                    <div>
                      <dt>Version</dt>
                      <dd>{agent.providerVersion ?? "unknown"}</dd>
                    </div>
                    <div>
                      <dt>Probe</dt>
                      <dd>
                        <pre>{formatSavedProbeSummary(agent.lastProbeJson)}</pre>
                      </dd>
                    </div>
                  </dl>
                </details>
              </article>
            ))}
          </div>
        </section>
      ) : null}
      {isCreateProjectOpen ? (
        <div className="modal-backdrop" role="presentation">
          <form
            className="project-modal"
            onSubmit={(event) => {
              event.preventDefault();
              void createProject();
            }}
          >
            <header>
              <h2>Create Project</h2>
              <p>Create a parent group with its own main channel and agent workspaces.</p>
            </header>
            <label>
              <span>Name</span>
              <input autoFocus value={newProjectName} onChange={(event) => setNewProjectName(event.target.value)} />
            </label>
            <label>
              <span>Project path</span>
              <input
                placeholder="Defaults to ~/AgentChat Workspaces/<project>"
                value={newProjectPath}
                onChange={(event) => setNewProjectPath(event.target.value)}
              />
            </label>
            <footer>
              <button className="secondary-button" onClick={() => setIsCreateProjectOpen(false)} type="button">
                Cancel
              </button>
              <button disabled={!newProjectName.trim()} type="submit">
                Create
              </button>
            </footer>
          </form>
        </div>
      ) : null}
      {isAddAgentOpen ? (
        <div className="modal-backdrop" role="presentation">
          <form
            className="project-modal"
            onSubmit={(event) => {
              event.preventDefault();
              void addSelectedAgentToProject();
            }}
          >
            <header>
              <h2>Add Agent</h2>
              <p>Select a verified global contact and create a project role alias.</p>
            </header>
            <label>
              <span>Verified agent</span>
              <select
                autoFocus
                value={newParticipantAgentId}
                onChange={(event) => {
                  const agentId = event.target.value;
                  const agent = directory.find((candidate) => candidate.id === agentId);

                  setNewParticipantAgentId(agentId);
                  setNewParticipantAlias(agent?.displayName ?? "");
                }}
              >
                <option value="">Select agent</option>
                {directory
                  .filter((agent) => agent.verified)
                  .map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.displayName}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              <span>Alias in this project</span>
              <input value={newParticipantAlias} onChange={(event) => setNewParticipantAlias(event.target.value)} />
            </label>
            <footer>
              <button className="secondary-button" onClick={() => setIsAddAgentOpen(false)} type="button">
                Cancel
              </button>
              <button disabled={!newParticipantAgentId || !newParticipantAlias.trim()} type="submit">
                Add and start workspace
              </button>
            </footer>
          </form>
        </div>
      ) : null}
    </main>
  );
}
