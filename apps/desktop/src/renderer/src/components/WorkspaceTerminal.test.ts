import { describe, expect, it } from "vitest";

import { formatWorkspaceIdentity } from "./WorkspaceTerminal";

describe("WorkspaceTerminal", () => {
  it("keeps the terminal and WorkspaceSession identity visible for restart auditing", () => {
    expect(
      formatWorkspaceIdentity({
        activeTerminalId: "terminal-codex",
        workspaceSessionId: "ws-codex"
      })
    ).toBe("WorkspaceSession ws-codex · Terminal terminal-codex");
  });

  it("does not mix a stale snapshot workspace into the active runtime identity", () => {
    expect(
      formatWorkspaceIdentity({
        activeTerminalId: "terminal-new-runtime",
        workspaceSessionId: "ws-codex"
      })
    ).toBe("WorkspaceSession ws-codex · Terminal terminal-new-runtime");
  });
});
