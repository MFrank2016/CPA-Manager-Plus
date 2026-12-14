#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { v2ReleaseLinePolicy } from './release-line-policy.mjs';

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const EXPECTED_WORKFLOW_PATH = '.github/workflows/release.yml';
const EXPECTED_WORKFLOW_NAME = 'Build and Release';
const MAX_API_PAGES = 5;

const fail = (message) => {
  throw new Error(message);
};

const apiGetJson = async (fetchImpl, url, token, label) => {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    fail(`${label} failed with HTTP ${response.status}.`);
  }
  return response.json();
};

const fetchPaginatedCollection = async (fetchImpl, baseUrl, token, key, label) => {
  const items = [];
  let expectedTotal = null;
  for (let page = 1; page <= MAX_API_PAGES; page += 1) {
    const separator = baseUrl.includes('?') ? '&' : '?';
    const data = await apiGetJson(
      fetchImpl,
      `${baseUrl}${separator}per_page=100&page=${page}`,
      token,
      label
    );
    const batch = Array.isArray(data?.[key]) ? data[key] : null;
    if (!batch) {
      fail(`${label} returned an invalid ${key} payload.`);
    }
    if (Number.isSafeInteger(data.total_count)) {
      expectedTotal = data.total_count;
    }
    items.push(...batch);
    if (batch.length < 100 || (expectedTotal !== null && items.length >= expectedTotal)) {
      break;
    }
  }
  if (expectedTotal !== null && items.length !== expectedTotal) {
    fail(`${label} exceeded bounded recovery pagination (${items.length}/${expectedTotal}).`);
  }
  return items;
};

const findUniqueJob = (jobs, predicate, label, { required = false } = {}) => {
  const matches = jobs.filter(predicate);
  if (matches.length > 1) {
    fail(`Failed release run contains duplicate "${label}" jobs.`);
  }
  if (required && matches.length === 0) {
    fail(`Failed release run is missing required "${label}" job.`);
  }
  return matches[0] ?? null;
};

const isUpdateIndexJob = (job) => {
  const name = String(job?.name ?? '');
  return (
    name === 'publish_update_index / publish' ||
    name === 'Publish verified update channels / publish' ||
    name.startsWith('publish_update_index / ')
  );
};

