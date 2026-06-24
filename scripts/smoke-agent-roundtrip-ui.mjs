#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(new URL("..", import.meta.url).pathname);
const appExecutable = join(root, "apps", "desktop", "release", "mac-arm64", "AgentChat.app", "Contents", "MacOS", "AgentChat");
const workDir = mkdtempSync(join(tmpdir(), "agentchat-roundtrip-"));
const projectDir = join(workDir, "project");
const port = Number(process.env.AGENTCHAT_ROUNDTRIP_CDP_PORT ?? 9456);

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

async function waitForPageUrl(url, timeoutMs = 20_000) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const pages = await getJson(`http://127.0.0.1:${port}/json/list`);
    const page = pages.find((entry) => entry.type === "page" && entry.url === url && entry.webSocketDebuggerUrl);

    if (page) {
      return page;
    }

    await wait(250);
  }

  throw new Error(`Timed out waiting for CDP page ${url}`);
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

function agentRepliesExpression(expected) {
  const authorByKey = {
    claude: "Claude Code",
    codex: "Codex",
    hermes: "Hermes",
    opencode: "OpenCode"
  };

  return `(() => {
    const rows = [...document.querySelectorAll(".message-row")].map((row) => ({
      author: row.querySelector(".message-meta strong")?.textContent?.trim(),
      body: row.querySelector(".message-content p")?.textContent?.trim()
    }));
    return ${JSON.stringify(Object.entries(expected))}.every(([agentId, body]) =>
      rows.some((row) => row.author === ${JSON.stringify(authorByKey)}[agentId] && row.body === body)
    );
  })()`;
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

async function getMessageRows(socket, nextId) {
  return evaluate(
    socket,
    nextId,
    `[...document.querySelectorAll(".message-row")].map((row) => ({
      author: row.querySelector(".message-meta strong")?.textContent?.trim(),
      source: row.querySelector(".message-meta span")?.textContent?.trim(),
      body: row.querySelector(".message-content p")?.textContent?.trim()
    }))`
  );
}

async function waitForAgentReplies(socket, nextId, expected, roundNumber, timeoutMs = 420_000) {
  const ok = await evaluate(
    socket,
    nextId,
    `new Promise((resolve) => {
      const startedAt = Date.now();
      const tick = () => {
        if (${agentRepliesExpression(expected)}) {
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
    const rows = await getMessageRows(socket, nextId);

    throw new Error(
      `Round ${roundNumber} agent replies did not appear as distinct agent-authored message rows.\nRows:\n${JSON.stringify(
        rows,
        null,
        2
      )}`
    );
  }
}

async function verifyHtmlPages(appSocket, nextId, htmlPaths) {
  const results = [];

  await cdpCall(appSocket, nextId.value, "Page.enable").catch(() => undefined);
  nextId.value += 1;

  for (const htmlPath of htmlPaths) {
    const fileUrl = pathToFileURL(htmlPath).href;
    await cdpCall(appSocket, nextId.value, "Page.navigate", { url: fileUrl });
    nextId.value += 1;
    await waitForExpression(
      appSocket,
      nextId,
      `document.readyState === "complete" &&
        Boolean(document.body) &&
        document.body.innerText.trim().length > 20 &&
        !document.body.innerText.includes("ERR_FILE_NOT_FOUND")`,
      `Generated HTML page did not load normally: ${htmlPath}`,
      20_000
    );
    const title = await evaluate(appSocket, nextId, `document.title || document.querySelector("h1")?.textContent?.trim() || ""`);
    results.push({ path: htmlPath, title });
  }

  return results;
}

function agentHtmlRepliesExpression() {
  const authors = ["Codex", "Claude Code", "Hermes", "OpenCode"];

  return `(() => {
    const rows = [...document.querySelectorAll(".message-row")].map((row) => ({
      author: row.querySelector(".message-meta strong")?.textContent?.trim(),
      body: row.querySelector(".message-content p")?.textContent?.trim()
    }));
    return ${JSON.stringify(authors)}.every((author) =>
      rows.some((row) => row.author === author && /\\.html\\b/.test(row.body || ""))
    );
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
      setter.call(input, "Roundtrip Project");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".project-modal footer button[type='submit']").click();
      return true;
    })()`
  );
  await waitForExpression(
    socket,
    nextId,
    `[...document.querySelectorAll(".project-icon")].some((button) => button.textContent.trim() === "RP" && button.classList.contains("active"))`,
    "Roundtrip project was not created and activated"
  );

  const agentAdapters = [
    ["Codex", "codex"],
    ["Claude Code", "claude"],
    ["Hermes", "hermes"],
    ["OpenCode", "opencode"]
  ];

  await evaluate(
    socket,
    nextId,
    `(async () => {
      const baseUrl = await window.agentchat.getApiBaseUrl();
      const snapshot = await fetch(new URL("/snapshot", baseUrl)).then((response) => response.json());
      const project = snapshot.projects.find((candidate) => candidate.name === "Roundtrip Project");
      const directory = await fetch(new URL("/agents", baseUrl)).then((response) => response.json());
      if (!project) {
        throw new Error("Roundtrip Project not found in API snapshot");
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
    `[...document.querySelectorAll(".sidebar .agent-row")].length >= 4`,
    "Verified agents were not added to the roundtrip project",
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
  await waitForExpression(socket, nextId, `Boolean(document.querySelector(".composer textarea"))`, "Main channel composer not visible");

  const rounds = [
    {
      codex: "codex-ui-round-1",
      claude: "claude-ui-round-1",
      hermes: "hermes-ui-round-1",
      opencode: "opencode-ui-round-1"
    },
    {
      codex: "codex-ui-round-2",
      claude: "claude-ui-round-2",
      hermes: "hermes-ui-round-2",
      opencode: "opencode-ui-round-2"
    },
    {
      codex: "codex-ui-round-3",
      claude: "claude-ui-round-3",
      hermes: "hermes-ui-round-3",
      opencode: "opencode-ui-round-3"
    }
  ];

  for (const [index, expected] of rounds.entries()) {
    const body = [
      `Round ${index + 1}.`,
      `Codex reply exactly: ${expected.codex};`,
      `Claude Code reply exactly: ${expected.claude};`,
      `Hermes reply exactly: ${expected.hermes};`,
      `OpenCode reply exactly: ${expected.opencode};`
    ].join(" ");

    await evaluate(
      socket,
      nextId,
      `(() => {
        const input = document.querySelector(".composer textarea");
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(input, ${JSON.stringify(body)});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector(".composer button").click();
        return true;
      })()`
    );
    await waitForAgentReplies(socket, nextId, expected, index + 1);
  }

  const htmlTask = [
    "Codex, Claude Code, Hermes, OpenCode:",
    "Each of you must create your own separate standalone HTML webpage for a 修仙模拟器小游戏 in the project path.",
    "Use a unique filename based on your agent name, such as codex-xiuxian.html.",
    "The page should be directly openable in a browser and include playable controls or visible game state.",
    "After creating the file, reply in this group with the absolute file path only."
  ].join(" ");

  await evaluate(
    socket,
    nextId,
    `(() => {
      const input = document.querySelector(".composer textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(input, ${JSON.stringify(htmlTask)});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".composer button").click();
      return true;
    })()`
  );
  await waitForExpression(
    socket,
    nextId,
    agentHtmlRepliesExpression(),
    "Real agents did not all reply with HTML file paths",
    600_000
  );
  const htmlRows = await getMessageRows(socket, nextId);
  const htmlByAgent = new Map();

  for (const author of ["Codex", "Claude Code", "Hermes", "OpenCode"]) {
    const paths = htmlRows
      .filter((row) => row.author === author)
      .flatMap((row) => row.body?.match(/\/[^\s]+\.html\b/g) ?? []);
    const existing = [...new Set(paths)].find((htmlPath) => existsSync(htmlPath));

    if (existing) {
      htmlByAgent.set(author, existing);
    }
  }

  if (htmlByAgent.size < 4) {
    throw new Error(
      `Expected one existing HTML path per real agent, got ${JSON.stringify(Object.fromEntries(htmlByAgent))}\nRows:\n${JSON.stringify(
        htmlRows,
        null,
        2
      )}`
    );
  }

  const uniqueHtmlPaths = [...htmlByAgent.values()];

  for (const htmlPath of uniqueHtmlPaths) {
    if (!existsSync(htmlPath)) {
      throw new Error(`HTML file does not exist: ${htmlPath}`);
    }

    const html = readFileSync(htmlPath, "utf8");

    if (!/<html[\s>]/i.test(html) || !/(修仙|cultivation|game|小游戏)/i.test(html)) {
      throw new Error(`HTML file does not look like the requested game page: ${htmlPath}`);
    }
  }

  for (const [agentName, provider] of agentAdapters) {
    await evaluate(
      socket,
      nextId,
      `(() => {
        const button = [...document.querySelectorAll(".sidebar .agent-row")].find((candidate) =>
          candidate.textContent.includes(${JSON.stringify(agentName)})
        );
        button.click();
        return true;
      })()`
    );
    await waitForExpression(
      socket,
      nextId,
      `document.body.innerText.includes(${JSON.stringify(`${agentName} workspace`)})`,
      `${agentName} workspace did not open after real ${provider} roundtrip`,
      20_000
    );
  }

  const openedHtmlPages = await verifyHtmlPages(socket, nextId, uniqueHtmlPaths);

  socket.close();
  await stopApp();

  console.log(
    JSON.stringify(
      {
        ok: true,
        rounds: rounds.length,
        htmlFiles: uniqueHtmlPaths.slice(0, 4),
        openedHtmlPages,
        agents: ["Codex", "Claude Code", "Hermes", "OpenCode"],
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
