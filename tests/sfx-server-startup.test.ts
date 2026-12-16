import {listenForTest} from './sfx-test-listener.js';
import assert from "node:assert/strict";
import http from "node:http";
import { SFX_API_VERSION, SFX_REQUIRED_CAPABILITIES, isCurrentSfxHealth } from "../src/ui/SfxServerCompatibility.js";
import { normalizeUiPath } from "../src/ui/UiPath.js";
import { handleSfxRequest } from "../src/ui/sfx-routes.js";

export function testMalformedSfxPathNormalizesToWorkbench() {
  assert.equal(normalizeUiPath("/sfx%60"), "/sfx");
  assert.equal(normalizeUiPath("/sfx`"), "/sfx");
  assert.equal(normalizeUiPath("/sfx"), "/sfx");
  assert.equal(normalizeUiPath("/api/sfx/health"), "/api/sfx/health");
}

export function testSfxHealthCompatibilityMarker() {
  assert.ok(SFX_API_VERSION.length > 0);
  assert.ok(SFX_REQUIRED_CAPABILITIES.includes("add-described-event"));
  const current = { ok: true, standard: { workflow: "reference-v6" }, apiVersion: SFX_API_VERSION, capabilities: SFX_REQUIRED_CAPABILITIES };
  assert.equal(isCurrentSfxHealth(current), true);
  assert.equal(isCurrentSfxHealth({ ...current, apiVersion: "old" }), false);
  assert.equal(isCurrentSfxHealth({ ...current, capabilities: ["quick-edit"] }), false);
  assert.equal(isCurrentSfxHealth({ ...current, capabilities: SFX_REQUIRED_CAPABILITIES.filter(capability => capability !== "attack-contact-target-reaction") }), false, "old servers without attack hit coverage must be refreshed");
  assert.equal(isCurrentSfxHealth({ ...current, capabilities: SFX_REQUIRED_CAPABILITIES.filter(capability => capability !== ("private-project-local-audio" as string)) }), false, "old servers without the local private-audio boundary must not be reused");
  assert.equal(isCurrentSfxHealth({}), false);
}

export async function testSfxHealthRouteAdvertisesCompatibility() {
  const server = http.createServer((req, res) => {
    void handleSfxRequest(req, res, new URL(req.url!, "http://localhost"), {} as never);
  });
  await listenForTest(server);
  const address = server.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/sfx/health`);
    assert.equal(response.status, 200);
    assert.equal(isCurrentSfxHealth(await response.json()), true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
