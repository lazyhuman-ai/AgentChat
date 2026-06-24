#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const appExecutable = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "MacOS", "AgentChat");
const smokeRoot = join(root, ".agentchat");
mkdirSync(smokeRoot, { recursive: true });
const workDir = mkdtempSync(join(smokeRoot, "smoke-collab-"));
const projectDir = join(workDir, "project");
const port = Number(process.env.AGENTCHAT_COLLAB_CDP_PORT ?? 9466);

mkdirSync(projectDir, { recursive: true });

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

async function waitForExpression(socket, nextId, expression, message, timeoutMs = 20_000) {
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
          setTimeout(tick, 250);
        }
      };
      tick();
    })`
  );

  if (!ok) {
    throw new Error(message);
  }
}

async function getMessageRows(socket, nextId) {
  return evaluate(
    socket,
    nextId,
    `[...document.querySelectorAll(".message-row")].map((row) => ({
      author: row.querySelector(".message-meta strong")?.textContent?.trim(),
      body: row.querySelector(".message-content p")?.textContent?.trim()
    }))`
  );
}

function providerWorkspaceStartedExpression(agentName, provider) {
  const bridgeBanner = `AgentChat real ${agentName} adapter running via ${provider}`;

  return `(() => {
    const text = document.body.innerText || "";
    const bridge = text.includes(${JSON.stringify(bridgeBanner)});
    const failed =
      text.includes("AgentChat provider preflight failed.") ||
      text.includes("Provider launch disabled by preflight") ||
      text.includes("AgentChat configured CLI exited with status") ||
      text.includes("CLI did not pass the launch preflight");
    const started =
      text.includes(${JSON.stringify(`${agentName} workspace`)}) &&
      (
        text.includes("AgentChat launch adapter:") ||
        text.includes("You are working inside AgentChat.") ||
        text.includes("Do you trust the contents of this directory?") ||
        text.includes("Quick safety check: Is this a project you created or one you trust?")
      );
    return started && !bridge && !failed;
  })()`;
}

async function main() {
  const page = await waitForPage();
  const socket = await openWebSocket(page.webSocketDebuggerUrl);
  const nextId = { value: 1 };

  await cdpCall(socket, nextId.value, "Runtime.enable");
  nextId.value += 1;

  await waitForExpression(
    socket,
    nextId,
    `document.body.innerText.includes("AgentChat") && Boolean(document.querySelector(".composer textarea"))`,
    "Initial AgentChat UI did not load"
  );

  await evaluate(
    socket,
    nextId,
    `(() => {
      document.querySelector('[aria-label="Create project"]').click();
      return true;
    })()`
  );
  await waitForExpression(socket, nextId, `Boolean(document.querySelector(".project-modal input"))`, "Project modal did not open");
  await evaluate(
    socket,
    nextId,
    `(() => {
      const input = document.querySelector(".project-modal input");
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "Collaboration Project");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".project-modal footer button[type='submit']").click();
      return true;
    })()`
  );

  const agentAdapters = [
    ["Codex", "codex"],
    ["Claude Code", "claude"],
    ["Hermes", "hermes"]
  ];

  await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      const snapshot = await fetch(new URL("/snapshot", baseUrl)).then((response) => response.json());
      const project = snapshot.projects.find((candidate) => candidate.name === "Collaboration Project");
      const directory = await fetch(new URL("/agents", baseUrl)).then((response) => response.json());
      if (!project) {
        throw new Error("Collaboration Project not found in API snapshot");
      }
      for (const [alias, provider] of ${JSON.stringify(agentAdapters)}) {
        const agent = directory.find((candidate) => candidate.provider === provider || candidate.kind === provider || candidate.displayName === alias);
        if (!agent) {
          throw new Error(\`Agent not found for \${alias}\`);
        }
        const response = await fetch(new URL(\`/groups/\${project.id}/participants\`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: agent.id, alias })
        });
        if (!response.ok) {
          throw new Error(await response.text());
        }
      }
      return true;
    })()`
  );

  await waitForExpression(
    socket,
    nextId,
    `[...document.querySelectorAll(".sidebar .agent-row")].filter((button) =>
      ["Codex", "Claude Code", "Hermes"].some((name) => button.textContent.includes(name))
    ).length >= 3`,
    "Collaboration agents were not added to the project sidebar",
    20_000
  );

  for (const [agentName, provider] of agentAdapters) {
    await evaluate(
      socket,
      nextId,
      `(() => {
        const button = [...document.querySelectorAll(".sidebar .agent-row")].find((candidate) =>
          candidate.textContent.includes(${JSON.stringify(agentName)})
        );
        if (!button) {
          throw new Error(${JSON.stringify(agentName)} + " agent row was not found");
        }
        button.click();
        return true;
      })()`
    );
    await waitForExpression(
      socket,
      nextId,
      providerWorkspaceStartedExpression(agentName, provider),
      `${agentName} real agent workspace did not start`,
      120_000
    );
  }

  await evaluate(
    socket,
    nextId,
    `(() => {
      const main = [...document.querySelectorAll(".sidebar-row")].find((button) => button.textContent.includes("main"));
      main.click();
      return true;
    })()`
  );

  const collaborationTask = [
    "Project organization:",
    "Codex is the manager and must coordinate the team in this group.",
    "Claude Code owns backend work.",
    "Hermes owns frontend work.",
    "Backend and frontend owners should wait for Codex's group instruction before creating files.",
    "Codex should first send one group message instructing Claude Code to create backend-api.md and Hermes to create frontend-ui.html in the project path.",
    "Claude Code should create backend-api.md with a tiny API contract and report the absolute path to Codex by name.",
    "Hermes should create frontend-ui.html with a directly openable small frontend and report the absolute path to Codex by name.",
    "After Codex sees both path reports, Codex should announce completion in normal project-group language and mention both backend and frontend."
  ].join(" ");

  await evaluate(
    socket,
    nextId,
    `(() => {
      const input = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(collaborationTask)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".composer button").click();
      return true;
    })()`
  );

  await waitForExpression(
    socket,
    nextId,
    `(() => {
      const rows = [...document.querySelectorAll(".message-row")].map((row) => ({
        author: row.querySelector(".message-meta strong")?.textContent?.trim(),
        body: row.querySelector(".message-content p")?.textContent?.trim()
      }));
      return rows.some((row) =>
        row.author === "Codex" &&
        /Claude Code/i.test(row.body || "") &&
        /Hermes/i.test(row.body || "") &&
        /backend-api\\.md/i.test(row.body || "") &&
        /frontend-ui\\.html/i.test(row.body || "")
      );
    })()`,
    "Codex did not coordinate backend/frontend work through a group message",
    420_000
  );

  await waitForExpression(
    socket,
    nextId,
    `(() => {
      const rows = [...document.querySelectorAll(".message-row")].map((row) => ({
        author: row.querySelector(".message-meta strong")?.textContent?.trim(),
        body: row.querySelector(".message-content p")?.textContent?.trim()
      }));
      return rows.some((row) => row.author === "Claude Code" && /backend-api\\.md\\b/.test(row.body || "")) &&
        rows.some((row) => row.author === "Hermes" && /frontend-ui\\.html\\b/.test(row.body || ""));
    })()`,
    "Claude Code and Hermes did not report backend/frontend file paths",
    900_000
  );

  await waitForExpression(
    socket,
    nextId,
    `(() => {
      const rows = [...document.querySelectorAll(".message-row")].map((row) => ({
        author: row.querySelector(".message-meta strong")?.textContent?.trim(),
        body: row.querySelector(".message-content p")?.textContent?.trim()
      }));
      const codexMessages = rows.filter((row) => row.author === "Codex").map((row) => row.body || "");
      return codexMessages.some((body) =>
        /backend/i.test(body) &&
        /frontend/i.test(body) &&
        /(complete|completed|completion|confirmed|done|ready|finished|完成|确认|就绪)/i.test(body)
      );
    })()`,
    "Codex did not send a natural-language final manager completion message",
    900_000
  );

  const rows = await getMessageRows(socket, nextId);
  const backendPath = rows
    .filter((row) => row.author === "Claude Code")
    .flatMap((row) => row.body?.match(/\/[^\s]+backend-api\.md\b/g) ?? [])
    .find((candidate) => existsSync(candidate));
  const frontendPath = rows
    .filter((row) => row.author === "Hermes")
    .flatMap((row) => row.body?.match(/\/[^\s]+frontend-ui\.html\b/g) ?? [])
    .find((candidate) => existsSync(candidate));

  if (!backendPath || !frontendPath) {
    throw new Error(`Expected existing backend/frontend paths.\nRows:\n${JSON.stringify(rows, null, 2)}`);
  }

  const backend = readFileSync(backendPath, "utf8");
  const frontend = readFileSync(frontendPath, "utf8");

  if (!/api|endpoint|backend/i.test(backend)) {
    throw new Error(`Backend file does not look like an API contract: ${backendPath}`);
  }

  if (!/<html[\s>]/i.test(frontend)) {
    throw new Error(`Frontend file does not look directly openable: ${frontendPath}`);
  }

  socket.close();
  await stopApp();

  console.log(
    JSON.stringify(
      {
        ok: true,
        backendPath,
        frontendPath,
        final: "natural-language-manager-completion",
        agents: ["Codex", "Claude Code", "Hermes"],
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
