#!/usr/bin/env node

import { cpSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const desktopDir = join(root, "apps", "desktop");
const releaseDir = join(desktopDir, "release", "mac-arm64");
const appDir = join(releaseDir, "AgentChat.app");
const electronApp = join(root, "node_modules", "electron", "dist", "Electron.app");
const resourcesDir = join(appDir, "Contents", "Resources");
const packagedAppDir = join(resourcesDir, "app");
const macosDir = join(appDir, "Contents", "MacOS");
const plistPath = join(appDir, "Contents", "Info.plist");

if (!existsSync(electronApp)) {
  throw new Error(`Electron.app not found at ${electronApp}`);
}

rmSync(releaseDir, { recursive: true, force: true });
mkdirSync(releaseDir, { recursive: true });
execFileSync("ditto", [electronApp, appDir]);
renameSync(join(macosDir, "Electron"), join(macosDir, "AgentChat"));
for (const [key, value] of [
  ["CFBundleExecutable", "AgentChat"],
  ["CFBundleDisplayName", "AgentChat"],
  ["CFBundleName", "AgentChat"],
  ["CFBundleIdentifier", "dev.agentchat.local"],
  ["CFBundleShortVersionString", "0.0.0"],
  ["CFBundleVersion", "0.0.0"]
]) {
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, plistPath]);
}

mkdirSync(packagedAppDir, { recursive: true });
cpSync(join(desktopDir, "out"), join(packagedAppDir, "out"), { recursive: true });
cpSync(join(root, "node_modules"), join(packagedAppDir, "node_modules"), {
  recursive: true,
  dereference: true,
  filter: (source) =>
    !source.includes(`${join("node_modules", "electron", "dist")}`) &&
    !source.includes(`${join("node_modules", "@agentchat")}`)
});
cpSync(join(root, "apps", "agc", "dist"), join(resourcesDir, "agc"), { recursive: true });
cpSync(join(root, "apps", "mcp-server", "dist"), join(resourcesDir, "mcp-server"), { recursive: true });

writeFileSync(
  join(packagedAppDir, "package.json"),
  JSON.stringify(
    {
      name: "agentchat-packaged-app",
      version: "0.0.0",
      type: "module",
      main: "out/main/index.js"
    },
    null,
    2
  ),
  "utf8"
);

console.log(`Packaged AgentChat app at ${appDir}`);
