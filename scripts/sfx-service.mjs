import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function readServiceHealth(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    const result = response.ok ? await response.json() : null;
    if (result?.ok && result.app === "Spielkiste") return result;
    const legacy = await fetch(`http://127.0.0.1:${port}/api/sfx/health`, { signal: AbortSignal.timeout(2000) });
    const health = legacy.ok ? await legacy.json() : null;
    return health?.ok && health.standard?.workflow === "reference-v6" ? health : null;
  } catch { return null; }
}

async function portIsListening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(1000, () => done(true));
    socket.once("connect", () => done(true));
    socket.once("error", error => done(error.code !== "ECONNREFUSED"));
  });
}

function delay(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function superviseSfxService({ root = scriptRoot, port = 4320, serverArgs, signal, pollMs = 5000, restartMs = 2000, watchCode = true } = {}) {
  root = path.resolve(root);
  const name = createHash("sha256").update(`${root.toLowerCase()}:${port}`).digest("hex").slice(0, 20);
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\spielkiste-web-${name}` : path.join(os.tmpdir(), `spielkiste-web-${name}.sock`);
  const lock = net.createServer(socket => socket.end());
  const acquired = await new Promise((resolve, reject) => {
    lock.once("error", error => error.code === "EADDRINUSE" ? resolve(false) : reject(error));
    lock.listen(pipe, () => resolve(true));
  });
  if (!acquired) return { duplicate: true };

  const directory = path.join(root, ".output", "web-service", String(port));
  let child, watcher, lastState = "", lastStart = 0, restartCount = 0;
  await fsp.mkdir(directory, { recursive: true });
  const state = async (status, extra = {}) => {
    const payload = { status, supervisorPid: process.pid, serverPid: child?.pid, port, restartCount, ...extra };
    const key = JSON.stringify(payload);
    if (key !== lastState) {
      await fsp.writeFile(path.join(directory, "state.json"), JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2));
      lastState = key;
    }
  };
  try {
    if (watchCode && process.env.SPIELKISTE_DISABLE_TOOL_WATCHER !== "1") {
      watcher = spawn(process.execPath, [path.join(root, "scripts", "tool-git.mjs"), "watch", String(process.pid)], { cwd: root, windowsHide: true, stdio: "ignore" });
      watcher.on("error", () => {});
    }
    while (!signal?.aborted) {
      const healthy = await readServiceHealth(port);
      if (healthy) {
        await state("running", { serverPid: healthy.pid || child?.pid });
      } else if (child) {
        // Do not restart a busy process solely because a health request is slow.
        await state("starting-or-busy");
      } else if (await portIsListening(port)) {
        await state("port-conflict", { error: "固定端口被占用，未关闭该进程。" });
      } else if (Date.now() - lastStart >= restartMs) {
        const output = fs.openSync(path.join(directory, "server.log"), "a");
        const errors = fs.openSync(path.join(directory, "server.err.log"), "a");
        try {
          lastStart = Date.now();
          const next = spawn(process.execPath, serverArgs || [path.join(root, "scripts", "start-sfx.mjs")], {
            cwd: root, windowsHide: true, stdio: ["ignore", output, errors],
            env: { ...process.env, PORT: String(port), SFX_OPEN_BROWSER: "0", SFX_FORCE_REFRESH: "0", SPIELKISTE_DISABLE_TOOL_WATCHER: "1", SPIELKISTE_SUPERVISED: "1" }
          });
          child = next;
          const exited = () => { if (child === next) { child = undefined; restartCount += 1; } };
          next.once("exit", exited);
          next.once("error", exited);
        } finally { fs.closeSync(output); fs.closeSync(errors); }
        await state("starting-or-busy");
      }
      await delay(pollMs, signal);
    }
  } finally {
    watcher?.kill();
    if (child) {
      const current = child;
      await new Promise(resolve => { current.once("exit", resolve); current.kill(); });
    }
    await state("stopped");
    await new Promise(resolve => lock.close(resolve));
  }
  return { duplicate: false };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  await superviseSfxService({ port: Number(process.env.PORT || 4320), signal: controller.signal });
}
