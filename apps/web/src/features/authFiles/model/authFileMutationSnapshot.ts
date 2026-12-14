import type { AuthFileLookupTarget } from '@/services/api';
import type { AuthFileItem, AuthFilesResponse } from '@/types';
import { resolveCredentialIdentity } from '@/utils/authFileCredentialIdentity';
import {
  getAuthFileStatusSelectionKey,
  readAuthFileStatusAccountId,
  readAuthFileStatusAccountSnapshot,
  readAuthFileStatusCodexMember,
  readAuthFileStatusPhysicalName,
  readAuthFileStatusProvider,
  readAuthFileStatusRuntimeId,
  resolveAuthFileStatusMutationTarget,
  type AuthFileStatusMutationTarget,
} from '@/utils/authFileStatusMutation';

const INVALID_LOOKUP_RESPONSE_ERROR = 'Invalid auth-files lookup response';
const INVALID_LIST_RESPONSE_ERROR = 'Invalid auth-files list response';

const isPlainAuthFileRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const assertValidAuthFileLookupList = (value: unknown): AuthFileItem[] => {
  if (!Array.isArray(value) || !value.every((entry) => isPlainAuthFileRecord(entry))) {
    throw new Error(INVALID_LOOKUP_RESPONSE_ERROR);
  }
  return value as AuthFileItem[];
};

export const assertValidAuthFileInventoryResponse = (value: unknown): AuthFileItem[] => {
  if (!isPlainAuthFileRecord(value) || !Array.isArray(value.files)) {
    throw new Error(INVALID_LIST_RESPONSE_ERROR);
  }
  if (!value.files.every((entry) => isPlainAuthFileRecord(entry))) {
    throw new Error(INVALID_LIST_RESPONSE_ERROR);
  }
  return value.files as AuthFileItem[];
};

export const getAuthFileSourceMemberKey = (file: AuthFileItem): string =>
  JSON.stringify([
    getAuthFileStatusSelectionKey(file),
    readAuthFileStatusRuntimeId(file),
    readAuthFileStatusProvider(file),
    readAuthFileStatusAccountId(file),
    readAuthFileStatusProvider(file) === 'codex'
      ? readAuthFileStatusCodexMember(file)
      : readAuthFileStatusAccountSnapshot(file),
  ]);

const getPhysicalSourceMembers = (files: AuthFileItem[], physicalName: string): AuthFileItem[] =>
  files.filter((file) => readAuthFileStatusPhysicalName(file) === physicalName);

const mergeAuthFileLookupSnapshots = (...snapshots: AuthFileItem[][]): AuthFileItem[] => {
  const seen = new Set<string>();
  const merged: AuthFileItem[] = [];
  snapshots.forEach((files) => {
    files.forEach((file) => {
      const key = getAuthFileSourceMemberKey(file);
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(file);
    });
  });
  return merged;
};

export const hasAuthFileSourceSnapshotCollision = (
  files: AuthFileItem[],
  physicalName: string,
  target?: AuthFileStatusMutationTarget | null,
  allowIdentityOnlyMatch = false
): boolean => {
  const normalizedPhysicalName = physicalName.trim();
  if (!normalizedPhysicalName) return false;

  if (target) {
    const resolution = resolveAuthFileStatusMutationTarget(files, target);
    if (resolution.failure === 'ambiguous') return true;
    if (allowIdentityOnlyMatch && resolution.failure !== null) {
      const identityResolution = resolveAuthFileStatusMutationTarget(files, {
        ...target,
        runtimeId: null,
      });
      if (identityResolution.failure === 'ambiguous') return true;
    }
  }

  if (
    files.some(
      (file) =>
        readAuthFileStatusRuntimeId(file) === normalizedPhysicalName &&
        readAuthFileStatusPhysicalName(file) !== normalizedPhysicalName
    )
  ) {
    return true;
  }

  const physicalMembers = getPhysicalSourceMembers(files, normalizedPhysicalName);
  const sourceRows = physicalMembers.filter(
    (file) => readAuthFileStatusRuntimeId(file) === normalizedPhysicalName
  );
  if (sourceRows.length > 1) return true;

  const runtimeCounts = new Map<string, number>();
  files.forEach((file) => {
    const runtimeId = readAuthFileStatusRuntimeId(file);
    if (!runtimeId) return;
    runtimeCounts.set(runtimeId, (runtimeCounts.get(runtimeId) ?? 0) + 1);
  });
  return physicalMembers.some((member) => {
    const runtimeId = readAuthFileStatusRuntimeId(member);
    return Boolean(runtimeId && (runtimeCounts.get(runtimeId) ?? 0) > 1);
  });
};