export async function verifyV2RecoverySource({
  apiBase = process.env.GITHUB_API_URL || 'https://api.github.com',
  repository = process.env.GITHUB_REPOSITORY || '',
  token = process.env.GITHUB_TOKEN || '',
  releaseTag,
  releaseSha,
  failedRunId,
  artifactId = '',
  fetchImpl = fetch,
} = {}) {
  const policy = v2ReleaseLinePolicy(releaseTag);
  if (policy.channel !== 'beta' || !policy.livePublishEnabled) {
    fail(`Live v2 recovery is only permitted for v2 Beta tags; received ${releaseTag}.`);
  }
  if (typeof releaseSha !== 'string' || !SHA40_RE.test(releaseSha)) {
    fail(`release_sha must be a 40-character lowercase hex commit SHA; received ${String(releaseSha)}.`);
  }
  const runIdText = String(failedRunId ?? '').trim();
  if (!POSITIVE_INT_RE.test(runIdText)) {
    fail('failed_run_id must be a positive decimal integer for live v2 recovery.');
  }
  const pinnedArtifactId = String(artifactId ?? '').trim();
  if (pinnedArtifactId && !POSITIVE_INT_RE.test(pinnedArtifactId)) {
    fail('artifact_id must be a positive decimal integer when provided.');
  }
  if (typeof repository !== 'string' || !REPO_RE.test(repository)) {
    fail(`Invalid GitHub repository identifier: ${String(repository)}.`);
  }
  if (typeof token !== 'string' || !token.trim()) {
    fail('GITHUB_TOKEN is required to verify failed source run provenance.');
  }

  const normalizedApiBase = String(apiBase).replace(/\/+$/, '');
  const repoApi = `${normalizedApiBase}/repos/${repository}`;

  const run = await apiGetJson(
    fetchImpl,
    `${repoApi}/actions/runs/${runIdText}`,
    token,
    'Failed source run lookup'
  );
  const runWorkflowId = String(run?.workflow_id ?? '');
  const runHeadBranch = run?.head_branch ?? '';
  if (
    String(run?.id ?? '') !== runIdText ||
    run?.path !== EXPECTED_WORKFLOW_PATH ||
    run?.name !== EXPECTED_WORKFLOW_NAME ||
    run?.event !== 'push' ||
    run?.status !== 'completed' ||
    run?.conclusion !== 'failure' ||
    run?.head_sha !== releaseSha ||
    (runHeadBranch !== '' && runHeadBranch !== releaseTag) ||
    !Number.isSafeInteger(run?.run_attempt) ||
    run.run_attempt < 1 ||
    !POSITIVE_INT_RE.test(runWorkflowId) ||
    run?.repository?.full_name !== repository ||
    run?.head_repository?.full_name !== repository
  ) {
    fail(
      'The supplied run is not a verified failed tagged Build and Release run for this release tag and commit.'
    );
  }

  const workflow = await apiGetJson(
    fetchImpl,
    `${repoApi}/actions/workflows/${runWorkflowId}`,
    token,
    'Failed source workflow lookup'
  );
  if (
    workflow?.path !== EXPECTED_WORKFLOW_PATH ||
    workflow?.name !== EXPECTED_WORKFLOW_NAME ||
    workflow?.state !== 'active'
  ) {
    fail('The source run is not bound to the active release workflow identity.');
  }

  const jobs = await fetchPaginatedCollection(
    fetchImpl,
    `${repoApi}/actions/runs/${runIdText}/jobs`,
    token,
    'jobs',
    'Failed source run job lookup'
  );

  const preflightJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Release preflight',
    'Release preflight',
    { required: true }
  );
  const buildJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Build release assets',
    'Build release assets',
    { required: true }
  );
  if (preflightJob.status !== 'completed' || preflightJob.conclusion !== 'success') {
    fail(
      `Failed source run did not complete Release preflight successfully (conclusion=${String(preflightJob.conclusion)}).`
    );
  }
  if (buildJob.status !== 'completed' || buildJob.conclusion !== 'success') {
    fail(
      `Failed source run did not produce verified Build release assets (conclusion=${String(buildJob.conclusion)}).`
    );
  }

  const inspectJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Inspect GitHub Release state',
    'Inspect GitHub Release state'
  );
  const dockerJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Build and publish Docker images',
    'Build and publish Docker images'
  );
  const packageJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Package v2 release assets',
    'Package v2 release assets'
  );
  const publishJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Publish GitHub Release',
    'Publish GitHub Release'
  );
  const updateIndexJob = findUniqueJob(jobs, isUpdateIndexJob, 'publish_update_index / publish');
  const aliasesJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Reconcile v2 Beta image aliases',
    'Reconcile v2 Beta image aliases'
  );
  const telegramJob = findUniqueJob(
    jobs,
    (job) => job?.name === 'Notify Telegram',
    'Notify Telegram'
  );

  const conclusionOf = (job) => (job ? String(job.conclusion ?? 'missing') : 'missing');
  const inspectConclusion = conclusionOf(inspectJob);
  const dockerConclusion = conclusionOf(dockerJob);
  const packageConclusion = conclusionOf(packageJob);
  const publishConclusion = conclusionOf(publishJob);
  const updateIndexConclusion = conclusionOf(updateIndexJob);
  const aliasesConclusion = conclusionOf(aliasesJob);
  const telegramConclusion = conclusionOf(telegramJob);

  const downstreamConclusions = [
    inspectConclusion,
    dockerConclusion,
    packageConclusion,
    publishConclusion,
    updateIndexConclusion,
    aliasesConclusion,
    telegramConclusion,
  ];
  if (!downstreamConclusions.includes('failure')) {
    fail(
      'Failed source run did not record a failed release-publication stage after Build release assets.'
    );
  }
  if (dockerConclusion === 'success' && inspectConclusion !== 'success') {
    fail('Inconsistent source run job state: Docker stage succeeded without Inspect GitHub Release state.');
  }
  if (packageConclusion === 'success' && dockerConclusion !== 'success') {
    fail('Inconsistent source run job state: Package stage succeeded without Docker publication stage.');
  }
  if (publishConclusion === 'success' && packageConclusion !== 'success') {
    fail('Inconsistent source run job state: Publish stage succeeded without Package v2 release assets.');
  }
  if (updateIndexConclusion === 'success' && publishConclusion !== 'success') {
    fail('Inconsistent source run job state: Update-index stage succeeded without Publish GitHub Release.');
  }
  if (aliasesConclusion === 'success' && updateIndexConclusion !== 'success') {
    fail('Inconsistent source run job state: Alias reconciliation succeeded without Update-index stage.');
  }

  const artifacts = await fetchPaginatedCollection(
    fetchImpl,
    `${repoApi}/actions/runs/${runIdText}/artifacts`,
    token,
    'artifacts',
    'Failed source run artifact lookup'
  );

  const verifyNamedArtifact = async (expectedName, { required, expectedId = '' }) => {
    const matches = artifacts.filter((artifact) => artifact?.name === expectedName);
    if (matches.length > 1) {
      fail(`Failed source run contains multiple "${expectedName}" artifacts.`);
    }
    if (matches.length === 0) {
      if (required) {
        fail(`Failed source run is missing required artifact "${expectedName}".`);
      }
      return null;
    }
    const listEntry = matches[0];
    const resolvedId = String(listEntry?.id ?? '');
    if (!POSITIVE_INT_RE.test(resolvedId)) {
      fail(`Artifact "${expectedName}" has an invalid id.`);
    }
    if (expectedId && resolvedId !== expectedId) {
      fail(
        `Supplied artifact_id ${expectedId} does not match failed run artifact "${expectedName}" (${resolvedId}).`
      );
    }
    const listSize = listEntry?.size_in_bytes;
    if (!Number.isSafeInteger(listSize) || listSize < 1) {
      fail(`Artifact "${expectedName}" has an invalid size.`);
    }

    const detail = await apiGetJson(
      fetchImpl,
      `${repoApi}/actions/artifacts/${resolvedId}`,
      token,
      `Exact artifact lookup (${expectedName})`
    );
    if (
      String(detail?.id ?? '') !== resolvedId ||
      detail?.name !== expectedName ||
      detail?.expired !== false ||
      detail?.size_in_bytes !== listSize ||
      String(detail?.workflow_run?.id ?? '') !== runIdText ||
      detail?.workflow_run?.head_sha !== releaseSha
    ) {
      fail(`Artifact "${expectedName}" (${resolvedId}) failed immutable provenance checks.`);
    }
    return {
      id: resolvedId,
      name: expectedName,
      size_in_bytes: listSize,
    };
  };

  const releaseAssets = await verifyNamedArtifact(`release-assets-${releaseTag}`, {
    required: true,
    expectedId: pinnedArtifactId,
  });
  const embeddedCandidate = await verifyNamedArtifact(`embedded-candidate-${releaseTag}`, {
    required: dockerConclusion === 'success',
  });
  const releaseBundle = await verifyNamedArtifact(`v2-release-bundle-${releaseTag}`, {
    required: packageConclusion === 'success',
  });

  const allowFreshOciBuild =
    dockerConclusion !== 'success' &&
    packageConclusion !== 'success' &&
    publishConclusion !== 'success';

  return {
    failed_run_id: runIdText,
    release_tag: releaseTag,
    release_sha: releaseSha,
    run_attempt: run.run_attempt,
    inspect_job_conclusion: inspectConclusion,
    docker_job_conclusion: dockerConclusion,
    package_job_conclusion: packageConclusion,
    publish_job_conclusion: publishConclusion,
    update_index_job_conclusion: updateIndexConclusion,
    aliases_job_conclusion: aliasesConclusion,
    telegram_job_conclusion: telegramConclusion,
    release_assets_artifact_id: releaseAssets.id,
    embedded_candidate_artifact_id: embeddedCandidate?.id ?? '',
    release_bundle_artifact_id: releaseBundle?.id ?? '',
    allow_fresh_oci_build: allowFreshOciBuild,
  };
}

const parseCliArgs = (argv) => {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      const value = argv[++index];
      if (value === undefined) fail(`Missing value for ${flag}`);
      return value;
    };
    switch (flag) {
      case '--tag':
        options.releaseTag = next();
        break;
      case '--sha':
        options.releaseSha = next();
        break;
      case '--failed-run-id':
        options.failedRunId = next();
        break;
      case '--artifact-id':
        options.artifactId = next();
        break;
      case '--repository':
        options.repository = next();
        break;
      case '--api-base':
        options.apiBase = next();
        break;
      default:
        fail(`Unknown argument: ${flag}`);
    }
  }
  return options;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const result = await verifyV2RecoverySource(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
