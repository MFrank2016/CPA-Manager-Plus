import type { ModelInfo } from '@/utils/models';
import type { ModelEntry } from './types';

export interface MissingConfiguredModel {
  key: string;
  name: string;
  alias: string;
}

export interface ModelDiscoveryDiffAvailabilityInput {
  modelsLoaded: boolean;
  fetching: boolean;
  error?: string;
  discoveredModels: readonly ModelInfo[];
}

export const defaultNormalizeModelName = (name: string): string => String(name ?? '').trim();

/**
 * Missing-model detection and removal is only permitted after a successful,
 * non-empty upstream `/models` response with no active error or in-flight fetch.
 */
export const canDetectMissingModels = ({
  modelsLoaded,
  fetching,
  error,
  discoveredModels,
}: ModelDiscoveryDiffAvailabilityInput): boolean =>
  modelsLoaded && !fetching && !error?.trim() && discoveredModels.length > 0;

export const findMissingConfiguredModels = ({
  modelEntries,
  discoveredModels,
  modelsLoaded,
  fetching,
  error,
  normalizeName = defaultNormalizeModelName,
}: ModelDiscoveryDiffAvailabilityInput & {
  modelEntries: readonly ModelEntry[];
  normalizeName?: (name: string) => string;
}): MissingConfiguredModel[] => {
  if (!canDetectMissingModels({ modelsLoaded, fetching, error, discoveredModels })) {
    return [];
  }

  const upstreamKeys = new Set<string>();
  discoveredModels.forEach((model) => {
    const normalized = normalizeName(model.name);
    if (normalized) {
      upstreamKeys.add(normalized.toLowerCase());
    }
  });

  if (upstreamKeys.size === 0) {
    return [];
  }

  const seenMissingKeys = new Set<string>();
  const missing: MissingConfiguredModel[] = [];

  modelEntries.forEach((entry) => {
    const normalized = normalizeName(entry.name);
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (upstreamKeys.has(key) || seenMissingKeys.has(key)) return;
    seenMissingKeys.add(key);
    missing.push({
      key,
      name: normalized,
      alias: entry.alias?.trim() ?? '',
    });
  });

  return missing;
};

export const removeConfiguredModelsByKeys = ({
  modelEntries,
  keysToRemove,
  normalizeName = defaultNormalizeModelName,
}: {
  modelEntries: readonly ModelEntry[];
  keysToRemove: ReadonlySet<string>;
  normalizeName?: (name: string) => string;
}): { nextEntries: ModelEntry[]; removedCount: number } => {
  if (keysToRemove.size === 0) {
    return {
      nextEntries: [...modelEntries],
      removedCount: 0,
    };
  }

  let removedCount = 0;
  const remaining: ModelEntry[] = [];

  modelEntries.forEach((entry) => {
    const normalized = normalizeName(entry.name);
    const key = normalized.toLowerCase();
    if (normalized && keysToRemove.has(key)) {
      removedCount += 1;
      return;
    }
    remaining.push(entry);
  });

  if (removedCount === 0) {
    return {
      nextEntries: [...modelEntries],
      removedCount: 0,
    };
  }

  return {
    nextEntries: remaining.length > 0 ? remaining : [{ name: '', alias: '' }],
    removedCount,
  };
};
