#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const appExecutable = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "MacOS", "AgentChat");
const appResources = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "Resources");
const workDir = mkdtempSync(join(tmpdir(), "agentchat-ui-smoke-"));
const projectDir = join(workDir, "project");
const port = Number(process.env.AGENTCHAT_SMOKE_CDP_PORT ?? 9446);

mkdirSync(projectDir, { recursive: true });

for (const requiredPath of [
  appExecutable,
  join(appResources, "agc", "index.js"),
  join(appResources, "mcp-server", "index.js")
]) {
  if (!existsSync(requiredPath)) {
    throw new Error(`Packaged AgentChat resource is missing: ${requiredPath}`);
  }
}

const child = spawn(appExecutable, [`--remote-debugging-port=${port}`], {
  cwd: projectDir,
  env: {
    ...process.env,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    AGENTCHAT_DB_PATH: join(workDir, "agentchat.sqlite"),
    AGENTCHAT_PROJECT_PATH: projectDir
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let stderr = "";
let childExited = false;

child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});
child.on("exit", () => {
  childExited = true;
});
child.on("error", (error) => {
  console.error(error.stack ?? error.message);
  process.exit(1);
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getJson(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`${url} ${response.status}`);
  }

  return response.json();
}

async function waitForPage() {
  for (let index = 0; index < 80; index += 1) {
    try {
      const pages = await getJson(`http://127.0.0.1:${port}/json/list`);
      const page = pages.find((entry) => entry.type === "page" && entry.webSocketDebuggerUrl);

      if (page) {
        return page;
      }
    } catch {
      // DevTools endpoint is not ready yet.
    }

    await wait(250);
  }

  throw new Error("Timed out waiting for packaged AgentChat CDP page");
}

async function openWebSocket(url) {
  const socket = new WebSocket(url);

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  return socket;
}

async function cdpCall(socket, id, method, params = {}) {
  socket.send(JSON.stringify({ id, method, params }));

  return new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const message = JSON.parse(event.data.toString());

      if (message.id !== id) {
        return;
      }

      socket.removeEventListener("message", onMessage);

      if (message.error) {
        reject(new Error(`${method}: ${JSON.stringify(message.error)}`));
      } else {
        resolve(message.result);
      }
    };

    socket.addEventListener("message", onMessage);
  });
}

async function evaluate(socket, nextId, expression) {
  const result = await cdpCall(socket, nextId.value, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true
  });
  nextId.value += 1;

  if (result.exceptionDetails) {
    throw new Error(JSON.stringify(result.exceptionDetails));
  }

  return result.result.value;
}

