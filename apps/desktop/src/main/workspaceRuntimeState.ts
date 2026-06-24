import type { AgentChatRepository } from "./db/repository";
import type { WorkspaceRuntimeEvent } from "./terminal/sessionManager";

type SnapshotSender = (groupId: string) => void;

export function applyWorkspaceRuntimeEvent(
  repository: AgentChatRepository,
  sendSnapshotChanged: SnapshotSender,
  event: WorkspaceRuntimeEvent
): void {
  const currentSession = repository.getWorkspaceSession(event.workspaceSessionId);
  const nextStatus =
    currentSession?.status === "online" && event.status === "working" && !event.error ? "online" : event.status;
  const session = repository.updateWorkspaceSessionRuntime(event.workspaceSessionId, {
    status: nextStatus,
    processId: event.processId,
    lastError: event.error,
    started: event.started,
    seen: event.seen
  });

  if (session) {
    sendSnapshotChanged(session.groupId);
  }
}

export function recordWorkspaceRuntimeError(
  repository: AgentChatRepository,
  sendSnapshotChanged: SnapshotSender,
  workspaceSessionId: string,
  message: string
): void {
  const session = repository.updateWorkspaceSessionRuntime(workspaceSessionId, {
    status: "error",
    processId: null,
    lastError: message
  });

  if (session) {
    sendSnapshotChanged(session.groupId);
  }
}
