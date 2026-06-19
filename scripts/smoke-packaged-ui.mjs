#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const appExecutable = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "MacOS", "AgentChat");
const workDir = mkdtempSync(join(tmpdir(), "agentchat-ui-smoke-"));
const port = Number(process.env.AGENTCHAT_SMOKE_CDP_PORT ?? 9446);
const child = spawn(appExecutable, [`--remote-debugging-port=${port}`], {
  env: {
    ...process.env,
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    AGENTCHAT_DB_PATH: join(workDir, "agentchat.sqlite"),
    AGENTCHAT_PROJECT_PATH: join(workDir, "project")
  },
  stdio: ["ignore", "pipe", "pipe"]
});
let stderr = "";

child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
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
        } else if (Date.now() - startedAt > 10000) {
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
        } else if (Date.now() - startedAt > 10000) {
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
    `(() => {
      const codexButton = [...document.querySelectorAll(".member-card button")][0];
      codexButton.click();
      return true;
    })()`
  );

  const terminalOpened = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        const text = document.body.innerText;
        if (text.includes("Codex workspace") && text.includes("terminal-group-")) {
          resolve(true);
        } else if (Date.now() - startedAt > 10000) {
          resolve(false);
        } else {
          setTimeout(tick, 100);
        }
      };
      tick();
    })`
  );

  if (!terminalOpened) {
    throw new Error("Codex workspace terminal did not open for the created project");
  }

  await wait(2000);
  socket.close();
  child.kill("SIGTERM");
  await wait(500);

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
    child.kill("SIGTERM");
    await wait(500);
    console.error(error.stack ?? error.message);
    console.error(stderr);
    process.exit(1);
  })
  .finally(() => {
    rmSync(workDir, { recursive: true, force: true });
  });
