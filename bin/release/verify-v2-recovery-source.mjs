import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { v2ReleaseLinePolicy } from './release-line-policy.mjs';
import {
  validateV2Pairing,
  v2EmbeddedComposeFilename,
  v2NativeArchiveNames,
  v2NativePlatforms,
  v2PairingFilename,
  v2SlotArchiveNames,
  v2SlotPlatforms,
} from './update-contract.mjs';

const fail = (message) => {
  throw new Error(message);
};

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EPHEMERAL_SLOT_KEY_FILENAME = 'ephemeral-slot-signing-key.pub.json';

export const MINIMUM_V2_RECOVERY_CONTRACT =
  'Minimum v2 Beta recovery contract: embedded-candidate-<tag> + 6-platform MWN native (linux/darwin/windows x amd64/arm64) + dual-arch production-signed slot (linux/amd64 + linux/arm64) + OCI layout archive (embedded-oci-slim-<tag> / embedded-oci-full-<tag>) for single-role partial recovery.';

const sha256File = (filePath) => {
  const bytes = readFileSync(filePath);
  return {
    size: bytes.length,
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    bytes,
  };
};

const parseIsoTimestamp = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) {
    fail(`Missing or empty timestamp for ${label}.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    fail(`Invalid ISO-8601 timestamp for ${label}: ${String(value)}.`);
  }
  return ms;
};

const resolveRunAttemptWindow = (run, runLabel, runAttempt) => {
  if (run?.run_started_at !== undefined && run?.run_started_at !== null && run?.run_started_at !== '') {
    return {
      raw: String(run.run_started_at),
      ms: parseIsoTimestamp(run.run_started_at, `${runLabel}.run_started_at`),
    };
  }
  if (runAttempt > 1) {
    fail(
      `${runLabel} has run_attempt=${runAttempt} without run_started_at; refusing multi-attempt provenance without an attempt start timestamp.`
    );
  }
  return { raw: '', ms: null };
};

async function githubJson(url, { token, fetchImpl }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 300);
    fail(`GitHub API ${res.status} for ${url}${body ? `: ${body}` : ''}`);
  }
  return res.json();
}

async function listPaginated(baseUrl, collectionKey, ctx) {
  const items = [];
  for (let page = 1; ; page++) {
    const sep = baseUrl.includes('?') ? '&' : '?';
    const data = await githubJson(`${baseUrl}${sep}per_page=100&page=${page}`, ctx);
    const batch = Array.isArray(data?.[collectionKey]) ? data[collectionKey] : null;
    if (!batch) fail(`Unexpected GitHub API payload for ${baseUrl} (missing ${collectionKey})`);
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

function indexUniqueJobs(jobs, { runIdText, runAttempt, runLabel }) {
  const byName = new Map();
  for (const job of jobs) {
    const name = String(job?.name ?? '');
    if (!name) continue;
    if (!Number.isSafeInteger(job?.run_attempt) || job.run_attempt !== runAttempt) {
      fail(
        `Cross-attempt job mixing detected in ${runLabel} (${runIdText}): job "${name}" has run_attempt=${String(job?.run_attempt)}, expected ${runAttempt}.`
      );
    }
    if (byName.has(name)) {
      fail(`${runLabel} (${runIdText}) has duplicate job name "${name}" in attempt ${runAttempt}.`);
    }
    byName.set(name, job);
  }
  return byName;
}

async function verifyNamedArtifact({
  artifacts,
  expectedName,
  expectedId = '',
  runIdText,
  runAttempt,
  runStartedWindow,
  expectedHeadSha,
  repoApi,
  ctx,
  required = false,
  runLabel = 'Failed source run',
  missingHint = '',
}) {
  const matches = artifacts.filter((a) => a?.name === expectedName);
  if (matches.length > 1) {
    fail(
      `${runLabel} (${runIdText}) contains ${matches.length} "${expectedName}" artifacts (duplicate/multi-attempt artifact name collision).`
    );
  }
  const listEntry = matches[0];
  if (!listEntry) {
    if (required) {
      const suffix = missingHint ? ` ${missingHint}` : '';
      fail(`${runLabel} (${runIdText}) is missing required artifact "${expectedName}".${suffix}`);
    }
    return null;
  }
  const resolvedId = String(listEntry.id ?? '');
  if (!POSITIVE_INT_RE.test(resolvedId)) {
    fail(`Invalid artifact ID for "${expectedName}": ${resolvedId}`);
  }
  if (expectedId && resolvedId !== String(expectedId)) {
    fail(
      `Artifact "${expectedName}" resolved to ${resolvedId}, which does not match pinned artifact ID ${expectedId}.`
    );
  }
  const detail = await githubJson(`${repoApi}/actions/artifacts/${resolvedId}`, ctx);
  if (
    String(detail?.id ?? '') !== resolvedId ||
    detail?.name !== expectedName ||
    detail?.expired !== false ||
    !Number.isSafeInteger(detail?.size_in_bytes) ||
    detail.size_in_bytes <= 0 ||
    String(detail?.workflow_run?.id ?? '') !== runIdText ||
    detail?.workflow_run?.head_sha !== expectedHeadSha
  ) {
    fail(`Artifact "${expectedName}" (${resolvedId}) failed provenance verification.`);
  }
  if (
    listEntry.created_at !== undefined &&
    detail.created_at !== undefined &&
    String(listEntry.created_at) !== String(detail.created_at)
  ) {
    fail(
      `Artifact "${expectedName}" (${resolvedId}) created_at differs between list (${String(listEntry.created_at)}) and detail (${String(detail.created_at)}).`
    );
  }
  if (runStartedWindow.ms !== null) {
    const createdAtMs = parseIsoTimestamp(
      detail.created_at,
      `artifact "${expectedName}" (${resolvedId}) created_at`
    );
    if (createdAtMs < runStartedWindow.ms) {
      fail(
        `Artifact "${expectedName}" (${resolvedId}) predates verified attempt ${runAttempt} of ${runLabel} (${runIdText}) (created_at=${detail.created_at} < run_started_at=${runStartedWindow.raw}); refusing stale cross-attempt artifact.`
      );
    }
    if (detail.updated_at !== undefined && detail.updated_at !== null && detail.updated_at !== '') {
      const updatedAtMs = parseIsoTimestamp(
        detail.updated_at,
        `artifact "${expectedName}" (${resolvedId}) updated_at`
      );
      if (updatedAtMs < runStartedWindow.ms || updatedAtMs < createdAtMs) {
        fail(
          `Artifact "${expectedName}" (${resolvedId}) has inconsistent updated_at=${detail.updated_at} for verified attempt ${runAttempt} (run_started_at=${runStartedWindow.raw}, created_at=${detail.created_at}).`
        );
      }
    }
  }
  return {
    id: resolvedId,
    name: expectedName,
    size_in_bytes: detail.size_in_bytes,
    created_at: detail.created_at ?? '',
    updated_at: detail.updated_at ?? '',
  };
}

export function verifyV2ReleaseAssetsLayout(files, releaseTag) {
  if (!Array.isArray(files)) {
    fail('release-assets file list must be an array.');
  }
  const policy = v2ReleaseLinePolicy(releaseTag);
  if (policy.channel !== 'beta' || !policy.livePublishEnabled) {
    fail(`v2 release-assets layout verification only supports v2 Beta releases, got ${releaseTag}.`);
  }
  const normalized = files
    .map((entry) => String(entry ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(Boolean)
    .sort();
  if (
    normalized.includes(EPHEMERAL_SLOT_KEY_FILENAME) ||
    normalized.some((name) => name.endsWith(`/${EPHEMERAL_SLOT_KEY_FILENAME}`))
  ) {
    fail(
      `release-assets-${releaseTag} contains ephemeral slot signing key (${EPHEMERAL_SLOT_KEY_FILENAME}); live v2 Beta recovery requires dual-arch production-signed slot archives. ${MINIMUM_V2_RECOVERY_CONTRACT}`
    );
  }
  const expectedMetadata = ['management.html', 'release-notes.md'];
  const expectedNative = v2NativeArchiveNames(releaseTag, v2NativePlatforms)
    .map((name) => `native/${name}`)
    .sort();
  const expectedSlot = v2SlotArchiveNames(releaseTag, v2SlotPlatforms).sort();
  const fileSet = new Set(normalized);
  const missingMetadata = expectedMetadata.filter((name) => !fileSet.has(name));
  const missingNative = expectedNative.filter((name) => !fileSet.has(name));
  const missingSlot = expectedSlot.filter((name) => !fileSet.has(name));
  if (missingNative.length > 0 || missingSlot.length > 0 || missingMetadata.length > 0) {
    const details = [];
    if (missingNative.length > 0) {
      details.push(
        `missing ${missingNative.length}/${expectedNative.length} MWN 6-platform native archive(s): ${missingNative.join(', ')}`
      );
    }
    if (missingSlot.length > 0) {
      details.push(
        `missing ${missingSlot.length}/${expectedSlot.length} dual-arch slot archive(s): ${missingSlot.join(', ')}`
      );
    }
    if (missingMetadata.length > 0) {
      details.push(`missing required release metadata file(s): ${missingMetadata.join(', ')}`);
    }
    fail(
      `Historical or incomplete release-assets-${releaseTag} fails minimum v2 Beta recovery contract (${details.join('; ')}). ${MINIMUM_V2_RECOVERY_CONTRACT}`
    );
  }
  const expectedAll = new Set([...expectedMetadata, ...expectedNative, ...expectedSlot]);
  const unexpected = normalized.filter((name) => !expectedAll.has(name));
  if (unexpected.length > 0) {
    fail(
      `release-assets-${releaseTag} contains unexpected file(s): ${unexpected.join(', ')}. ${MINIMUM_V2_RECOVERY_CONTRACT}`
    );
  }
  return {
    metadata_files: expectedMetadata,
    native_archives: expectedNative,
    slot_archives: expectedSlot,
  };
}

export function verifyV2OciArchiveAgainstEvidence({ ociPath, role, evidence, pairing }) {
  if (role !== 'slim' && role !== 'full') {
    fail(`Invalid OCI archive role: ${String(role)}`);
  }
  if (!ociPath || !existsSync(ociPath) || !statSync(ociPath).isFile()) {
    fail(`Missing local ${role} OCI archive: ${String(ociPath)}`);
  }
  const evImg = evidence?.images?.[role];
  const pairImg = pairing?.images?.[role];
  if (!evImg || typeof evImg !== 'object') {
    fail(`candidate-evidence.json is missing images.${role}.`);
  }
  if (!pairImg || typeof pairImg !== 'object') {
    fail(`embedded-release-pairing.json is missing images.${role}.`);
  }
  if (evImg.archive !== `${role}.oci.tar`) {
    fail(`Unexpected archive filename in candidate-evidence.json for ${role}: ${String(evImg.archive)}`);
  }
  if (typeof evImg.archiveSHA256 !== 'string' || !SHA256_DIGEST_RE.test(evImg.archiveSHA256)) {
    fail(`Invalid or missing archiveSHA256 in candidate-evidence.json for ${role}.`);
  }
  if (typeof evImg.manifestDigest !== 'string' || !SHA256_DIGEST_RE.test(evImg.manifestDigest)) {
    fail(`Invalid or missing manifestDigest in candidate-evidence.json for ${role}.`);
  }
  if (evImg.manifestDigest !== pairImg.manifest_digest) {
    fail(
      `candidate-evidence.json manifestDigest (${evImg.manifestDigest}) does not match embedded-release-pairing.json (${pairImg.manifest_digest}) for ${role}.`
    );
  }
  const { size, sha256 } = sha256File(ociPath);
  if (size <= 0) {
    fail(`Local ${role} OCI archive is empty: ${ociPath}`);
  }
  if (sha256 !== evImg.archiveSHA256) {
    fail(
      `Local ${role} OCI archive SHA-256 mismatch: expected ${evImg.archiveSHA256}, got ${sha256}.`
    );
  }
  if (evImg.archiveSize !== undefined) {
    if (!Number.isSafeInteger(evImg.archiveSize) || evImg.archiveSize <= 0) {
      fail(`Invalid archiveSize in candidate-evidence.json for ${role}: ${String(evImg.archiveSize)}`);
    }
    if (size !== evImg.archiveSize) {
      fail(
        `Local ${role} OCI archive size mismatch: expected ${evImg.archiveSize}, got ${size}.`
      );
    }
  }
  return {
    role,
    archive_sha256: sha256,
    archive_size: size,
    manifest_digest: evImg.manifestDigest,
  };
}

export function verifyV2RecoveryCheckpointRecord(
  checkpoint,
  { releaseTag, releaseSha, failedRunId, recoveryCheckpointRunId, checkpointRunAttempt }
) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    fail('recovery-checkpoint.json must be a JSON object.');
  }
  if (checkpoint.schema_version !== 1) {
    fail(
      `Unsupported recovery-checkpoint.json schema_version: ${String(checkpoint.schema_version)} (expected 1).`
    );
  }
  if (String(checkpoint.original_failed_run_id ?? '') !== String(failedRunId)) {
    fail(
      `recovery-checkpoint.json original_failed_run_id (${String(checkpoint.original_failed_run_id)}) does not match failed_run_id (${String(failedRunId)}).`
    );
  }
  if (String(checkpoint.recovery_run_id ?? '') !== String(recoveryCheckpointRunId)) {
    fail(
      `recovery-checkpoint.json recovery_run_id (${String(checkpoint.recovery_run_id)}) does not match recovery_checkpoint_run_id (${String(recoveryCheckpointRunId)}).`
    );
  }
  if (
    !Number.isSafeInteger(checkpoint.recovery_run_attempt) ||
    checkpoint.recovery_run_attempt < 1 ||
    (checkpointRunAttempt !== undefined &&
      checkpointRunAttempt !== null &&
      checkpoint.recovery_run_attempt !== Number(checkpointRunAttempt))
  ) {
    fail(
      `recovery-checkpoint.json recovery_run_attempt (${String(checkpoint.recovery_run_attempt)}) does not match verified checkpoint run attempt (${String(checkpointRunAttempt)}).`
    );
  }
  if (checkpoint.release_tag !== releaseTag) {
    fail(
      `recovery-checkpoint.json release_tag (${String(checkpoint.release_tag)}) does not match ${releaseTag}.`
    );
  }
  if (checkpoint.release_sha !== releaseSha) {
    fail(
      `recovery-checkpoint.json release_sha (${String(checkpoint.release_sha)}) does not match ${releaseSha}.`
    );
  }
  for (const field of [
    'slim_digest',
    'full_digest',
    'pairing_sha256',
    'compose_sha256',
    'slim_oci_tar_sha256',
    'full_oci_tar_sha256',
  ]) {
    if (typeof checkpoint[field] !== 'string' || !SHA256_DIGEST_RE.test(checkpoint[field])) {
      fail(`recovery-checkpoint.json has invalid or missing ${field}.`);
    }
  }
  if (checkpoint.slim_digest === checkpoint.full_digest) {
    fail('recovery-checkpoint.json slim_digest and full_digest must be distinct.');
  }
  if (checkpoint.slim_oci_tar_sha256 === checkpoint.full_oci_tar_sha256) {
    fail('recovery-checkpoint.json slim_oci_tar_sha256 and full_oci_tar_sha256 must be distinct.');
  }
  for (const sizeField of ['slim_oci_tar_size', 'full_oci_tar_size']) {
    if (
      checkpoint[sizeField] !== undefined &&
      (!Number.isSafeInteger(checkpoint[sizeField]) || checkpoint[sizeField] <= 0)
    ) {
      fail(`recovery-checkpoint.json has invalid ${sizeField}: ${String(checkpoint[sizeField])}.`);
    }
  }
  return checkpoint;
}

export function verifyV2RecoveryCheckpoint({
  checkpointDir,
  releaseTag,
  releaseSha,
  failedRunId,
  recoveryCheckpointRunId,
  checkpointRunAttempt,
  requireOciArchives = true,
}) {
  if (!checkpointDir || !existsSync(checkpointDir)) {
    fail(`Missing recovery checkpoint directory: ${String(checkpointDir)}`);
  }
  const checkpointPath = path.join(checkpointDir, 'recovery-checkpoint.json');
  const pairingPath = path.join(checkpointDir, v2PairingFilename);
  const composePath = path.join(checkpointDir, v2EmbeddedComposeFilename);
  const evidencePath = path.join(checkpointDir, 'candidate-evidence.json');
  for (const requiredPath of [checkpointPath, pairingPath, composePath, evidencePath]) {
    if (!existsSync(requiredPath) || !statSync(requiredPath).isFile()) {
      fail(`Recovery checkpoint directory is missing required file: ${path.basename(requiredPath)}`);
    }
  }

  const checkpoint = verifyV2RecoveryCheckpointRecord(
    JSON.parse(readFileSync(checkpointPath, 'utf8')),
    { releaseTag, releaseSha, failedRunId, recoveryCheckpointRunId, checkpointRunAttempt }
  );

  const pairingFile = sha256File(pairingPath);
  if (pairingFile.sha256 !== checkpoint.pairing_sha256) {
    fail(
      `Recovery checkpoint pairing_sha256 mismatch: expected ${checkpoint.pairing_sha256}, got ${pairingFile.sha256}.`
    );
  }
  const pairing = JSON.parse(pairingFile.bytes.toString('utf8'));
  validateV2Pairing(pairing, { tag: releaseTag, sourceCommit: releaseSha });
  if (pairing.images.slim.manifest_digest !== checkpoint.slim_digest) {
    fail(
      `Recovery checkpoint slim_digest (${checkpoint.slim_digest}) differs from pairing (${pairing.images.slim.manifest_digest}).`
    );
  }
  if (pairing.images.full.manifest_digest !== checkpoint.full_digest) {
    fail(
      `Recovery checkpoint full_digest (${checkpoint.full_digest}) differs from pairing (${pairing.images.full.manifest_digest}).`
    );
  }

  const composeFile = sha256File(composePath);
  if (composeFile.sha256 !== checkpoint.compose_sha256) {
    fail(
      `Recovery checkpoint compose_sha256 mismatch: expected ${checkpoint.compose_sha256}, got ${composeFile.sha256}.`
    );
  }
  if (pairing.compose?.sha256 !== checkpoint.compose_sha256) {
    fail(
      `Recovery checkpoint compose_sha256 (${checkpoint.compose_sha256}) differs from pairing.compose.sha256 (${String(pairing.compose?.sha256)}).`
    );
  }

  const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  if (evidence?.schemaVersion !== 2) {
    fail(`Recovery checkpoint candidate-evidence.json must have schemaVersion 2.`);
  }
  if (evidence?.sourceCommitClaim !== releaseSha) {
    fail(
      `Recovery checkpoint candidate-evidence.json sourceCommitClaim (${String(evidence?.sourceCommitClaim)}) differs from ${releaseSha}.`
    );
  }
  if (
    evidence?.images?.slim?.manifestDigest !== checkpoint.slim_digest ||
    evidence?.images?.full?.manifestDigest !== checkpoint.full_digest
  ) {
    fail('Recovery checkpoint manifest digests do not match candidate-evidence.json.');
  }
  if (
    evidence?.images?.slim?.archiveSHA256 !== checkpoint.slim_oci_tar_sha256 ||
    evidence?.images?.full?.archiveSHA256 !== checkpoint.full_oci_tar_sha256
  ) {
    fail('Recovery checkpoint OCI archive SHA-256 digests do not match candidate-evidence.json.');
  }
  if (
    checkpoint.slim_oci_tar_size !== undefined &&
    evidence?.images?.slim?.archiveSize !== undefined &&
    evidence.images.slim.archiveSize !== checkpoint.slim_oci_tar_size
  ) {
    fail('Recovery checkpoint slim_oci_tar_size does not match candidate-evidence.json.');
  }
  if (
    checkpoint.full_oci_tar_size !== undefined &&
    evidence?.images?.full?.archiveSize !== undefined &&
    evidence.images.full.archiveSize !== checkpoint.full_oci_tar_size
  ) {
    fail('Recovery checkpoint full_oci_tar_size does not match candidate-evidence.json.');
  }

  const ociArchives = {};
  if (requireOciArchives) {
    for (const [role, expectedSha, expectedSize] of [
      ['slim', checkpoint.slim_oci_tar_sha256, checkpoint.slim_oci_tar_size],
      ['full', checkpoint.full_oci_tar_sha256, checkpoint.full_oci_tar_size],
    ]) {
      const ociPath = path.join(checkpointDir, `${role}.oci.tar`);
      const verified = verifyV2OciArchiveAgainstEvidence({ ociPath, role, evidence, pairing });
      if (verified.archive_sha256 !== expectedSha) {
        fail(
          `Recovery checkpoint ${role}.oci.tar SHA-256 mismatch: expected ${expectedSha}, got ${verified.archive_sha256}.`
        );
      }
      if (expectedSize !== undefined && verified.archive_size !== expectedSize) {
        fail(
          `Recovery checkpoint ${role}.oci.tar size mismatch: expected ${expectedSize}, got ${verified.archive_size}.`
        );
      }
      ociArchives[role] = verified;
    }
  }

  return {
    checkpoint,
    slim_digest: checkpoint.slim_digest,
    full_digest: checkpoint.full_digest,
    pairing_sha256: checkpoint.pairing_sha256,
    compose_sha256: checkpoint.compose_sha256,
    oci_archives: ociArchives,
  };
}

export async function verifyV2RecoverySource({
  repository,
  releaseTag,
  releaseSha,
  failedRunId,
  pinnedArtifactId = '',
  recoveryCheckpointRunId = '',
  checkpointRecord = null,
  apiBase = process.env.GITHUB_API_URL || 'https://api.github.com',
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
  fetchImpl = fetch,
} = {}) {
  if (typeof repository !== 'string' || !REPO_RE.test(repository)) {
    fail(`Invalid repository: ${String(repository)}`);
  }
  const policy = v2ReleaseLinePolicy(releaseTag);
  if (policy.channel !== 'beta' || !policy.livePublishEnabled) {
    fail(
      `v2 recovery source verification only permits v2 Beta live recovery, got ${releaseTag} (${policy.channel})`
    );
  }
  if (typeof releaseSha !== 'string' || !SHA40_RE.test(releaseSha)) {
    fail(`Invalid release commit SHA: ${String(releaseSha)}`);
  }
  const runIdText = String(failedRunId ?? '');
  if (!POSITIVE_INT_RE.test(runIdText)) {
    fail(`failed_run_id must be a positive decimal integer: ${runIdText}`);
  }
  if (pinnedArtifactId && !POSITIVE_INT_RE.test(String(pinnedArtifactId))) {
    fail(`artifact_id must be a positive decimal integer: ${String(pinnedArtifactId)}`);
  }
  const checkpointRunIdText = String(recoveryCheckpointRunId ?? '');
  if (checkpointRunIdText) {
    if (!POSITIVE_INT_RE.test(checkpointRunIdText)) {
      fail(
        `recovery_checkpoint_run_id must be a positive decimal integer: ${checkpointRunIdText}`
      );
    }
    if (checkpointRunIdText === runIdText) {
      fail(
        `recovery_checkpoint_run_id (${checkpointRunIdText}) must reference a separate failed Recover Release Publication run, not failed_run_id (${runIdText}).`
      );
    }
  }

  const repoApi = `${String(apiBase).replace(/\/+$/, '')}/repos/${repository}`;
  const ctx = { token, fetchImpl };

  const run = await githubJson(`${repoApi}/actions/runs/${runIdText}`, ctx);
  if (String(run?.id ?? '') !== runIdText) {
    fail(`Workflow run lookup ID mismatch for ${runIdText}`);
  }
  if (run?.path !== '.github/workflows/release.yml' || run?.name !== 'Build and Release') {
    fail(
      `Failed source run must come from .github/workflows/release.yml (Build and Release), got ${String(run?.path)} (${String(run?.name)})`
    );
  }
  if (run?.event !== 'push') {
    fail(`Failed source run must be triggered by tag push, got event=${String(run?.event)}`);
  }
  if (run?.status !== 'completed' || run?.conclusion !== 'failure') {
    fail(
      `Failed source run must be completed with conclusion=failure, got status=${String(run?.status)} conclusion=${String(run?.conclusion)}`
    );
  }
  if (run?.head_sha !== releaseSha) {
    fail(`Failed source run head_sha (${String(run?.head_sha)}) does not match ${releaseSha}`);
  }
  if (run?.head_branch && run.head_branch !== releaseTag) {
    fail(`Failed source run head_branch (${String(run.head_branch)}) does not match ${releaseTag}`);
  }
  if (
    run?.repository?.full_name !== repository ||
    run?.head_repository?.full_name !== repository
  ) {
    fail(
      `Failed source run repository mismatch (${String(run?.repository?.full_name)} / ${String(run?.head_repository?.full_name)} != ${repository})`
    );
  }
  if (!Number.isSafeInteger(run?.run_attempt) || run.run_attempt < 1) {
    fail(`Failed source run has invalid run_attempt: ${String(run?.run_attempt)}`);
  }
  const runAttempt = run.run_attempt;
  const runStartedWindow = resolveRunAttemptWindow(run, 'Failed source run', runAttempt);

  const workflowId = String(run?.workflow_id ?? '');
  if (!POSITIVE_INT_RE.test(workflowId)) {
    fail(`Failed source run is missing workflow_id`);
  }
  const workflow = await githubJson(`${repoApi}/actions/workflows/${workflowId}`, ctx);
  if (
    workflow?.path !== '.github/workflows/release.yml' ||
    workflow?.name !== 'Build and Release' ||
    workflow?.state !== 'active'
  ) {
    fail(
      `Workflow ${workflowId} is not the active Build and Release workflow (${String(workflow?.path)} / ${String(workflow?.state)})`
    );
  }

  const jobs = await listPaginated(
    `${repoApi}/actions/runs/${runIdText}/attempts/${runAttempt}/jobs`,
    'jobs',
    ctx
  );
  const jobMap = indexUniqueJobs(jobs, {
    runIdText,
    runAttempt,
    runLabel: 'Failed source run',
  });

  const preflight = jobMap.get('Release preflight');
  const buildAssets = jobMap.get('Build release assets');
  const inspect = jobMap.get('Inspect GitHub Release state');
  const docker = jobMap.get('Build and publish Docker images');
  const packageV2 = jobMap.get('Package v2 release assets');
  const publish = jobMap.get('Publish GitHub Release');
  const publishIndex = jobMap.get('Publish v2 update-index-v2.json');
  const reconcileAliases = jobMap.get('Reconcile v2 Beta OCI aliases');
  const notify = jobMap.get('Notify Telegram');

  if (preflight?.status !== 'completed' || preflight?.conclusion !== 'success') {
    fail(
      `Release preflight must have succeeded in failed source run attempt ${runAttempt} (got ${String(preflight?.status)}/${String(preflight?.conclusion)}).`
    );
  }
  if (buildAssets?.status !== 'completed' || buildAssets?.conclusion !== 'success') {
    fail(
      `Build release assets must have succeeded in failed source run attempt ${runAttempt} (got ${String(buildAssets?.status)}/${String(buildAssets?.conclusion)}). ${MINIMUM_V2_RECOVERY_CONTRACT}`
    );
  }
  if (!inspect || inspect.status !== 'completed') {
    fail(`Inspect GitHub Release state did not complete in failed source run attempt ${runAttempt}.`);
  }
  const failedCandidates = [
    inspect,
    docker,
    packageV2,
    publish,
    publishIndex,
    reconcileAliases,
    notify,
  ].filter(Boolean);
  if (!failedCandidates.some((job) => job.conclusion === 'failure')) {
    fail(
      `Failed source run ${runIdText} (attempt ${runAttempt}) did not fail in an eligible post-build release/publish job.`
    );
  }
  for (const job of [
    inspect,
    docker,
    packageV2,
    publish,
    publishIndex,
    reconcileAliases,
    notify,
  ]) {
    if (job && job.status !== 'completed') {
      fail(`Job "${job.name}" is not completed in failed source run ${runIdText} (attempt ${runAttempt}).`);
    }
  }

  const conclusionOf = (job) => (job ? String(job.conclusion ?? 'missing') : 'missing');
  const inspectConclusion = conclusionOf(inspect);
  const dockerConclusion = conclusionOf(docker);
  const packageConclusion = conclusionOf(packageV2);
  const publishConclusion = conclusionOf(publish);
  const updateIndexConclusion = conclusionOf(publishIndex);
  const aliasesConclusion = conclusionOf(reconcileAliases);
  const telegramConclusion = conclusionOf(notify);
  const artifacts = await listPaginated(
    `${repoApi}/actions/runs/${runIdText}/artifacts`,
    'artifacts',
    ctx
  );

  const releaseAssets = await verifyNamedArtifact({
    artifacts,
    expectedName: `release-assets-${releaseTag}`,
    expectedId: pinnedArtifactId,
    runIdText,
    runAttempt,
    runStartedWindow,
    expectedHeadSha: releaseSha,
    repoApi,
    ctx,
    required: true,
    runLabel: 'Failed source run',
    missingHint: MINIMUM_V2_RECOVERY_CONTRACT,
  });

  const embeddedCandidate = await verifyNamedArtifact({
    artifacts,
    expectedName: `embedded-candidate-${releaseTag}`,
    runIdText,
    runAttempt,
    runStartedWindow,
    expectedHeadSha: releaseSha,
    repoApi,
    ctx,
    required: dockerConclusion === 'success',
    runLabel: 'Failed source run',
    missingHint: MINIMUM_V2_RECOVERY_CONTRACT,
  });

  const embeddedOciSlim = await verifyNamedArtifact({
    artifacts,
    expectedName: `embedded-oci-slim-${releaseTag}`,
    runIdText,
    runAttempt,
    runStartedWindow,
    expectedHeadSha: releaseSha,
    repoApi,
    ctx,
    required: false,
    runLabel: 'Failed source run',
  });

  const embeddedOciFull = await verifyNamedArtifact({
    artifacts,
    expectedName: `embedded-oci-full-${releaseTag}`,
    runIdText,
    runAttempt,
    runStartedWindow,
    expectedHeadSha: releaseSha,
    repoApi,
    ctx,
    required: false,
    runLabel: 'Failed source run',
  });

  if ((embeddedOciSlim || embeddedOciFull) && !embeddedCandidate) {
    fail(
      `Failed source run (${runIdText}) has OCI archive artifact(s) without embedded-candidate-${releaseTag}; refusing inconsistent recovery provenance. ${MINIMUM_V2_RECOVERY_CONTRACT}`
    );
  }

  const v2ReleaseBundle = await verifyNamedArtifact({
    artifacts,
    expectedName: `v2-release-bundle-${releaseTag}`,
    runIdText,
    runAttempt,
    runStartedWindow,
    expectedHeadSha: releaseSha,
    repoApi,
    ctx,
    required: packageConclusion === 'success',
    runLabel: 'Failed source run',
  });

  const origAllowFreshOciBuild =
    dockerConclusion !== 'success' &&
    packageConclusion !== 'success' &&
    publishConclusion !== 'success';

  let allowFreshOciBuild = origAllowFreshOciBuild;
  let checkpointInfo = null;

  if (checkpointRunIdText) {
    if (!origAllowFreshOciBuild) {
      fail(
        `recovery_checkpoint_run_id (${checkpointRunIdText}) may only resume a fresh-OCI recovery of a failed source run whose Docker/Package/Publish steps did not already succeed (got docker=${dockerConclusion}, package=${packageConclusion}, publish=${publishConclusion}).`
      );
    }

    const cpRun = await githubJson(`${repoApi}/actions/runs/${checkpointRunIdText}`, ctx);
    if (String(cpRun?.id ?? '') !== checkpointRunIdText) {
      fail(`Checkpoint workflow run lookup ID mismatch for ${checkpointRunIdText}`);
    }
    if (
      cpRun?.path !== '.github/workflows/release-publish-recovery.yml' ||
      cpRun?.name !== 'Recover Release Publication'
    ) {
      fail(
        `Checkpoint run must come from .github/workflows/release-publish-recovery.yml (Recover Release Publication), got ${String(cpRun?.path)} (${String(cpRun?.name)})`
      );
    }
    if (cpRun?.event !== 'workflow_dispatch') {
      fail(
        `Checkpoint run must be triggered by workflow_dispatch, got event=${String(cpRun?.event)}`
      );
    }
    if (cpRun?.status !== 'completed' || cpRun?.conclusion !== 'failure') {
      fail(
        `Checkpoint run must be completed with conclusion=failure, got status=${String(cpRun?.status)} conclusion=${String(cpRun?.conclusion)}`
      );
    }
    if (cpRun?.head_branch !== 'v2') {
      fail(
        `Checkpoint run head_branch (${String(cpRun?.head_branch)}) must be v2 for v2 Beta recovery.`
      );
    }
    if (typeof cpRun?.head_sha !== 'string' || !SHA40_RE.test(cpRun.head_sha)) {
      fail(`Checkpoint run has invalid head_sha: ${String(cpRun?.head_sha)}`);
    }
    if (
      cpRun?.repository?.full_name !== repository ||
      cpRun?.head_repository?.full_name !== repository
    ) {
      fail(
        `Checkpoint run repository mismatch (${String(cpRun?.repository?.full_name)} / ${String(cpRun?.head_repository?.full_name)} != ${repository})`
      );
    }
    if (!Number.isSafeInteger(cpRun?.run_attempt) || cpRun.run_attempt < 1) {
      fail(`Checkpoint run has invalid run_attempt: ${String(cpRun?.run_attempt)}`);
    }
    const cpRunAttempt = cpRun.run_attempt;
    const cpStartedWindow = resolveRunAttemptWindow(cpRun, 'Recovery checkpoint run', cpRunAttempt);

    const cpWorkflowId = String(cpRun?.workflow_id ?? '');
    if (!POSITIVE_INT_RE.test(cpWorkflowId)) {
      fail('Checkpoint run is missing workflow_id.');
    }
    const cpWorkflow = await githubJson(`${repoApi}/actions/workflows/${cpWorkflowId}`, ctx);
    if (
      cpWorkflow?.path !== '.github/workflows/release-publish-recovery.yml' ||
      cpWorkflow?.name !== 'Recover Release Publication' ||
      cpWorkflow?.state !== 'active'
    ) {
      fail(
        `Workflow ${cpWorkflowId} is not the active Recover Release Publication workflow (${String(cpWorkflow?.path)} / ${String(cpWorkflow?.state)})`
      );
    }

    const cpJobs = await listPaginated(
      `${repoApi}/actions/runs/${checkpointRunIdText}/attempts/${cpRunAttempt}/jobs`,
      'jobs',
      ctx
    );
    const cpJobMap = indexUniqueJobs(cpJobs, {
      runIdText: checkpointRunIdText,
      runAttempt: cpRunAttempt,
      runLabel: 'Recovery checkpoint run',
    });

    const cpPrepare = cpJobMap.get('Validate and prepare GitHub Release');
    const cpRecover = cpJobMap.get(
      'Recover v2 Beta single-image, MWN native, and GitHub Prerelease'
    );
    const cpPublishIndex = cpJobMap.get('Publish v2 update-index-v2.json');
    const cpAliases = cpJobMap.get('Reconcile v2 Beta OCI aliases');
    const cpNotify = cpJobMap.get('Notify Telegram');

    if (cpPrepare?.status !== 'completed' || cpPrepare?.conclusion !== 'success') {
      fail(
        `Validate and prepare GitHub Release must have succeeded in checkpoint run ${checkpointRunIdText} attempt ${cpRunAttempt} (got ${String(cpPrepare?.status)}/${String(cpPrepare?.conclusion)}).`
      );
    }
    if (!cpRecover || cpRecover.status !== 'completed') {
      fail(
        `Recover v2 Beta job did not complete in checkpoint run ${checkpointRunIdText} attempt ${cpRunAttempt}.`
      );
    }
    const cpFailedCandidates = [cpRecover, cpPublishIndex, cpAliases, cpNotify].filter(Boolean);
    if (!cpFailedCandidates.some((job) => job.conclusion === 'failure')) {
      fail(
        `Checkpoint run ${checkpointRunIdText} (attempt ${cpRunAttempt}) did not fail in an eligible recovery or downstream publish job.`
      );
    }
    for (const job of cpFailedCandidates) {
      if (job.status !== 'completed') {
        fail(
          `Job "${job.name}" is not completed in checkpoint run ${checkpointRunIdText} (attempt ${cpRunAttempt}).`
        );
      }
    }

    const cpArtifacts = await listPaginated(
      `${repoApi}/actions/runs/${checkpointRunIdText}/artifacts`,
      'artifacts',
      ctx
    );

    const checkpointMeta = await verifyNamedArtifact({
      artifacts: cpArtifacts,
      expectedName: `embedded-recovery-checkpoint-${releaseTag}`,
      runIdText: checkpointRunIdText,
      runAttempt: cpRunAttempt,
      runStartedWindow: cpStartedWindow,
      expectedHeadSha: cpRun.head_sha,
      repoApi,
      ctx,
      required: true,
      runLabel: 'Recovery checkpoint run',
    });
    const checkpointOciSlim = await verifyNamedArtifact({
      artifacts: cpArtifacts,
      expectedName: `embedded-recovery-oci-slim-${releaseTag}`,
      runIdText: checkpointRunIdText,
      runAttempt: cpRunAttempt,
      runStartedWindow: cpStartedWindow,
      expectedHeadSha: cpRun.head_sha,
      repoApi,
      ctx,
      required: true,
      runLabel: 'Recovery checkpoint run',
    });
    const checkpointOciFull = await verifyNamedArtifact({
      artifacts: cpArtifacts,
      expectedName: `embedded-recovery-oci-full-${releaseTag}`,
      runIdText: checkpointRunIdText,
      runAttempt: cpRunAttempt,
      runStartedWindow: cpStartedWindow,
      expectedHeadSha: cpRun.head_sha,
      repoApi,
      ctx,
      required: true,
      runLabel: 'Recovery checkpoint run',
    });

    if (checkpointRecord !== null) {
      verifyV2RecoveryCheckpointRecord(checkpointRecord, {
        releaseTag,
        releaseSha,
        failedRunId: runIdText,
        recoveryCheckpointRunId: checkpointRunIdText,
        checkpointRunAttempt: cpRunAttempt,
      });
    }

    allowFreshOciBuild = false;
    checkpointInfo = {
      checkpoint_run_id: checkpointRunIdText,
      checkpoint_run_attempt: cpRunAttempt,
      checkpoint_head_sha: cpRun.head_sha,
      checkpoint_artifact_id: checkpointMeta.id,
      checkpoint_oci_slim_artifact_id: checkpointOciSlim.id,
      checkpoint_oci_full_artifact_id: checkpointOciFull.id,
    };
  }

  return {
    repository,
    release_tag: releaseTag,
    release_sha: releaseSha,
    failed_run_id: runIdText,
    failed_run_attempt: runAttempt,
    run_attempt: runAttempt,
    inspect_job_conclusion: inspectConclusion,
    docker_job_conclusion: dockerConclusion,
    package_job_conclusion: packageConclusion,
    publish_job_conclusion: publishConclusion,
    update_index_job_conclusion: updateIndexConclusion,
    aliases_job_conclusion: aliasesConclusion,
    telegram_job_conclusion: telegramConclusion,
    release_assets_artifact_id: releaseAssets.id,
    embedded_candidate_artifact_id: embeddedCandidate?.id ?? '',
    embedded_oci_slim_artifact_id: embeddedOciSlim?.id ?? '',
    embedded_oci_full_artifact_id: embeddedOciFull?.id ?? '',
    release_bundle_artifact_id: v2ReleaseBundle?.id ?? '',
    has_embedded_oci_archives: Boolean(embeddedOciSlim && embeddedOciFull),
    allow_fresh_oci_build: allowFreshOciBuild,
    checkpoint_run_id: checkpointInfo?.checkpoint_run_id ?? '',
    checkpoint_run_attempt: checkpointInfo?.checkpoint_run_attempt ?? null,
    checkpoint_head_sha: checkpointInfo?.checkpoint_head_sha ?? '',
    checkpoint_artifact_id: checkpointInfo?.checkpoint_artifact_id ?? '',
    checkpoint_oci_slim_artifact_id: checkpointInfo?.checkpoint_oci_slim_artifact_id ?? '',
    checkpoint_oci_full_artifact_id: checkpointInfo?.checkpoint_oci_full_artifact_id ?? '',
    minimum_recovery_contract: MINIMUM_V2_RECOVERY_CONTRACT,
  };
}

function parseCliArgs(argv) {
  const opts = {
    repository: process.env.GITHUB_REPOSITORY || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-oci-archives') {
      opts.skipOciArchives = true;
      continue;
    }
    const next = argv[i + 1];
    if (arg === '--repo') {
      opts.repository = next;
      i++;
    } else if (arg === '--tag') {
      opts.releaseTag = next;
      i++;
    } else if (arg === '--sha') {
      opts.releaseSha = next;
      i++;
    } else if (arg === '--failed-run-id') {
      opts.failedRunId = next;
      i++;
    } else if (arg === '--artifact-id') {
      opts.pinnedArtifactId = next ?? '';
      i++;
    } else if (arg === '--recovery-checkpoint-run-id') {
      opts.recoveryCheckpointRunId = next ?? '';
      i++;
    } else if (arg === '--checkpoint-run-attempt') {
      opts.checkpointRunAttempt = next;
      i++;
    } else if (arg === '--verify-checkpoint-dir') {
      opts.verifyCheckpointDir = next;
      i++;
    } else if (arg === '--verify-release-assets-dir') {
      opts.verifyReleaseAssetsDir = next;
      i++;
    } else if (arg === '--verify-oci-archive') {
      opts.verifyOciArchive = next;
      i++;
    } else if (arg === '--role') {
      opts.role = next;
      i++;
    } else if (arg === '--evidence') {
      opts.evidencePath = next;
      i++;
    } else if (arg === '--pairing') {
      opts.pairingPath = next;
      i++;
    } else if (arg === '--api-base') {
      opts.apiBase = next;
      i++;
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  Promise.resolve()
    .then(async () => {
      if (opts.verifyReleaseAssetsDir) {
        if (!existsSync(opts.verifyReleaseAssetsDir)) {
          fail(`Missing release-assets directory: ${opts.verifyReleaseAssetsDir}`);
        }
        const collectFiles = (dir, prefix = '', depth = 0) => {
          const out = [];
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              if (depth === 0 && entry.name === 'native') {
                out.push(...collectFiles(path.join(dir, entry.name), rel, depth + 1));
                continue;
              }
              fail(
                `release-assets-${opts.releaseTag} contains unexpected directory "${rel}". ${MINIMUM_V2_RECOVERY_CONTRACT}`
              );
            }
            if (!entry.isFile()) {
              fail(
                `release-assets-${opts.releaseTag} contains non-file entry "${rel}". ${MINIMUM_V2_RECOVERY_CONTRACT}`
              );
            }
            out.push(rel);
          }
          return out;
        };
        const result = verifyV2ReleaseAssetsLayout(
          collectFiles(opts.verifyReleaseAssetsDir),
          opts.releaseTag
        );
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      if (opts.verifyCheckpointDir) {
        const result = verifyV2RecoveryCheckpoint({
          checkpointDir: opts.verifyCheckpointDir,
          releaseTag: opts.releaseTag,
          releaseSha: opts.releaseSha,
          failedRunId: opts.failedRunId,
          recoveryCheckpointRunId: opts.recoveryCheckpointRunId,
          checkpointRunAttempt: opts.checkpointRunAttempt,
          requireOciArchives: !opts.skipOciArchives,
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      if (opts.verifyOciArchive) {
        const evidence = JSON.parse(readFileSync(opts.evidencePath, 'utf8'));
        const pairing = JSON.parse(readFileSync(opts.pairingPath, 'utf8'));
        const result = verifyV2OciArchiveAgainstEvidence({
          ociPath: opts.verifyOciArchive,
          role: opts.role,
          evidence,
          pairing,
        });
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }
      const result = await verifyV2RecoverySource(opts);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    })
    .catch((err) => {
      process.stderr.write(`${err?.message ?? err}\n`);
      process.exit(1);
    });
}