const isSharedSourceCoverageComplete = (
  localMembers: AuthFileItem[],
  expectedSourceMemberCount: number,
  scopedPhysicalMembers: AuthFileItem[],
  target?: AuthFileStatusMutationTarget | null
): boolean => {
  const expectedMinCount = Math.max(localMembers.length, expectedSourceMemberCount);
  if (expectedMinCount <= 1) return true;
  if (scopedPhysicalMembers.length < expectedMinCount) return false;
  if (localMembers.length <= 1) return true;

  const scopedKeys = new Set(scopedPhysicalMembers.map(getAuthFileSourceMemberKey));
  const localTarget = target
    ? resolveAuthFileStatusMutationTarget(localMembers, target).target
    : null;
  const localTargetKey = localTarget ? getAuthFileSourceMemberKey(localTarget) : null;

  return localMembers.every((member) => {
    const memberKey = getAuthFileSourceMemberKey(member);
    if (localTargetKey && memberKey === localTargetKey) return true;
    return scopedKeys.has(memberKey);
  });
};

export type AuthFileMutationSnapshotOptions = {
  listFullInventory?: () => Promise<AuthFilesResponse>;
  localSourceMembers?: AuthFileItem[];
  expectedSourceMemberCount?: number;
  hasLocalTarget?: boolean;
  allowIdentityOnlyMatch?: boolean;
};

export type AuthFileSourceSnapshotOptions = {
  listFullInventory: () => Promise<AuthFilesResponse>;
  localSourceMembers?: AuthFileItem[];
  expectedSourceMemberCount?: number;
  target?: AuthFileStatusMutationTarget | null;
};

export type AuthFileMutationSnapshotResult = {
  files: AuthFileItem[];
  source: 'scoped' | 'full-fallback';
  usedFullFallback: boolean;
  hasCollision: boolean;
  confirmedAbsent: boolean;
  /** True only when the snapshot is authoritative enough to replace the local physical source slice. */
  canReplaceLocalSource: boolean;
};

const evaluateFullFallbackSnapshot = (
  fullFiles: AuthFileItem[],
  physicalName: string,
  target?: AuthFileStatusMutationTarget | null,
  allowIdentityOnlyMatch = false
): AuthFileMutationSnapshotResult => {
  const hasCollision = hasAuthFileSourceSnapshotCollision(
    fullFiles,
    physicalName,
    target,
    allowIdentityOnlyMatch
  );
  if (hasCollision) {
    return {
      files: fullFiles,
      source: 'full-fallback',
      usedFullFallback: true,
      hasCollision: true,
      confirmedAbsent: false,
      canReplaceLocalSource: false,
    };
  }
  const physicalMembers = getPhysicalSourceMembers(fullFiles, physicalName);
  return {
    files: fullFiles,
    source: 'full-fallback',
    usedFullFallback: true,
    hasCollision: false,
    confirmedAbsent: physicalMembers.length === 0,
    canReplaceLocalSource: true,
  };
};

