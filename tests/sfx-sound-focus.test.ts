import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventSchema, type AudioAsset, type SoundEvent } from '../src/sfx/models.js';
import { LayerPlanner } from '../src/sfx/LayerPlanner.js';
import { analyzeTemporal } from '../src/sfx/TemporalAnalysis.js';
import { createPlacements } from '../src/sfx/PlacementEngine.js';
import { planAutoMix, isForeground, isPrimaryAction, duckGainAt } from '../src/sfx/AutoMix.js';
import { planAllEventCandidates } from '../src/sfx/CandidatePlanner.js';
import { selectReviewEvents } from '../src/sfx/SelectionPolicy.js';

const cue = (extra: Record<string, unknown> = {}) => EventSchema.parse({
  id: 'hit', start: 1, end: 1.2, type: 'ground_slam', actor: 'boss', phase: 'contact',
  category: 'impact', description: '巨兽拳头捶地', query: 'ground slam impact',
  source: 'vision', confidence: .9, importance: 'key', candidates: [], requiresHumanReview: true, ...extra
});
const asset = (id: string, fileName: string): AudioAsset => ({
  id, fileName, path: fileName, relativePath: fileName, size: 1, mtimeMs: 1,
  usable: true, tags: [], duration: 1, onset: 0, rmsDb: -18, peakDb: -3
});

export function testImpactDoesNotAutomaticallyAddMaterialClutter() {
  for (const event of [
    cue({ actor: 'player', query: 'stone ground impact' }),
    cue({ actor: 'player', type: 'sword_hit', query: 'sword metal impact' }),
    cue({ description: '巨兽砸地，边缘有少量碎石飞溅', query: 'ground slam debris impact' })
  ]) {
    const layers = new LayerPlanner().planLayers(event);
    assert.equal(layers.length, 1, 'a real contact needs a clear main sound; a ground/material word must not synthesize an extra tail');
    assert.equal(layers[0].role, 'impact');
  }
  const preplanned = cue({ layers: [
    { id: 'main', role: 'impact', query: 'ground slam', offset: 0, candidates: [] },
    { id: 'debris', role: 'tail', query: 'pebble debris', offset: .12, candidates: [] }
  ] });
  planAllEventCandidates([preplanned], { version: 1, root: '.', generatedAt: 'now', assets: [], warnings: [] });
  assert.deepEqual(preplanned.layers?.map(layer => layer.id), ['main'], 'automatic layer normalization must also remove unrequested incidental rubble');
}

export function testKeySelectionPrecedesIncidentalDebris() {
  const candidate = [{ assetId: 'a', score: 10, reason: 'fixture' }];
  const debris = cue({ id: 'debris', type: 'pebble_scatter', description: '边缘少量碎石', query: 'pebble debris', candidates: candidate });
  const charge = cue({ id: 'charge', start: 2, end: 3, type: 'charge', category: 'other', phase: 'sustain', candidates: candidate });
  const hit = cue({ id: 'hit', start: 3, end: 3.2, candidates: candidate });
  const input = [debris, charge, hit];
  assert.deepEqual(selectReviewEvents(input, 'full').map(event => event.id), ['charge', 'hit', 'debris'],
    'limited candidate audition work must reach the main actions before incidental detail, including full scope');
  assert.deepEqual(input.map(event => event.id), ['debris', 'charge', 'hit'], 'prioritization must not rewrite the visual timeline order');
}

