import type { ProviderUsageSnapshot } from "../infra/provider-usage.types.ts";

export type UsageOperatorNotification = {
  level: "warning" | "urgent" | "critical";
  text: string;
  contextKey: string;
};

export type AvailableModelRef = {
  provider: string;
  id: string;
};

const ROUTINE_MODEL_PREFERENCES = ["gpt-5-codex-mini", "gpt-5.4-mini", "gpt-5-mini"] as const;

export function buildUsageOperatorNotification(params: {
  provider: ProviderUsageSnapshot;
  now?: number;
}): UsageOperatorNotification | null {
  const window = params.provider.windows
    .filter((candidate) => Number.isFinite(candidate.usedPercent))
    .toSorted((left, right) => right.usedPercent - left.usedPercent)[0];
  if (!window) {
    return null;
  }
  const remainingPercent = clampPercent(100 - window.usedPercent);
  if (remainingPercent > 10) {
    return null;
  }
  const level = remainingPercent <= 2 ? "critical" : remainingPercent <= 5 ? "urgent" : "warning";
  const recommendation =
    level === "critical"
      ? "Recommend pausing noncritical tasks or switching routine control tasks to a smaller model."
      : level === "urgent"
        ? "Recommend switching routine control tasks to a smaller model or pausing noncritical work."
        : "Recommend monitoring usage and switching routine control tasks to a smaller model.";
  return {
    level,
    contextKey: `usage:${params.provider.provider}:${window.label}:${Math.floor(remainingPercent)}`,
    text: `[OC-USAGE-${level.toUpperCase()}] ${params.provider.displayName} usage window ${window.label} has ${formatPercent(remainingPercent)} remaining. ${recommendation}`,
  };
}

export function selectRoutineControlModel(params: {
  availableModels: readonly AvailableModelRef[];
  preferredModelIds?: readonly string[];
  fallbackModel?: AvailableModelRef;
}): AvailableModelRef | null {
  const available = params.availableModels.filter(
    (model) => model.provider.trim().length > 0 && model.id.trim().length > 0,
  );
  const preferredIds = params.preferredModelIds ?? ROUTINE_MODEL_PREFERENCES;
  for (const preferred of preferredIds) {
    const exact = available.find((model) => model.id === preferred);
    if (exact) {
      return exact;
    }
  }
  const codexMini = available.find(
    (model) => model.provider.includes("codex") && /(^|[-_.])mini($|[-_.])/.test(model.id),
  );
  if (codexMini) {
    return codexMini;
  }
  if (
    params.fallbackModel &&
    available.some(
      (model) =>
        model.provider === params.fallbackModel?.provider && model.id === params.fallbackModel.id,
    )
  ) {
    return params.fallbackModel;
  }
  return null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, value));
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}
