import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { ensureSfxService } from "../dist/src/ui/SfxLauncher.js";
import { isCurrentSfxHealth } from "../dist/src/ui/SfxServerCompatibility.js";
import { readServiceHealth } from "./sfx-service.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const port = Number(process.env.PORT || 4320);
const url = `http://127.0.0.1:${port}/sfx?new=1`;

async function readHealth() {
  const running = await readServiceHealth(port);
  if (running?.app === "Spielkiste") return running;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/sfx/health`, { signal: AbortSignal.timeout(1200) });
    if (!response.ok) return null;
    return await response.json();
  } catch { return null; }
}

function openBrowser() {
  if (process.env.SFX_OPEN_BROWSER === "0" || process.platform !== "win32") return;
  const child = spawn("rundll32.exe", ["url.dll", "FileProtocolHandler", url], {
    detached: true,
    windowsHide: true,
    stdio: "ignore"
  });
  child.on("error", () => console.log(`请手动打开 ${url}`));
  child.unref();
}

async function startDetachedServer() {
  const logDir = path.join(root, ".output");
  await fsp.mkdir(logDir, { recursive: true });
  const stdout = fs.openSync(path.join(logDir, "sfx-server.log"), "a");
  const stderr = fs.openSync(path.join(logDir, "sfx-server.err.log"), "a");
  const child = spawn(process.execPath, [path.join(root, "scripts", "sfx-service.mjs")], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", stdout, stderr],
    env: {
      ...process.env,
      PORT: String(port),
      SFX_OPEN_BROWSER: "0",
      SFX_FORCE_REFRESH: "0"
    }
  });
  try {
    await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    child.unref();
  } finally { fs.closeSync(stdout); fs.closeSync(stderr); }
}

try {
  // Always ensure a supervisor exists, including when adopting an older service.
  await startDetachedServer();
  const result = await ensureSfxService({
    readHealth,
    startDetachedServer: async () => {},
    openBrowser,
    waitMs: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
  }, { isCurrentHealth: value => value?.app === "Spielkiste" && value.ok === true || isCurrentSfxHealth(value), maxWaitMs: 60_000, pollMs: 250 });
  console.log(result.reused ? `Spielkiste 已在运行：${url}` : `Spielkiste 已启动：${url}`);
} catch (error) {
  console.error(`Spielkiste 启动失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
