import {listenForTest} from './sfx-test-listener.js';
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import http from "node:http";
import { request } from "undici";
import { SfxService } from "../src/sfx/SfxService.js";
import { SfxRunStore } from "../src/sfx/SfxRunStore.js";
import { handleSfxRequest } from "../src/ui/sfx-routes.js";
import { fixtureRun, writeReaperFixtures } from "./sfx-reaper-export.test.js";
import { editorHarness } from "./sfx-edit-preview-ui.test.js";

export async function testCandidateAuditionUsesCompactMediaIndex() {
  await fs.mkdir(path.resolve('.output'),{recursive:true});
  const root = await fs.mkdtemp(path.resolve(".output/audition-http-"));
  let service = new SfxService(path.join(root, "runs"));
  const server = http.createServer(async (req, res) => {
    await handleSfxRequest(req, res, new URL(req.url!, "http://localhost"), service);
  });
  await listenForTest(server);
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const run = fixtureRun(root);
    await writeReaperFixtures(run);
    run.events[0].layers = [{ id: "main", role: "foley", query: "roar", offset: 0, candidates: [], alternatives: [{ assetId: "ui-click", score: 1, reason: "audition" }] }];
    run.musicLibraryPath=path.join(root,'music');
    run.assets.push({...run.assets[0],id:'search-only',fileName:'orchestral_music_theme.wav',relativePath:'orchestral_music_theme.wav',musicOnly:true});
    await service.store.save(run);
    const searched=await service.search(run.id,'orchestral music','music');
    assert.ok(searched.some(result=>result.assetId==='search-only'),'the fixture is a real search result outside the saved timeline');
    // A restart and each browser Range request must not parse a full library.
    service = new SfxService(path.join(root, "runs"));
    service.readRun = service.store.readRun = async () => { throw new Error("audition loaded the complete library snapshot"); };
    const url = base + `/api/sfx/runs/${run.id}/media/asset?id=ui-click`;
    for (const range of ["bytes=0-11", "bytes=12-23"]) {
      const response = await request(url, { headers: { range } });
      const bytes=Buffer.from(await response.body.arrayBuffer());
      assert.equal(response.statusCode, 206, bytes.toString());
      assert.equal(response.headers["content-type"], "audio/wav");
      assert.equal(bytes.byteLength, 12);
    }
    const head=await request(url,{method:'HEAD'});await head.body.dump();assert.equal(head.statusCode,200);
    const searchedAudio=await request(base+`/api/sfx/runs/${run.id}/media/asset?id=search-only`,{headers:{range:'bytes=0-11'}});
    assert.equal(searchedAudio.statusCode,206,await searchedAudio.body.text());
    const blocked = await request(url, { headers: { Origin: "https://example.org" } });
    await blocked.body.dump();assert.equal(blocked.statusCode, 403, "the faster lookup cannot bypass local file access boundaries");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

export async function testCandidateMediaLegacyMigrationAndInvalidation() {
  await fs.mkdir(path.resolve('.output'),{recursive:true});
  const root = await fs.mkdtemp(path.resolve(".output/audition-legacy-"));
  try {
    const store = new SfxRunStore(root);
    const run = fixtureRun(root);
    for (let i = 0; i < 2000; i++) run.assets.push({ ...run.assets[0], id: `unreferenced-${i}`, path: path.join(root, `unused-${i}.wav`) });
    const file = path.join(store.directory(run.id), "run.json");
    await fs.mkdir(path.dirname(file), { recursive: true });
    const original = JSON.stringify(run);
    await fs.writeFile(file, original);
    let reads = 0;
    const read = store.readRun.bind(store);
    store.readRun = async id => { reads++; return read(id); };
    const resolveAsset = (id: string) => (store as any).readAssetPath(run.id, id) as Promise<string | undefined>;
    assert.deepEqual(await Promise.all([resolveAsset("boss-roar"), resolveAsset("player-charge")]), [path.join(root, "boss_roar.wav"), path.join(root, "player_charge.wav")]);
    assert.equal(reads, 1, "concurrent first auditions share the legacy migration");
    assert.equal(await fs.readFile(file, "utf8"), original, "migration must leave the timeline intact");
    assert.ok((await fs.stat(path.join(store.directory(run.id), "asset-media.json"))).size < 6000, "the playback index must not copy the entire indexed library");
    assert.equal(await resolveAsset("unreferenced-10"), path.join(root, "unused-10.wav"), "search candidates outside the saved timeline remain playable");
    const readsAfterLookup = reads;
    assert.equal(await resolveAsset("unreferenced-10"), path.join(root, "unused-10.wav"));
    assert.equal(reads, readsAfterLookup, "later Range requests reuse an additional candidate's path");
    run.assets[0].path = path.join(root, "renamed-roar.wav");
    await fs.writeFile(file, JSON.stringify(run));
    assert.equal(await resolveAsset("boss-roar"), path.join(root, "renamed-roar.wav"), "external saves invalidate stale paths");
    assert.equal(await resolveAsset(path.join(root, "secret.txt")), undefined, "an asset ID cannot be used as an arbitrary local file path");
    await fs.writeFile(path.join(store.directory(run.id), "asset-media.json"), "broken cache");
    assert.equal(await resolveAsset("boss-roar"), path.join(root, "renamed-roar.wav"));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

function auditionButtons(ui: Awaited<ReturnType<typeof editorHarness>>) {
  const all: any[] = [];
  const visit = (node: any) => { if (typeof node.onclick === "function" && node.textContent.includes("试听")) all.push(node); for (const child of node.children || []) visit(child); };
  visit(ui.$("candidates"));
  return all;
}

export async function testCandidateAuditionShowsLoadingAndErrors() {
  const ui = await editorHarness();
  ui.exec('run.events[0].layers=[{id:"main",role:"foley",query:"roar",offset:0,candidates:[{assetId:"boss-roar",score:1,reason:"first"},{assetId:"player-charge",score:0,reason:"second"}]}];renderCandidates();');
  const [first, second] = auditionButtons(ui);
  const player = ui.$("audition");
  let rejectFirst!: (error: Error) => void;
  player.play = () => new Promise<void>((_resolve, reject) => { rejectFirst = reject; });
  first.onclick();
  assert.match(first.textContent, /加载/, "a slow shared-disk request must give immediate visible feedback");
  assert.equal(player.hidden, false);
  assert.equal(ui.$("video").paused, true);
  assert.match(player.src, /id=boss-roar/);
  player.play = async () => {};
  second.onclick();
  player.onplaying();
  assert.match(second.textContent, /播放/);
  rejectFirst(Object.assign(new Error("old request aborted"), { name: "AbortError" }));
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.match(second.textContent, /播放/, "a late failure from an old candidate cannot overwrite the active playback");
  player.error = { code: 2, message: "network failure" };
  player.onerror();
  const text = JSON.stringify(ui.$("candidates").children);
  assert.match(text, /读取失败|无法读取|加载失败/, "a failed source must show a useful error by its candidate");
  assert.doesNotMatch(text, /old request aborted/);
  ui.exec('selectEvent("player-event")');
  assert.equal(player.hidden, true);
  assert.equal(player.onplaying, null, "switching events disconnects stale playback callbacks");
  assert.equal(ui.isDirty(), false, "auditioning cannot alter selected assets or the preview");
}