export const resolveAuthFileMutationSnapshot = async (
  target: AuthFileStatusMutationTarget,
  lookup: (target: AuthFileLookupTarget) => Promise<AuthFileItem[]>,
  options: AuthFileMutationSnapshotOptions = {}
): Promise<AuthFileMutationSnapshotResult> => {
  const { physicalName, runtimeId } = resolveCredentialIdentity({
    name: target.name,
    runtimeId: target.runtimeId,
  });
  if (!physicalName) {
    return {
      files: [],
      source: 'scoped',
      usedFullFallback: false,
      hasCollision: false,
      confirmedAbsent: false,
      canReplaceLocalSource: false,
    };
  }

  const localMembers = getPhysicalSourceMembers(options.localSourceMembers ?? [], physicalName);
  const expectedSourceMemberCount = Number.isFinite(options.expectedSourceMemberCount)
    ? Math.max(0, Math.trunc(options.expectedSourceMemberCount!))
    : 0;
  const localHadSource =
    options.hasLocalTarget === true || localMembers.length > 0 || expectedSourceMemberCount > 0;
  const allowIdentityOnlyMatch = options.allowIdentityOnlyMatch === true;

  const runFullFallback = async (): Promise<AuthFileMutationSnapshotResult> => {
    if (!options.listFullInventory) {
      throw new Error(INVALID_LOOKUP_RESPONSE_ERROR);
    }
    const fullFiles = assertValidAuthFileInventoryResponse(await options.listFullInventory());
    return evaluateFullFallbackSnapshot(fullFiles, physicalName, target, allowIdentityOnlyMatch);
  };

  let scopedFiles: AuthFileItem[];
  try {
    // Source scope preserves every sibling; runtime scope retains cross-source
    // collision evidence that used to come from the complete inventory.
    const snapshots = await Promise.all([
      lookup({ name: physicalName }).then(assertValidAuthFileLookupList),
      runtimeId && runtimeId !== physicalName
        ? lookup({ name: runtimeId }).then(assertValidAuthFileLookupList)
        : Promise.resolve([] as AuthFileItem[]),
    ]);
    scopedFiles = mergeAuthFileLookupSnapshots(...snapshots);
    const initialResolution = resolveAuthFileStatusMutationTarget(scopedFiles, target);
    // Identity-only resolution discovers a current runtime ID for collision checks.
    // Callers must still resolve the original target before authorizing a mutation.
    const observedResolution =
      initialResolution.failure === null
        ? initialResolution
        : resolveAuthFileStatusMutationTarget(scopedFiles, { ...target, runtimeId: null });
    const observedRuntimeId =
      observedResolution.failure === null && observedResolution.target
        ? readAuthFileStatusRuntimeId(observedResolution.target)
        : '';
    if (observedRuntimeId && observedRuntimeId !== physicalName && observedRuntimeId !== runtimeId) {
      const observedFiles = assertValidAuthFileLookupList(
        await lookup({ name: observedRuntimeId })
      );
      scopedFiles = mergeAuthFileLookupSnapshots(scopedFiles, observedFiles);
    }
  } catch (scopedError: unknown) {
    if (!options.listFullInventory) {
      throw scopedError;
    }
    return runFullFallback();
  }

  const hasCollision = hasAuthFileSourceSnapshotCollision(
    scopedFiles,
    physicalName,
    target,
    allowIdentityOnlyMatch
  );
  if (hasCollision) {
    return {
      files: scopedFiles,
      source: 'scoped',
      usedFullFallback: false,
      hasCollision: true,
      confirmedAbsent: false,
      canReplaceLocalSource: false,
    };
  }

  const scopedPhysicalMembers = getPhysicalSourceMembers(scopedFiles, physicalName);
  const resolution = resolveAuthFileStatusMutationTarget(scopedFiles, target);
  const observedResolution =
    resolution.failure === null
      ? resolution
      : resolveAuthFileStatusMutationTarget(scopedFiles, { ...target, runtimeId: null });

  const missedTargetInScopedRead =
    scopedPhysicalMembers.length === 0 ||
    resolution.failure === 'not-found' ||
    (resolution.failure === 'runtime-id-changed' && observedResolution.target === null);
  const incompleteSharedSource = !isSharedSourceCoverageComplete(
    localMembers,
    expectedSourceMemberCount,
    scopedPhysicalMembers,
    target
  );

  const needsFullFallback =
    (localHadSource && missedTargetInScopedRead) || incompleteSharedSource;

  if (needsFullFallback && options.listFullInventory) {
    return runFullFallback();
  }

  return {
    files: scopedFiles,
    source: 'scoped',
    usedFullFallback: false,
    hasCollision: false,
    confirmedAbsent: !localHadSource && scopedPhysicalMembers.length === 0,
    canReplaceLocalSource: !needsFullFallback,
  };
};

