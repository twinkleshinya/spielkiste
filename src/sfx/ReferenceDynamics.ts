import {z} from 'zod';
import type {SfxRun} from './models.js';

export function referenceDynamics(run:SfxRun){
  const curve=z.array(z.number().finite()).min(1).max(1201).safeParse(run.workflow?.options?.referenceEnvelope);
  if(!curve.success||!run.workflow?.options?.referenceProjectRunId)return '';
  return '同画面参考项目的实际总混电平（从0秒起每格50毫秒RMS dBFS）如下，以相对强弱、留白和运动连贯为准，比较不同段落相对最强一击的差值，不要把初混与母带的整体电平差当成个别素材增益。保持预警听觉辨识和接触层级。'+JSON.stringify(curve.data)+'\n';
}