async function waitForExpression(socket, nextId, expression, message, timeoutMs = 10_000) {
  const ok = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        if (${expression}) {
          resolve(true);
        } else if (Date.now() - startedAt > ${timeoutMs}) {
          resolve(false);
        } else {
          setTimeout(tick, 100);
        }
      };
      tick();
    })`
  );

  if (!ok) {
    throw new Error(message);
  }
}

async function stopApp() {
  if (!childExited) {
    child.kill("SIGTERM");
    await wait(800);
  }

  if (!childExited) {
    child.kill("SIGKILL");
    await wait(200);
  }
}

async function main() {
  if (typeof WebSocket !== "function") {
    throw new Error("This smoke test requires a Node runtime with global WebSocket support.");
  }

  const page = await waitForPage();
  const socket = await openWebSocket(page.webSocketDebuggerUrl);
  const nextId = { value: 1 };

  await cdpCall(socket, nextId.value, "Runtime.enable");
  nextId.value += 1;

  const ready = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        const text = document.body?.innerText || "";
        if (text.includes("AgentChat") && text.includes("Product Design") && text.includes("# main")) {
          resolve(true);
        } else if (Date.now() - startedAt > 30000) {
          resolve(false);
        } else {
          setTimeout(tick, 100);
        }
      };
      tick();
    })`
  );

  if (!ready) {
    throw new Error("Initial packaged chat UI did not render expected project/channel text");
  }

  const initialProjects = await evaluate(
    socket,
    nextId,
    `[...document.querySelectorAll(".project-icon")].map((button) => button.textContent.trim())`
  );
  const initialUiState = await evaluate(
    socket,
    nextId,
    `({
      hasComposer: Boolean(document.querySelector(".composer textarea")),
      hasPinnedDeliveryPopover: Boolean(document.querySelector(".delivery-popover")),
      bodyOverflowsWindow: document.body.scrollWidth > window.innerWidth || document.body.scrollHeight > window.innerHeight
    })`
  );

  if (!initialUiState.hasComposer) {
    throw new Error("Message composer is not visible in the initial channel view");
  }

  if (initialUiState.hasPinnedDeliveryPopover) {
    throw new Error("Delivery detail popover is pinned open on initial render");
  }

  if (initialUiState.bodyOverflowsWindow) {
    throw new Error("App shell overflows the browser viewport instead of using pane scroll containers");
  }

  const deliveryToggle = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const button = document.querySelector(".delivery-summary button");
      button.click();
      const startedAt = Date.now();
      const waitOpen = () => {
        if (document.querySelector(".delivery-popover")) {
          document.querySelector(".channel-header").dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
          waitClose();
        } else if (Date.now() - startedAt > 5000) {
          resolve({ opened: false, closed: true });
        } else {
          setTimeout(waitOpen, 50);
        }
      };
      const waitClose = () => {
        if (!document.querySelector(".delivery-popover")) {
          resolve({ opened: true, closed: true });
        } else if (Date.now() - startedAt > 5000) {
          resolve({ opened: true, closed: false });
        } else {
          setTimeout(waitClose, 50);
        }
      };
      waitOpen();
    })`
  );

  if (!deliveryToggle.opened || !deliveryToggle.closed) {
    throw new Error(`Delivery popover did not open and close correctly: ${JSON.stringify(deliveryToggle)}`);
  }

  await evaluate(
    socket,
    nextId,
    `(() => {
      document.querySelector('[aria-label="Create project"]').click();
      return true;
    })()`
  );
  await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        const input = document.querySelector(".project-modal input");
        if (input) {
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(input, "CDP Project");
          input.dispatchEvent(new Event("input", { bubbles: true }));
          resolve(true);
        } else if (Date.now() - startedAt > 5000) {
          resolve(false);
        } else {
          setTimeout(tick, 50);
        }
      };
      tick();
    })`
  );
  await evaluate(socket, nextId, `document.querySelector(".project-modal footer button[type='submit']").click()`);

  const createdProject = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        const projects = [...document.querySelectorAll(".project-icon")].map((button) => ({
          label: button.textContent.trim(),
          active: button.classList.contains("active")
        }));
        const text = document.body.innerText;
        if (projects.some((project) => project.label === "CP" && project.active) && text.includes("# main")) {
          resolve({ projects, text });
        } else if (Date.now() - startedAt > 30000) {
          resolve({ projects, text, timedOut: true });
        } else {
          setTimeout(tick, 100);
        }
      };
      tick();
    })`
  );

  if (createdProject.timedOut) {
    throw new Error(`Timed out waiting for created project: ${JSON.stringify(createdProject.projects)}`);
  }

  await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      const snapshot = await fetch(new URL("/snapshot", baseUrl)).then((response) => response.json());
      const project = snapshot.projects.find((candidate) => candidate.name === "CDP Project");
      const directory = await fetch(new URL("/agents", baseUrl)).then((response) => response.json());
      const codex = directory.find((agent) => agent.displayName === "Codex");
      if (!codex) {
        throw new Error("Codex not found in Agent Directory");
      }
      if (!project) {
        throw new Error("CDP Project not found in API snapshot");
      }
      const response = await fetch(new URL(\`/groups/\${project.id}/participants\`, baseUrl), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agentId: codex.id, alias: "Codex" })
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      return true;
    })()`
  );
  await waitForExpression(
    socket,
    nextId,
    `[...document.querySelectorAll(".sidebar .agent-row")].some((button) => button.textContent.includes("Codex"))`,
    "Codex participant was not added to created project"
  );

  await evaluate(
    socket,
    nextId,
    `(() => {
      const codexButton = [...document.querySelectorAll(".sidebar .agent-row")].find((button) =>
        button.textContent.includes("Codex")
      );
      codexButton.click();
      return true;
    })()`
  );

  const terminalState = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        const text = document.body.innerText;
        const workspaceVisible = Boolean(document.querySelector(".workspace-pane:not(.hidden)"));
        const membersHidden = !document.querySelector(".channel-region:not(.hidden) .members-panel");
        const state = {
          workspaceVisible,
          membersHidden,
          hasCodexWorkspace: text.includes("Codex workspace"),
          hasOnboarding: text.includes("You are working inside AgentChat."),
          hasBridgeAdapter: text.includes("AgentChat real Codex adapter running via codex"),
          hasLaunchAdapter: text.includes("AgentChat launch adapter:"),
          hasProviderTrustPrompt: text.includes("Do you trust the contents of this directory?"),
          hasMissingProviderCli: text.includes("spawnSync codex ENOENT") || text.includes("codex CLI was not found"),
          textSample: text.slice(0, 1200)
        };
        if (
          workspaceVisible &&
          membersHidden &&
          text.includes("Codex workspace") &&
          (text.includes("You are working inside AgentChat.") ||
          text.includes("AgentChat launch adapter:") ||
          text.includes("Do you trust the contents of this directory?")) &&
          !state.hasBridgeAdapter &&
          !state.hasMissingProviderCli
        ) {
          resolve({ ok: true, state });
        } else if (Date.now() - startedAt > 30000) {
          resolve({ ok: false, state });
        } else {
          setTimeout(tick, 100);
        }
      };
      tick();
    })`
  );

  if (!terminalState.ok) {
    throw new Error(`Codex workspace terminal did not open for the created project\n${JSON.stringify(terminalState.state, null, 2)}`);
  }

  await wait(2000);
  socket.close();
  await stopApp();

  console.log(
    JSON.stringify(
      {
        ok: true,
        initialProjects,
        createdProjects: createdProject.projects,
        stderr: stderr.split("\n").filter(Boolean).slice(0, 5)
      },
      null,
      2
    )
  );
}

main()
  .catch(async (error) => {
    await stopApp();
    console.error(error.stack ?? error.message);
    console.error(stderr);
    process.exit(1);
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true });
  });