export const lookupAuthFileMutationSnapshot = async (
  target: AuthFileStatusMutationTarget,
  lookup: (target: AuthFileLookupTarget) => Promise<AuthFileItem[]>,
  options: AuthFileMutationSnapshotOptions = {}
): Promise<AuthFileItem[]> => {
  const result = await resolveAuthFileMutationSnapshot(target, lookup, options);
  return result.files;
};

export const lookupAuthFileSourceSnapshot = async (
  physicalName: string,
  lookup: (target: AuthFileLookupTarget) => Promise<AuthFileItem[]>,
  options: AuthFileSourceSnapshotOptions
): Promise<AuthFileMutationSnapshotResult> => {
  const trimmedName = physicalName.trim();
  if (!trimmedName) {
    return {
      files: [],
      source: 'scoped',
      usedFullFallback: false,
      hasCollision: false,
      confirmedAbsent: false,
      canReplaceLocalSource: false,
    };
  }

  const localMembers = getPhysicalSourceMembers(options.localSourceMembers ?? [], trimmedName);
  const expectedSourceMemberCount = Number.isFinite(options.expectedSourceMemberCount)
    ? Math.max(0, Math.trunc(options.expectedSourceMemberCount!))
    : 0;
  const localHadSource = localMembers.length > 0 || expectedSourceMemberCount > 0;

  const runFullFallback = async (): Promise<AuthFileMutationSnapshotResult> => {
    const fullFiles = assertValidAuthFileInventoryResponse(await options.listFullInventory());
    return evaluateFullFallbackSnapshot(fullFiles, trimmedName, options.target ?? null, false);
  };

  let scopedFiles: AuthFileItem[];
  try {
    scopedFiles = assertValidAuthFileLookupList(await lookup({ name: trimmedName }));
  } catch {
    return runFullFallback();
  }

  const hasCollision = hasAuthFileSourceSnapshotCollision(
    scopedFiles,
    trimmedName,
    options.target ?? null,
    false
  );
  if (hasCollision) {
    return {
      files: scopedFiles,
      source: 'scoped',
      usedFullFallback: false,
      hasCollision: true,
      confirmedAbsent: false,
      canReplaceLocalSource: false,
    };
  }

  const scopedPhysicalMembers = getPhysicalSourceMembers(scopedFiles, trimmedName);
  let missedTargetInScopedRead = scopedPhysicalMembers.length === 0;
  if (!missedTargetInScopedRead && options.target) {
    const resolution = resolveAuthFileStatusMutationTarget(scopedFiles, options.target);
    const observedResolution =
      resolution.failure === null
        ? resolution
        : resolveAuthFileStatusMutationTarget(scopedFiles, { ...options.target, runtimeId: null });
    missedTargetInScopedRead =
      resolution.failure === 'not-found' ||
      (resolution.failure === 'runtime-id-changed' && observedResolution.target === null);
  }

  const incompleteSharedSource = !isSharedSourceCoverageComplete(
    localMembers,
    expectedSourceMemberCount,
    scopedPhysicalMembers,
    options.target
  );

  if ((localHadSource && missedTargetInScopedRead) || incompleteSharedSource) {
    return runFullFallback();
  }

  return {
    files: scopedFiles,
    source: 'scoped',
    usedFullFallback: false,
    hasCollision: false,
    confirmedAbsent: !localHadSource && scopedPhysicalMembers.length === 0,
    canReplaceLocalSource: true,
  };
};
