import { describe, expect, it } from 'vitest';
import type { ModelInfo } from '@/utils/models';
import type { ModelEntry } from './types';
import {
  canDetectMissingModels,
  findMissingConfiguredModels,
  removeConfiguredModelsByKeys,
} from './modelDiscoveryDiff';

const upstreamModels: ModelInfo[] = [
  { name: 'gpt-4.1', alias: 'gpt41' },
  { name: 'gpt-4o-mini' },
];

describe('modelDiscoveryDiff', () => {
  it('allows missing-model detection only when upstream /models loaded successfully with non-empty data', () => {
    expect(
      canDetectMissingModels({
        modelsLoaded: true,
        fetching: false,
        error: '',
        discoveredModels: upstreamModels,
      })
    ).toBe(true);

    expect(
      canDetectMissingModels({
        modelsLoaded: false,
        fetching: false,
        error: '',
        discoveredModels: upstreamModels,
      })
    ).toBe(false);

    expect(
      canDetectMissingModels({
        modelsLoaded: true,
        fetching: true,
        error: '',
        discoveredModels: upstreamModels,
      })
    ).toBe(false);

    expect(
      canDetectMissingModels({
        modelsLoaded: true,
        fetching: false,
        error: '502 Bad Gateway',
        discoveredModels: upstreamModels,
      })
    ).toBe(false);

    expect(
      canDetectMissingModels({
        modelsLoaded: true,
        fetching: false,
        error: '',
        discoveredModels: [],
      })
    ).toBe(false);
  });

  it('identifies configured models missing from upstream while matching case-insensitively and ignoring blank rows', () => {
    const configured: ModelEntry[] = [
      { name: 'GPT-4.1', alias: 'main-gpt' },
      { name: 'gpt-3.5-turbo', alias: 'legacy-chat' },
      { name: 'o1-preview', alias: '' },
      { name: 'gpt-3.5-turbo', alias: 'duplicate-entry' },
      { name: '   ', alias: '' },
    ];

    const missing = findMissingConfiguredModels({
      modelEntries: configured,
      discoveredModels: upstreamModels,
      modelsLoaded: true,
      fetching: false,
      error: '',
    });

    expect(missing).toEqual([
      { key: 'gpt-3.5-turbo', name: 'gpt-3.5-turbo', alias: 'legacy-chat' },
      { key: 'o1-preview', name: 'o1-preview', alias: '' },
    ]);
  });

  it('returns no missing models when upstream fetch failed or returned empty', () => {
    const configured: ModelEntry[] = [{ name: 'gpt-3.5-turbo', alias: 'legacy' }];

    expect(
      findMissingConfiguredModels({
        modelEntries: configured,
        discoveredModels: [],
        modelsLoaded: true,
        fetching: false,
        error: '',
      })
    ).toEqual([]);

    expect(
      findMissingConfiguredModels({
        modelEntries: configured,
        discoveredModels: upstreamModels,
        modelsLoaded: true,
        fetching: false,
        error: 'Network timeout',
      })
    ).toEqual([]);
  });

  it('removes only selected missing models and preserves aliases, modalities, forceMapping, and thinking on remaining models', () => {
    const preservedEntry: ModelEntry = {
      name: 'gpt-4.1',
      alias: 'prod-4.1',
      forceMapping: true,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      thinking: { levels: ['low', 'high'] },
    };
    const keptMissingEntry: ModelEntry = {
      name: 'o1-preview',
      alias: 'keep-me',
      inputModalities: ['text'],
    };
    const removedEntry: ModelEntry = {
      name: 'gpt-3.5-turbo',
      alias: 'old-chat',
    };

    const { nextEntries, removedCount } = removeConfiguredModelsByKeys({
      modelEntries: [preservedEntry, removedEntry, keptMissingEntry],
      keysToRemove: new Set(['gpt-3.5-turbo']),
    });

    expect(removedCount).toBe(1);
    expect(nextEntries).toEqual([preservedEntry, keptMissingEntry]);
    expect(nextEntries[0]).toBe(preservedEntry);
    expect(nextEntries[1]).toBe(keptMissingEntry);
  });

  it('falls back to a single empty row when all configured models are removed', () => {
    const { nextEntries, removedCount } = removeConfiguredModelsByKeys({
      modelEntries: [
        { name: 'deprecated-a', alias: 'a' },
        { name: 'deprecated-b', alias: 'b' },
      ],
      keysToRemove: new Set(['deprecated-a', 'deprecated-b']),
    });

    expect(removedCount).toBe(2);
    expect(nextEntries).toEqual([{ name: '', alias: '' }]);
  });
});