export async function testTemporalFocusConsolidatesDebrisWithoutLosingKeyActions() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sfx-sound-focus-'));
  try {
    const main: SoundEvent[] = [
      cue({ id: 'warning', start: .1, end: .3, type: 'ui_warning', actor: 'ui', category: 'other', phase: 'preparation', description: '攻击预警', query: 'ui warning' }),
      cue({ id: 'charge', start: .3, end: .9, type: 'charge', category: 'other', phase: 'sustain', description: '举手持续蓄力', query: 'charge sustain' }),
      cue({ id: 'attack-1', start: 1, end: 1.2, type: 'sword_swing', actor: 'player', category: 'whoosh', phase: 'motion', description: '第一次挥刀', query: 'sword swing' }),
      cue({ id: 'attack-2', start: 1.3, end: 1.5, type: 'sword_swing', actor: 'player', category: 'whoosh', phase: 'motion', description: '第二次挥刀', query: 'sword swing' }),
      cue({ id: 'roar', start: 1.6, end: 2, type: 'boss_roar', category: 'other', phase: 'motion', description: '巨兽张嘴吼叫', query: 'ape roar' })
    ];
    const debris = [2.05, 2.3, 2.55].map((start, i) => cue({
      id: `debris-${i}`, start, end: start + .15, type: 'pebble_scatter', actor: 'environment',
      category: 'foley', phase: 'aftermath', importance: 'detail', description: '边缘细小碎石散落', query: 'small pebble debris'
    }));
    const requested = cue({ id: 'requested', start: 2.1, end: 2.25, type: 'rock_chips', actor: 'environment',
      category: 'foley', phase: 'aftermath', importance: 'detail', description: '用户指定的一次碎石声', query: 'rock chips', descriptionRequirementIds: ['requested-chips'] });
    const prominent = cue({ id: 'prominent', start: 2.4, end: 2.8, type: 'rock_fragment', actor: 'environment',
      category: 'foley', phase: 'aftermath', description: '镜头特写：碎石滚动是画面主体', query: 'rock fragment', evidence: '近景特写，石块在画面中央滚动' });
    const media: any = { sampleFrames: async (_v: string, start: number, end: number, fps: number) =>
      Array.from({ length: Math.ceil((end - start) * fps) }, (_, i) => ({ start: start + i / fps, end: Math.min(end, start + (i + 1) / fps), thumbnail: 'fixture.jpg' })) };
    const director = { model: 'legacy-fixture', analyzeFrames: async (_frames: unknown[], prompt: string) => {
      if (prompt.includes('先理解完整视频')) return { context: '连续攻击与吼叫，边缘有碎石', events: [] };
      if (prompt.includes('短窗动作复查')) return { replaceEventIds: [], events: [] };
      if (prompt.includes('动作覆盖查漏')) return { events: [] };
      return { events: [...main, ...debris, requested, prominent] };
    } };
    const result = await analyzeTemporal('fixture', 3, root, media, director, { musicEnabled: false, audioOutputMode: 'sfx' });
    for (const type of ['ui_warning', 'charge', 'boss_roar']) assert.ok(result.events.some(event => event.type === type), `focus must retain ${type}`);
    assert.equal(result.events.filter(event => event.type === 'sword_swing').length, 2, 'distinct main actions must not be merged');
    assert.equal(result.events.filter(event => event.type === 'pebble_scatter').length, 1, 'one incidental debris episode must not become multiple sound cues');
    assert.ok(result.events.some(event => event.descriptionRequirementIds?.includes('requested-chips')), 'explicit requested detail must survive');
    assert.ok(result.events.some(event => event.type === 'rock_fragment'), 'visually prominent debris must survive');
    assert.ok(result.warnings.some(warning => /碎石|细碎/.test(warning)), 'report consolidation rather than hiding its effect');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}

export function testIncidentalDebrisCannotCompeteWithPrimaryAction() {
  const hitAsset = asset('hit-a', 'heavy_ground_slam.wav'), debrisAsset = asset('debris-a', 'pebble_scatter.wav');
  const hit = cue({ candidates: [{ assetId: hitAsset.id, score: 10, reason: 'fixture' }] });
  const debris = cue({ id: 'debris', type: 'pebble_scatter', start: 1.05, end: 1.25, actor: 'environment',
    importance: 'key', description: '边缘少量碎石散落', query: 'pebble debris',
    candidates: [{ assetId: debrisAsset.id, score: 10, reason: 'fixture' }] });
  const assets = [hitAsset, debrisAsset], placements = createPlacements([hit, debris], assets, 3);
  const debrisPlacement = placements.find(placement => placement.eventId === debris.id)!;
  assert.equal(isForeground(debris, debrisPlacement, debrisAsset), false, 'a spurious key/impact label must not promote incidental pebbles to foreground');
  assert.equal(isPrimaryAction(debris, debrisPlacement, debrisAsset), false, 'incidental pebbles cannot be treated as the attack that other sounds duck to');
  const mixed = planAutoMix({ duration: 3, events: [hit, debris], assets, placements });
  const main = mixed.placements.find(placement => placement.eventId === hit.id)!;
  const detail = mixed.placements.find(placement => placement.eventId === debris.id)!;
  assert.ok(debrisAsset.rmsDb! + detail.gainDb <= hitAsset.rmsDb! + main.gainDb - 14, 'actual source levels must keep debris clearly below the main action');
  assert.ok(duckGainAt(detail, 1.1, mixed.ducks) < 1, 'incidental impact categories must also duck under one main action');
  assert.deepEqual(planAutoMix({ duration: 3, events: [hit, debris], assets, placements: mixed.placements }).placements, mixed.placements, 'repeat mixing must be stable');
  const saved = planAutoMix({ duration: 3, events: [hit, debris], assets, placements }, { preserveLevels: true, preserveSourceEdits: true });
  assert.deepEqual(saved.placements, placements, 'previewing saved edits must not retroactively change the mix');
}
