import assert from "node:assert/strict";
import { mock } from "node:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeJson } from "../src/sfx/SfxRunStore.js";

export async function testProjectWriteSurvivesTemporaryWindowsFileLock() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-locked-project-"));
  const target = path.join(root, "project.json");
  const rename = fs.rename.bind(fs);
  await fs.writeFile(target, '{"name":"existing"}');
  let calls = 0;
  const stub = mock.method(fs, "rename", async (source: string, destination: string) => {
    calls += 1;
    if (calls <= 2) {
      assert.equal(await fs.readFile(target, "utf8"), '{"name":"existing"}', "the last good file must remain readable while Windows holds the file");
      throw Object.assign(new Error("file is temporarily locked"), { code: "EPERM" });
    }
    return rename(source, destination);
  });
  try {
    await writeJson(target, { name: "saved" });
    assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { name: "saved" });
    assert.deepEqual(await fs.readdir(root), ["project.json"]);
  } finally {
    stub.mock.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function testProjectWriteKeepsOldFileOnPermanentStorageError() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sfx-unwritable-project-"));
  const target = path.join(root, "project.json");
  await fs.writeFile(target, '{"name":"existing"}');
  const stub = mock.method(fs, "rename", async () => { throw Object.assign(new Error("storage error"), { code: "EIO" }); });
  try {
    await assert.rejects(writeJson(target, { name: "new" }), /storage error/);
    assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { name: "existing" });
    assert.deepEqual(await fs.readdir(root), ["project.json"], "failed saves must not accumulate temporary project files");
  } finally {
    stub.mock.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
}
