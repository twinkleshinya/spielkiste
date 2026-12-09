import assert from "node:assert/strict";
import { promises as fs } from "node:fs";

export async function testWebStartupUsesSharedGitWatcher() {
  const launcher = await fs.readFile("scripts/start-web.mjs", "utf8");
  const sfx = await fs.readFile("scripts/start-sfx.mjs", "utf8");
  const detachedLauncher = await fs.readFile("scripts/launch-sfx.mjs", "utf8");
  const spielkiste = await fs.readFile("Spielkiste.bat", "utf8");
  const batch = await fs.readFile("start-ui.bat", "utf8");
  const packager = await fs.readFile("scripts/package-spielkiste.ps1", "utf8");
  assert.match(launcher, /startToolWatcher\(process\.cwd\(\)\)/);
  assert.match(launcher, /stopStaleServer\(\)/);
  assert.match(spielkiste, /scripts\\launch-sfx\.mjs/);
  assert.match(detachedLauncher, /detached: true/);
  assert.match(detachedLauncher, /sfx-server\.err\.log/);
  const supervisor = await fs.readFile("scripts/sfx-service.mjs", "utf8");
  assert.match(supervisor, /tool-git\.mjs/);
  assert.match(packager, /sfx-service\.mjs/);
  assert.match(packager, /configure-web-startup\.ps1/);
  assert.match(sfx, /SPIELKISTE_DISABLE_TOOL_WATCHER/);
  assert.match(batch, /Spielkiste\.bat/);
  assert.doesNotMatch(batch, /SFX_FORCE_REFRESH.{0,80}1/);
  assert.doesNotMatch(batch, /4317/);
  assert.match(packager, /start-web\.mjs/);
  assert.match(packager, /tool-git\.mjs/);
  assert.match(packager, /tool-git\.json/);
}
