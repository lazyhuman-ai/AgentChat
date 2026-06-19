import "./styles.css";

import { useEffect, useMemo, useState, type ReactElement } from "react";

import { MembersPanel } from "./components/MembersPanel";
import { MessageList } from "./components/MessageList";
import { ProjectRail } from "./components/ProjectRail";
import { Sidebar } from "./components/Sidebar";
import type { AgentChatSnapshot } from "../../shared/types";
import { createGroup, createMessage, getSnapshot, retryDeliveryReceipt, skipDeliveryReceipt } from "./services/agentchatApi";

export function App(): ReactElement {
  const [snapshot, setSnapshot] = useState<AgentChatSnapshot | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<string>("main");
  const [apiBaseUrl, setApiBaseUrl] = useState<string>("");
  const [activeTerminalId, setActiveTerminalId] = useState<string | null>(null);
  const [terminalAgentName, setTerminalAgentName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isCreateProjectOpen, setIsCreateProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectPath, setNewProjectPath] = useState("");

  useEffect(() => {
    window.agentchat
      .getApiBaseUrl()
      .then(async (baseUrl) => {
        setApiBaseUrl(baseUrl);
        return getSnapshot(baseUrl);
      })
      .then((nextSnapshot) => {
        setSnapshot(nextSnapshot);
        setSelectedChannelId(nextSnapshot.channels[0]?.id ?? "main");
      })
      .catch((unknownError: unknown) => {
        setError(unknownError instanceof Error ? unknownError.message : "Failed to load AgentChat data.");
      });
  }, []);

  const activateSnapshot = (nextSnapshot: AgentChatSnapshot) => {
    setSnapshot(nextSnapshot);
    setSelectedChannelId(nextSnapshot.channels[0]?.id ?? "main");
    setActiveTerminalId(null);
    setTerminalAgentName(null);
  };

  const selectedChannel = snapshot?.channels.find((channel) => channel.id === selectedChannelId) ?? snapshot?.channels[0];
  const selectedMessages = useMemo(
    () => snapshot?.messages.filter((message) => message.channelId === selectedChannel?.id) ?? [],
    [selectedChannel?.id, snapshot?.messages]
  );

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

  const openWorkspace = async (agentId: string) => {
    const result = await window.agentchat.openWorkspace(agentId, snapshot?.activeGroupId);
    const agent = snapshot?.agents.find((candidate) => candidate.id === agentId);

    setActiveTerminalId(result.terminalId);
    setTerminalAgentName(agent?.name ?? agentId);
  };

  if (error) {
    return (
      <main className="boot-state">
        <strong>AgentChat failed to load</strong>
        <span>{error}</span>
      </main>
    );
  }

  if (!snapshot || !selectedChannel) {
    return (
      <main className="boot-state">
        <strong>Loading AgentChat</strong>
        <span>Opening the local SQLite workspace...</span>
      </main>
    );
  }

  return (
    <main className="app-shell">
      <ProjectRail
        onOpenCreateProject={() => setIsCreateProjectOpen(true)}
        onSelectProject={(projectId) => void selectProject(projectId)}
        projects={snapshot.projects}
      />
      <Sidebar
        agents={snapshot.agents}
        channels={snapshot.channels}
        onSelectChannel={setSelectedChannelId}
        selectedChannelId={selectedChannel.id}
      />
      <MessageList
        activeGroupId={snapshot.activeGroupId}
        messages={selectedMessages}
        onRetryReceipt={retryReceipt}
        onSendMessage={sendMessage}
        onSkipReceipt={skipReceipt}
        selectedChannelId={selectedChannel.id}
        selectedChannelName={selectedChannel.name}
      />
      <MembersPanel
        activeTerminalId={activeTerminalId}
        agents={snapshot.agents}
        onOpenWorkspace={(agentId) => void openWorkspace(agentId)}
        terminalAgentName={terminalAgentName}
      />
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
                placeholder="Defaults to AgentChat runtime path"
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
    </main>
  );
}
