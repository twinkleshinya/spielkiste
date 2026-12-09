import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { ensureSfxService, type SfxLauncherDependencies } from "../src/ui/SfxLauncher.js";

function deps(overrides: Partial<SfxLauncherDependencies> = {}): SfxLauncherDependencies {
  return {
    readHealth: async () => null,
    startDetachedServer: async () => undefined,
    openBrowser: () => undefined,
    waitMs: async () => undefined,
    ...overrides
  };
}

export async function testSfxLauncherReusesCurrentService() {
  let started = false;
  let opened = false;
  const result = await ensureSfxService(deps({
    readHealth: async () => ({ ok: true, standard: { workflow: "reference-v6" }, apiVersion: "2026-12-01", capabilities: [] }),
    startDetachedServer: async () => { started = true; },
    openBrowser: () => { opened = true; }
  }), { isCurrentHealth: () => true, maxWaitMs: 10 });
  assert.deepEqual(result, { reused: true, started: false });
  assert.equal(started, false);
  assert.equal(opened, true);
}

export async function testSfxLauncherStartsAndWaitsForHealthyService() {
  let healthReads = 0;
  let started = false;
  let opened = false;
  const result = await ensureSfxService(deps({
    readHealth: async () => {
      healthReads += 1;
      return healthReads < 3 ? null : { ok: true };
    },
    startDetachedServer: async () => { started = true; },
    openBrowser: () => { opened = true; }
  }), { isCurrentHealth: value => Boolean((value as { ok?: boolean } | null)?.ok), maxWaitMs: 100, pollMs: 1 });
  assert.deepEqual(result, { reused: false, started: true });
  assert.equal(started, true);
  assert.equal(opened, true);
  assert.equal(healthReads, 3);
}

export async function testSfxLauncherReportsStartupFailure() {
  await assert.rejects(
    () => ensureSfxService(deps({ readHealth: async () => null }), { isCurrentHealth: () => false, maxWaitMs: 2, pollMs: 1 }),
    /本地服务在等待窗口内没有通过健康检查/
  );
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, milliseconds = 15_000): Promise<T> {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    const value = await read();
    if (accept(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("The background service did not reach its expected state");
}

async function freePort() {
  const server = http.createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export async function testSfxSupervisorRecoversExitedServerWithoutDuplicates() {
  const { superviseSfxService } = await import(new URL("../../scripts/sfx-service.mjs", import.meta.url).href);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "spielkiste-background-"));
  const controller = new AbortController();
  const port = await freePort();
  const read = async () => {
    try { return await fetch(`http://127.0.0.1:${port}/api/health`).then(response => response.json()) as { app: string; pid: number }; }
    catch { return null; }
  };
  let running: Promise<unknown> | undefined;
  try {
    const entry = path.join(root, "fixture.mjs");
    await fs.writeFile(entry, `import http from 'node:http'; http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({ok:true,app:'Spielkiste',pid:process.pid}));}).listen(Number(process.env.PORT),'127.0.0.1');`);
    const options = { root, port, serverArgs: [entry], signal: controller.signal, pollMs: 50, restartMs: 20, watchCode: false };
    running = superviseSfxService(options);
    const first = await eventually(read, value => value?.app === "Spielkiste");
    const duplicate = await superviseSfxService(options);
    assert.equal(duplicate.duplicate, true, "repeated opening must retain one supervisor");
    assert.equal((await read())?.pid, first!.pid, "opening again must not restart a working server");
    process.kill(first!.pid);
    const recovered = await eventually(read, value => Boolean(value && value.pid !== first!.pid));
    assert.notEqual(recovered!.pid, first!.pid, "an exited server must recover automatically");
  } finally {
    controller.abort();
    await running;
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function testSfxSupervisorDoesNotKillAnotherPortOwner() {
  const { superviseSfxService } = await import(new URL("../../scripts/sfx-service.mjs", import.meta.url).href);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "spielkiste-busy-port-"));
  const controller = new AbortController();
  const foreign = http.createServer((request, response) => { response.end("another application"); });
  await new Promise<void>(resolve => foreign.listen(0, "127.0.0.1", resolve));
  const port = (foreign.address() as { port: number }).port;
  const running = superviseSfxService({ root, port, signal: controller.signal, pollMs: 50, watchCode: false });
  try {
    const statePath = path.join(root, ".output", "web-service", String(port), "state.json");
    await eventually(async () => {
      try { return JSON.parse(await fs.readFile(statePath, "utf8")); } catch { return null; }
    }, state => state?.status === "port-conflict");
    assert.equal(await fetch(`http://127.0.0.1:${port}/`).then(response => response.text()), "another application");
  } finally {
    controller.abort();
    await running;
    await new Promise<void>(resolve => foreign.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}
