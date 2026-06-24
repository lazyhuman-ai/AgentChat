#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const appExecutable = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "MacOS", "AgentChat");
const smokeRoot = join(root, ".agentchat");
mkdirSync(smokeRoot, { recursive: true });
const workDir = mkdtempSync(join(smokeRoot, "smoke-four-provider-"));
const projectDir = join(workDir, "project");
const port = Number(process.env.AGENTCHAT_FOUR_PROVIDER_CDP_PORT ?? 9476);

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
  for (let index = 0; index < 100; index += 1) {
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

  throw new Error("Timed out waiting for AgentChat CDP page");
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
    const started = text.includes(${JSON.stringify(`${agentName} workspace`)});
    return started && !bridge && !failed;
  })()`;
}

const agents = [
  { alias: "Codex", provider: "codex", kind: "codex", introToken: "intro-codex", file: "agentchat-codex-counter.html" },
  { alias: "Claude Code", provider: "claude", kind: "claude_code", introToken: "intro-claude", file: "agentchat-claude-quote.html" },
  { alias: "Hermes", provider: "hermes", kind: "hermes", introToken: "intro-hermes", file: "agentchat-hermes-clock.html" },
  { alias: "OpenCode", provider: "opencode", kind: "opencode", introToken: "intro-opencode", file: "agentchat-opencode-notes.html" }
];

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
    "Initial AgentChat UI did not load",
    30_000
  );

  const projectName = `Four Provider Programs ${Date.now()}`;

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
      const inputs = [...document.querySelectorAll(".project-modal input")];
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(inputs[0], ${JSON.stringify(projectName)});
      inputs[0].dispatchEvent(new Event("input", { bubbles: true }));
      if (inputs[1]) {
        setter.call(inputs[1], ${JSON.stringify(projectDir)});
        inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
      }
      document.querySelector(".project-modal footer button[type='submit']").click();
      return true;
    })()`
  );

  await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      let snapshot = await fetch(new URL("/snapshot", baseUrl)).then((response) => response.json());
      const project = snapshot.projects.find((candidate) => candidate.name === ${JSON.stringify(projectName)});
      if (!project) {
        throw new Error("Project not found after creation");
      }

      for (const agent of ${JSON.stringify(agents)}) {
        const probeResponse = await fetch(new URL("/agents/probe", baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: agent.provider, mode: "tmux" })
        });
        const probe = await probeResponse.json();
        if (!probeResponse.ok || !probe.ok) {
          throw new Error("Probe failed for " + agent.alias + ": " + JSON.stringify(probe));
        }

        const createResponse = await fetch(new URL("/agents", baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            displayName: agent.alias,
            kind: agent.kind,
            adapter: {
              mode: "tmux",
              provider: agent.provider,
              command: probe.command,
              args: probe.args || [],
              supportsMcp: true,
              lastProbeJson: JSON.stringify(probe),
              providerVersion: probe.version || agent.alias
            }
          })
        });
        const directory = await createResponse.json();
        if (!createResponse.ok) {
          throw new Error("Agent import failed for " + agent.alias + ": " + JSON.stringify(directory));
        }
        const imported = directory.find((candidate) =>
          candidate.displayName === agent.alias &&
          candidate.provider === agent.provider &&
          candidate.verified === true
        );
        if (!imported) {
          throw new Error("Verified imported agent not found for " + agent.alias);
        }

        const addResponse = await fetch(new URL(\`/groups/\${project.id}/participants\`, baseUrl), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: imported.id, alias: agent.alias })
        });
        if (!addResponse.ok) {
          throw new Error("Participant add failed for " + agent.alias + ": " + await addResponse.text());
        }
      }
      return true;
    })()`
  );

  await waitForExpression(
    socket,
    nextId,
    `${JSON.stringify(agents.map((agent) => agent.alias))}.every((name) =>
      [...document.querySelectorAll(".sidebar .agent-row")].some((button) => button.textContent.includes(name))
    )`,
    "All four agents were not visible in the sidebar",
    30_000
  );

  for (const agent of agents) {
    await evaluate(
      socket,
      nextId,
      `(() => {
        const button = [...document.querySelectorAll(".sidebar .agent-row")].find((candidate) =>
          candidate.textContent.includes(${JSON.stringify(agent.alias)})
        );
        if (!button) {
          throw new Error(${JSON.stringify(agent.alias)} + " agent row was not found");
        }
        button.click();
        return true;
      })()`
    );
    await waitForExpression(
      socket,
      nextId,
      providerWorkspaceStartedExpression(agent.alias, agent.provider),
      `${agent.alias} real agent workspace did not start`,
      180_000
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

  const introPrompt = [
    "大家介绍一下自己。",
    "每个 agent 都必须在 main channel 回复一句中文自我介绍，必须包含自己的名字和自己的标记：",
    agents.map((agent) => `${agent.alias}=${agent.introToken}`).join("；"),
    "回复后调用 agc ready，等待下一轮消息。"
  ].join(" ");

  await evaluate(
    socket,
    nextId,
    `(() => {
      const input = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(introPrompt)});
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
      return ${JSON.stringify(agents)}.every((agent) =>
        rows.some((row) => row.author === agent.alias && (row.body || "").includes(agent.introToken))
      );
    })()`,
    "All four self-introductions did not arrive",
    900_000
  );

  const deliveryPrompt = [
    "第二轮任务：每个 agent 独立写一个可以直接在浏览器打开的 HTML 小程序，放在项目路径下，并在 main channel 交付绝对路径。",
    "收到分配给自己的文件任务后，先在 main channel 回复确认自己收到并将开始，然后再写文件并交付。",
    ...agents.map((agent) => `${agent.alias} 写 ${agent.file}，交付消息必须包含 delivered-${agent.provider} 和绝对路径。`),
    "每个文件必须是完整 HTML，包含不同的小功能，不要互相覆盖。完成后调用 agc ready。"
  ].join(" ");

  await evaluate(
    socket,
    nextId,
    `(() => {
      const input = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(deliveryPrompt)});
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
      return ${JSON.stringify(agents)}.every((agent) =>
        rows.some((row) =>
          row.author === agent.alias &&
          (row.body || "").includes("delivered-" + agent.provider) &&
          (row.body || "").includes(agent.file)
        )
      );
    })()`,
    "All four program delivery messages did not arrive",
    1_200_000
  );

  const rows = await getMessageRows(socket, nextId);
  const delivered = [];

  for (const agent of agents) {
    const path = rows
      .filter((row) => row.author === agent.alias)
      .flatMap((row) => row.body?.match(/\/[^\s]+\.html\b/g) ?? [])
      .find((candidate) => candidate.endsWith(agent.file) && existsSync(candidate));

    if (!path) {
      throw new Error(`Missing delivered file for ${agent.alias}.\nRows:\n${JSON.stringify(rows, null, 2)}`);
    }

    const content = readFileSync(path, "utf8");
    if (!/<html[\s>]/i.test(content) || content.length < 120) {
      throw new Error(`${agent.alias} delivered file is not a complete HTML program: ${path}`);
    }

    delivered.push({ agent: agent.alias, path });
  }

  const projectSnapshot = await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      return fetch(new URL("/snapshot", baseUrl)).then((response) => response.json());
    })()`
  );
  const activeGroup = projectSnapshot.projects.find((project) => project.name === projectName);

  if (!activeGroup) {
    throw new Error(`Smoke project disappeared from snapshot: ${projectName}`);
  }

  const groupSnapshot = await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      const url = new URL("/snapshot", baseUrl);
      url.searchParams.set("groupId", ${JSON.stringify(activeGroup.id)});
      return fetch(url).then((response) => response.json());
    })()`
  );
  const groupMessages = groupSnapshot.messages.filter((message) => message.groupId === activeGroup.id);

  if (groupMessages.length < agents.length * 2 + 2) {
    throw new Error(`Expected at least ${agents.length * 2 + 2} real smoke messages, got ${groupMessages.length}`);
  }

  const brokenReceipts = groupMessages.flatMap((message) =>
    message.receipts.filter((receipt) => receipt.state === "failed" || receipt.state === "skipped")
  );

  if (brokenReceipts.length > 0) {
    throw new Error(`Unexpected failed/skipped receipts: ${JSON.stringify(brokenReceipts, null, 2)}`);
  }

  socket.close();
  await stopApp();

  console.log(
    JSON.stringify(
      {
        ok: true,
        projectName,
        projectDir,
        introductions: agents.map((agent) => agent.introToken),
        delivered,
        messageCount: groupMessages.length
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
    if (process.env.AGENTCHAT_KEEP_FOUR_PROVIDER_SMOKE !== "1") {
      rmSync(workDir, { recursive: true, force: true });
    }
  });
