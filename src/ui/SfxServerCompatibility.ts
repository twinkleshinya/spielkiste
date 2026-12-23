export const SFX_API_VERSION = "2026-12-01";

export const SFX_REQUIRED_CAPABILITIES = [
  "astra-voice-score-and-project-reference-v1",
  "model-parallel-name-search-v1",
  "astra-resume-and-reference-dynamics-v1",
  "astra-sound-focus-v1",
  "astra-audio-workflow-v1",
  "astra-mix-review",
  "astra-independent-score",
  "astra-strike-trace",
  "astra-independent-score-v3",
  "astra-adaptive-analysis",
  "astra-request-progress",
  "generation-model-check",
  "project-name-from-video",
  "lightweight-preview-playback",
  "lightweight-candidate-audition",
  "browser-shared-module-imports",
  "multiple-library-paths",
  "generation-queue",
  "three-project-generation",
  "failed-generation-reconfigure",
  "task-pause-resume-terminate",
  "bounded-creative-context",
  "supplement-scoped-requirements-and-coverage",
  "attack-contact-target-reaction",
  "add-described-event",
  "described-event-inline-feedback",
  "generation-without-fixed-deadlines",
  "completion-after-final-save",
  "locate-event",
  "quick-edit",
  "edit-preview",
  "reaper-portable-export",
  "keyword-priority",
  "reaper-native-conversion",
  "ai-config",
  "ai-multimodal-check",
  "reaper-name-extension",
  "library-exclusions",
  "ai-reasoning-effort",
  "ai-max-effort-report",
  "style-research",
  "private-project-styles",
  "shared-private-style-import",
  "private-project-egress-guard",
  "private-project-local-audio",
  "project-data-boundary-audit",
  "reference-work-style",
  "style-conflict-clarification",
  "style-conflict-options",
  "folder-keyword-search",
  "library-path-history",
  "creative-brief",
  "strict-description-coverage",
  "project-git-export",
  "library-index-cache",
  "analysis-without-total-deadline",
  "candidate-failure-isolation",
  "audio-output-mode"
  ,"output-mode-preservation"
] as const;

type HealthPayload = {
  ok?: unknown;
  standard?: { workflow?: unknown };
  apiVersion?: unknown;
  capabilities?: unknown;
};

export function isSfxHealth(value: unknown): value is HealthPayload {
  const payload = value as HealthPayload | null | undefined;
  return payload?.ok === true && payload.standard?.workflow === "reference-v6";
}

export function isCurrentSfxHealth(value: unknown): boolean {
  if (!isSfxHealth(value)) return false;
  const payload = value as HealthPayload;
  if (payload.apiVersion !== SFX_API_VERSION || !Array.isArray(payload.capabilities)) return false;
  const capabilities = payload.capabilities as unknown[];
  return SFX_REQUIRED_CAPABILITIES.every(capability => capabilities.includes(capability));
}
