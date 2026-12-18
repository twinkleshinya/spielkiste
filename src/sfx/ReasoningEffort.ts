import { z } from "zod";

export const ReasoningEffortSchema = z.enum(["high", "xhigh", "max"]);
export type AiReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

// Only top-level gateway metadata counts. Model-generated text and token counts
// do not establish which effort the upstream used.
export function reportedEffort(reply: { reasoning?: { effort?: unknown }; reasoning_effort?: unknown } | null | undefined): string | null {
  const value = reply?.reasoning?.effort ?? reply?.reasoning_effort;
  return typeof value === "string" && /^(none|minimal|low|medium|high|xhigh|max|ultra)$/.test(value) ? value : null;
}

export function checkReportedEffort(requested: AiReasoningEffort, returned: string | null): void {
  if (returned && requested !== returned) throw new Error(`网关未确认所请求的推理强度，已请求 ${requested}，网关返回 ${returned}。请检查 AI 连接设置。`);
}
