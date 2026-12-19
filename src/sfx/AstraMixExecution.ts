import { isAstra } from './WorkflowPolicy.js';
import type { ModelMixPlan, SfxRun } from './models.js';
import { round } from './models.js';

/**
 * Executes the relative levels returned by Astra. The workstation performs only
 * technical RMS calibration and range checks; it does not infer roles or choose
 * a sound hierarchy.
 */
export function buildAstraExecutionPlan(run: SfxRun): ModelMixPlan {
  if (!isAstra(run.workflow?.requestedModel)) throw new Error('Astra 执行方案只能用于 Astra 项目');
  const events = new Map(run.events.map(event => [event.id, event]));
  const assets = new Map(run.assets.map(asset => [asset.id, asset]));
  const placements = run.placements
    .filter(placement => !placement.locked && !events.get(placement.eventId)?.locked)
    .map(placement => {
      const event = events.get(placement.eventId);
      const asset = assets.get(placement.assetId);
      if (!event || !asset) throw new Error(`贴片 ${placement.id} 缺少事件或素材`);
      const modelDb = event.direction?.db;
      const rms = asset.acoustics?.rms90Db ?? asset.rmsDb;
      // -15 dBFS is only a technical calibration reference. The relative level,
      // distance and importance remain the model's returned direction.db.
      const calibrated = Number.isFinite(modelDb) && Number.isFinite(rms)
        ? Math.max(-60, Math.min(12, -15 + Number(modelDb) - Number(rms)))
        : placement.gainDb;
      return {
        placementId: placement.id,
        enabled: placement.enabled,
        gainDb: round(calibrated),
        fadeIn: placement.fadeIn,
        fadeOut: placement.fadeOut,
        highPassHz: 0,
        reason: event.direction ? '直接执行 Astra 返回的相对强弱与距离判断；本机只做 RMS 数值校准' : 'Astra 未返回该层独立电平，保留贴片技术初值并标记人工复核'
      };
    });
  return { placements, ducks: [], targetLufs: -20, truePeakDb: -1.5, reason: 'Astra 事件方向的执行计划；无本地语义混音替代', model: run.workflow?.requestedModel || 'gpt-6.3-astra', status: 'complete' };
}
