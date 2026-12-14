import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const compareVersions = (left, right) => {
  const parts = (value) => value.split('-')[0].split('.').map((part) => Number(part));
  const [major, minor, patch] = parts(left);
  const [otherMajor, otherMinor, otherPatch] = parts(right);
  return major - otherMajor || minor - otherMinor || patch - otherPatch;
};

const expectAtLeast = (version, floor, label) => {
  expect(version, `${label} must declare a pinned version`).toMatch(/^\d+\.\d+(?:\.\d+)?$/);
  expect(
    compareVersions(version, floor),
    `${label}: ${version} must be at least ${floor}`
  ).toBeGreaterThanOrEqual(0);
};

const workflowDir = path.join(repoRoot, '.github', 'workflows');
const readWorkflow = (name) => readFileSync(path.join(workflowDir, name), 'utf8');
const dependabotConfig = readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8');
const telegramScript = readFileSync(
  path.join(repoRoot, 'bin', 'release', 'send-telegram-release.sh'),
  'utf8'
);

const externalActions = (workflow) =>
  [...workflow.matchAll(/^\s*uses:\s*([^\s#]+)@([^\s#]+)/gm)]
    .map(([, action, ref]) => ({ action, ref }))
    .filter(({ action }) => !action.startsWith('./'));

const jobBlock = (workflow, jobName) => {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) throw new Error(`Missing workflow job: ${jobName}`);
  const relativeEnd = lines.slice(start + 1).findIndex((line) => /^  \S/.test(line));
  const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;
  return lines.slice(start + 1, end).join('\n');
};

const stepBlock = (job, stepName) => {
  const lines = job.split('\n');
  const start = lines.findIndex((line) => line === `      - name: ${stepName}`);
  if (start === -1) throw new Error(`Missing workflow step: ${stepName}`);
  const relativeEnd = lines.slice(start + 1).findIndex((line) => /^      - /.test(line));
  const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;
  return lines.slice(start, end).join('\n');
};

describe('GitHub Actions workflow integrity', () => {
  it('pins every external action to a full commit SHA', () => {
    const workflowFiles = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
    const actions = workflowFiles.flatMap((file) => externalActions(readWorkflow(file)));

    expect(actions.length).toBeGreaterThan(0);
    for (const { action, ref } of actions) {
      expect(ref, `${action} must be pinned to a 40-character commit SHA`).toMatch(
        /^[0-9a-f]{40}$/
      );
    }
  });

  it('retargets non-dev pull requests without executing contributor code', () => {
    const workflow = readWorkflow('main-promotion.yml');
    const targetJob = jobBlock(workflow, 'retarget');

    expect(workflow).toContain('pull_request_target:');
    expect(workflow).toContain('branches-ignore:');
    expect(workflow).toContain("github.event.pull_request.base.ref != 'dev'");
    expect(workflow).toContain(
      'github.event.pull_request.head.repo.full_name != github.repository'
    );
    expect(targetJob).toContain('PR_TARGET_APP_ID');
    expect(targetJob).toContain('PR_TARGET_PRIVATE_KEY');
    expect(targetJob).toContain('permission-pull-requests: write');
    expect(targetJob).toContain('github.rest.pulls.update');
    expect(targetJob).toContain('base: "dev"');
    expect(targetJob).not.toContain('actions/checkout@');
    expect(targetJob).not.toContain('github.event.pull_request.head.sha');
  });

  it('keeps the main promotion check on the pull request merge commit', () => {
    const workflow = readWorkflow('main-promotion.yml');
    const promotionJob = jobBlock(workflow, 'verify-source');

    expect(workflow).toContain('pull_request:');
    expect(workflow).toContain('- main');
    expect(promotionJob).toContain('name: Verify dev promotion source');
    expect(promotionJob).toContain("if: github.event_name == 'pull_request'");
    expect(promotionJob).toContain('HEAD_REPOSITORY');
    expect(promotionJob).toContain('HEAD_REF');
    expect(promotionJob).toContain('main accepts promotions only from');
  });

  it('reruns pull request checks after an automated base change', () => {
    const workflow = readWorkflow('pr-check.yml');
    const trigger = workflow.slice(0, workflow.indexOf('\npermissions:'));

    expect(trigger).toContain('pull_request:');
    expect(trigger).toContain('types:');
    expect(trigger).toContain('- edited');
  });

  it('keeps Required checks free of the removed Docs job', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const workflowText = readWorkflow('pr-check.yml');

    // Docs moved to cpamp-hq/docs: this repository no longer builds them, so
    // neither the workflow nor the classification may schedule a Docs job.
    expect(workflow.jobs.docs).toBeUndefined();
    expect(workflowText).not.toContain('npm run docs:build');
    expect(workflowText).not.toContain('needs.docs.result');
  });

  it('always calls the security workflow and waits for it in Required checks', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const security = parseYaml(readWorkflow('security.yml'));

    expect(workflow.jobs.security.uses).toBe('./.github/workflows/security.yml');
    expect(workflow.jobs.security.if).toBeUndefined();
    expect(workflow.jobs.security['continue-on-error']).toBeUndefined();
    expect(workflow.jobs.required.needs).toContain('security');
    expect(workflow.jobs.required.if).toBe('always()');
    expect(security.on).toHaveProperty('workflow_call');
    expect(security.on).toHaveProperty('schedule');
    expect(security.on).toHaveProperty('workflow_dispatch');
  });

  it.each(['success', 'failure', 'cancelled', 'skipped', '', undefined])(
    'only passes Required checks when Dependency Security succeeds (%s)',
    (securityResult) => {
      const workflow = parseYaml(readWorkflow('pr-check.yml'));
      const step = workflow.jobs.required.steps.find(
        (candidate) => candidate.name === 'Verify applicable checks'
      );
      expect(step.env.SECURITY_RESULT).toBe('${{ needs.security.result }}');
      const env = {
        ...process.env,
        ...Object.fromEntries(Object.keys(step.env).map((key) => [key, 'skipped'])),
      };
      if (securityResult === undefined) delete env.SECURITY_RESULT;
      else env.SECURITY_RESULT = securityResult;

      const result = spawnSync('bash', ['-c', step.run], { env, encoding: 'utf8' });
      expect(result.error).toBeUndefined();
      if (securityResult === 'success') expect(result.status, result.stderr).toBe(0);
      else expect(result.status).not.toBe(0);
    }
  );

  it('scans every Go module for the six shipped target platforms', () => {
    const security = parseYaml(readWorkflow('security.yml'));
    const goJob = security.jobs.go;
    const npmJob = security.jobs.npm;

    // v2 ships linux/amd64 + linux/arm64 images, darwin/amd64 + darwin/arm64
    // native archives and windows/amd64 native and portability builds, so the
    // standard-library audit keeps the complete six-target matrix.
    expect(goJob.strategy.matrix.goos).toEqual(['linux', 'darwin', 'windows']);
    expect(goJob.strategy.matrix.goarch).toEqual(['amd64', 'arm64']);
    expect(goJob.steps.find((step) => step.name === 'Setup Go').with).toEqual({
      'go-version-file': 'apps/manager-server/go.mod',
      'cache-dependency-path':
        'apps/manager-server/go.sum\napps/ingress/go.mod\napps/runtime-supervisor/go.sum\n',
    });
    const scan = goJob.steps.find((step) => step.name === 'Scan application dependencies');
    expect(scan.env.GOOS).toBe('${{ matrix.goos }}');
    expect(scan.env.GOARCH).toBe('${{ matrix.goarch }}');
    expect(scan.env.CGO_ENABLED).toBe('0');

    const npmAudit = npmJob.steps.find(
      (step) => step.name === 'Audit all workspace dependencies'
    );
    expect(npmAudit.run).toBe('npm audit --package-lock-only --ignore-scripts');
    expectAtLeast(
      npmJob.steps.find((step) => step.name === 'Setup Node.js').with['node-version'],
      '22.23.4',
      'security.yml npm node-version'
    );
  });

  it('scans every Go module and fails the Go audit when any module reports a finding', () => {
    const security = parseYaml(readWorkflow('security.yml'));
    const scan = security.jobs.go.steps.find(
      (step) => step.name === 'Scan application dependencies'
    );
    const stubDir = mkdtempSync(path.join(tmpdir(), 'govulncheck-stub-'));
    const logFile = path.join(stubDir, 'invocations.log');
    writeFileSync(
      path.join(stubDir, 'govulncheck'),
      [
        '#!/bin/sh',
        'set -eu',
        'echo "$PWD" >> "$GOVULNCHECK_LOG"',
        'if [ -n "$GOVULNCHECK_FAIL_SUFFIX" ]; then',
        '  case "$PWD" in',
        '    *"$GOVULNCHECK_FAIL_SUFFIX") echo "Vulnerability found" >&2; exit 3;;',
        '  esac',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );

    const runScan = (failSuffix) => {
      rmSync(logFile, { force: true });
      const result = spawnSync('bash', ['-c', scan.run], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${stubDir}:${process.env.PATH}`,
          GOVULNCHECK_LOG: logFile,
          GOVULNCHECK_FAIL_SUFFIX: failSuffix,
          GOOS: 'linux',
          GOARCH: 'amd64',
          CGO_ENABLED: '0',
        },
      });
      return {
        ...result,
        scanned: existsSync(logFile)
          ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
          : [],
      };
    };

    try {
      const passing = runScan('');
      expect(passing.error).toBeUndefined();
      expect(passing.status, passing.stderr).toBe(0);
      expect(passing.scanned.map((dir) => path.relative(repoRoot, dir))).toEqual([
        'apps/manager-server',
        'apps/ingress',
        'apps/runtime-supervisor',
      ]);

      const failing = runScan('apps/ingress');
      expect(failing.status).not.toBe(0);
      expect(failing.scanned.map((dir) => path.relative(repoRoot, dir))).toEqual([
        'apps/manager-server',
        'apps/ingress',
      ]);
    } finally {
      rmSync(stubDir, { recursive: true, force: true });
    }
  });

  it('pins the Go and Node security baselines in manifests, images and CI', () => {
    const workflows = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));
    const readRepoFile = (relative) => readFileSync(path.join(repoRoot, relative), 'utf8');
    const goDirective = (module) =>
      readRepoFile(`apps/${module}/go.mod`).match(/^go (\d+\.\d+\.\d+)$/m)?.[1];

    const goVersions = {};
    for (const module of ['manager-server', 'ingress', 'runtime-supervisor']) {
      goVersions[module] = goDirective(module);
      expectAtLeast(goVersions[module], '1.26.12', `apps/${module}/go.mod go directive`);
    }
    // The toolchain must not fork: setup-go reads the manifest, the images bake
    // the Dockerfile version, so all three manifests and all three build stages
    // have to agree exactly (the floors above only stop downgrades).
    expect(new Set(Object.values(goVersions)).size, JSON.stringify(goVersions)).toBe(1);
    for (const module of ['manager-server', 'runtime-supervisor']) {
      const requirement = readRepoFile(`apps/${module}/go.mod`).match(
        /golang\.org\/x\/sys v(\d+\.\d+\.\d+)/
      );
      expect(requirement, `${module} must require golang.org/x/sys`).toBeTruthy();
      expectAtLeast(requirement[1], '0.44.0', `${module} golang.org/x/sys`);
    }

    expectAtLeast(readRepoFile('.nvmrc').trim(), '24.22.1', '.nvmrc');
    const dockerfileText = readRepoFile('Dockerfile');
    expectAtLeast(
      dockerfileText.match(/node:(\d+\.\d+\.\d+)-alpine/)?.[1],
      '22.23.4',
      'Dockerfile node base'
    );
    expect(dockerfileText, 'Dockerfile').not.toContain('golang:1.24');
    expect(dockerfileText, 'Dockerfile').not.toMatch(/node:\d+-alpine/);

    const imageGoMatches = [...dockerfileText.matchAll(/golang:(\d+\.\d+\.\d+)-alpine/g)].map(
      (match) => match[1]
    );
    expect(imageGoMatches.length).toBeGreaterThanOrEqual(3);
    for (const version of imageGoMatches) {
      expectAtLeast(version, '1.26.12', 'Dockerfile golang base');
    }
    expect(new Set(imageGoMatches).size, JSON.stringify(imageGoMatches)).toBe(1);
    expect(
      imageGoMatches[0],
      'build images must match the module Go directive'
    ).toBe(Object.values(goVersions)[0]);

    for (const file of workflows) {
      const text = readWorkflow(file);
      for (const match of text.matchAll(/(?:node|go)-version:\s*'([^']+)'/g)) {
        // An unpinned major such as '24' or '22' would silently float the
        // toolchain, so every pin has to carry a patch version.
        expect(match[1], `${file} ${match[0]}`).toMatch(/^\d+\.\d+\.\d+$/);
      }
      for (const match of text.matchAll(/^\s*GO_VERSION:\s*'([^']+)'/gm)) {
        expectAtLeast(match[1], '1.26.12', `${file} GO_VERSION`);
      }
      for (const match of text.matchAll(/^\s*NODE_VERSION:\s*'([^']+)'/gm)) {
        expectAtLeast(match[1], '22.23.4', `${file} NODE_VERSION`);
      }
    }
  });

  it('installs the Go toolchain before any job runs the Go-dependent repo tests', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const repoTestStep = /^npm run test(?::repo)?$/m;
    let checkedJobs = 0;

    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (!Array.isArray(job.steps)) continue;
      const testIndex = job.steps.findIndex((step) => repoTestStep.test(step.run ?? ''));
      if (testIndex < 0) continue;
      checkedJobs += 1;
      const setupIndex = job.steps.findIndex((step) => /^actions\/setup-go@/.test(step.uses ?? ''));
      expect(setupIndex, `${name} must install Go`).toBeGreaterThanOrEqual(0);
      expect(setupIndex, `${name} must install Go before ${job.steps[testIndex].name}`).toBeLessThan(
        testIndex
      );
      // The repo tests read the module manifests through `go mod edit -json`, so
      // the setup has to be driven by a manifest rather than a floating major.
      expect(job.steps[setupIndex].with['go-version-file']).toMatch(/^apps\/.*\/go\.mod$/);
      for (const [index, step] of job.steps.entries()) {
        if (!/^go\s/.test((step.run ?? '').trim())) continue;
        expect(index, `${name} ${step.name} runs go`).toBeGreaterThan(setupIndex);
      }
    }

    expect(checkedJobs).toBeGreaterThan(0);
  });

  it('runs the design token check in Frontend after npm ci and Lint and before Test', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const steps = workflow.jobs.frontend.steps;
    const installIndex = steps.findIndex(
      (step) => step.name === 'Install dependencies' && step.run === 'npm ci'
    );
    const lintIndex = steps.findIndex(
      (step) => step.name === 'Lint' && step.run === 'npm run lint'
    );
    const checkTokensIndex = steps.findIndex((step) => step.name === 'Check design tokens');
    const testIndex = steps.findIndex(
      (step) => step.name === 'Test' && step.run === 'npm run test'
    );

    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(lintIndex).toBeGreaterThan(installIndex);
    expect(checkTokensIndex).toBeGreaterThan(lintIndex);
    expect(steps[checkTokensIndex].run).toBe('npm run check:design-tokens');
    expect(testIndex).toBeGreaterThan(checkTokensIndex);
  });

  it('locks the dependency versions that close the known advisories', () => {
    const lock = JSON.parse(readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    const locked = (name) => lock.packages[`node_modules/${name}`]?.version;
    const atLeast = (name, minimum) => {
      const version = locked(name);
      expect(version, name).toBeTruthy();
      const [major, minor, patch] = version.split('.').map(Number);
      const [minMajor, minMinor, minPatch] = minimum.split('.').map(Number);
      expect(
        major - minMajor || minor - minMinor || patch - minPatch,
        `${name}@${version} must be at least ${minimum}`
      ).toBeGreaterThanOrEqual(0);
    };

    // zod < 4.6.6 exhausts memory while validating oversized arrays
    // (GHSA-mrhx-c7xc-m3w5). It is a dev-only peer of eslint-plugin-react-hooks,
    // but the workspace audit gates every PR, so the lock must stay above it.
    atLeast('zod', '4.6.6');
    // The runtime and build stack the workspace audit covers.
    atLeast('axios', '1.20.0');
    // GHSA-2rq8-3rm6-2w8f & GHSA-qhgm-jj2j-75wj (react-router / react-router-dom <= 7.18.4)
    // and GHSA-ghv9-86vm-4v8m (cross-spawn <= 7.0.6).
    atLeast('cross-spawn', '7.1.2');
    atLeast('react-router', '7.18.7');
    atLeast('react-router-dom', '7.18.7');
    atLeast('vite', '8.1.6');
    atLeast('vite-plugin-singlefile', '2.3.4');
    atLeast('vitest', '4.1.12');

    // Advisories published after v1.14.10: follow-redirects inbound-header leak
    // (GHSA-mrwp-f3q8-3g9p, patched 1.16.2). The docs site that carried the
    // VitePress build Vite copy (GHSA-8g5g-mxqh-grgj) moved to cpamp-hq/docs,
    // so it is no longer part of this workspace lock.
    atLeast('follow-redirects', '1.16.2');
    expect(locked('vitepress')).toBeUndefined();

    // GHSA-g3hv-75wg-m249, GHSA-cf2h-pxjq-68xw, and GHSA-c859-jr93-m5j4
    // (minimatch 7.4.0 - 11.0.7) are closed inside the typescript-eslint path;
    // eslint's own minimatch 3 line, which filelist, jake and ejs still need,
    // must stay untouched.
    expectAtLeast(
      lock.packages['node_modules/@typescript-eslint/typescript-estree/node_modules/minimatch']
        ?.version,
      '11.0.10',
      'typescript-estree minimatch'
    );
    expect(locked('minimatch')).toMatch(/^3\./);

  });

  it('runs Supervisor verification through classification and the required-check aggregate', () => {
    const workflow = readWorkflow('pr-check.yml');
    const scopeJob = jobBlock(workflow, 'changes');
    const supervisorJob = jobBlock(workflow, 'runtime-supervisor');
    const supervisorWindowsJob = jobBlock(workflow, 'runtime-supervisor-windows');
    const requiredJob = jobBlock(workflow, 'required');

    expect(scopeJob).toContain(
      'runtime_supervisor: ${{ steps.classify.outputs.runtime_supervisor }}'
    );
    expect(supervisorJob).toContain("if: needs.changes.outputs.runtime_supervisor == 'true'");
    expect(supervisorJob).toContain('working-directory: apps/runtime-supervisor');
    expect(supervisorJob).toContain('cache-dependency-path: apps/runtime-supervisor/go.mod');
    expect(supervisorJob).toContain('run: go test ./...');
    expect(supervisorJob).toContain('name: Test deterministic Runtime prepare and staging');
    for (const testName of [
      'TestSourceResolvesOnlyExactOfficialReleaseAsset',
      'TestSourceBoundsMetadataAndArchiveAndVerifiesDigest',
      'TestStoreStagesOnlyExactExecutableWithExactIdentity',
      'TestStoreReusesOnlyVerifiedImmutableFinalStageAcrossReopen',
    ]) {
      expect(supervisorJob).toContain(testName);
    }
    expect(supervisorJob).toContain('run: go vet ./...');
    for (const target of ['linux/amd64', 'linux/arm64', 'windows/amd64']) {
      expect(supervisorJob).toContain(target);
    }
    expect(supervisorJob).toContain('CGO_ENABLED=0');
    expect(supervisorJob).toContain('go build -trimpath');
    expect(supervisorJob).toContain(
      'run: go test ./bin/ci/runtime-boundary/main.go ./bin/ci/runtime-boundary/main_test.go'
    );
    expect(supervisorJob).toContain('run: go run ./bin/ci/runtime-boundary/main.go');
    expect(supervisorWindowsJob).toContain('name: Runtime Supervisor (Windows)');
    expect(supervisorWindowsJob).toContain(
      "if: needs.changes.outputs.runtime_supervisor == 'true'"
    );
    expect(supervisorWindowsJob).toContain('runs-on: windows-latest');
    expect(supervisorWindowsJob).toContain('working-directory: apps/runtime-supervisor');
    expect(supervisorWindowsJob).toContain(
      "go test ./internal/selection -run '^TestSelectionStoreAcceptsPlatformNativeDirectoryPermissions$' -count=1"
    );
    expect(requiredJob).toContain('- runtime-supervisor');
    expect(requiredJob).toContain('- runtime-supervisor-windows');
    expect(requiredJob).toContain(
      "RUNTIME_SUPERVISOR_RESULT: ${{ needs['runtime-supervisor'].result }}"
    );
    expect(requiredJob).toContain(
      "RUNTIME_SUPERVISOR_WINDOWS_RESULT: ${{ needs['runtime-supervisor-windows'].result }}"
    );
    expect(requiredJob).toContain('"Runtime Supervisor:${RUNTIME_SUPERVISOR_RESULT}"');
    expect(requiredJob).toContain(
      '"Runtime Supervisor (Windows):${RUNTIME_SUPERVISOR_WINDOWS_RESULT}"'
    );
  });

  it('runs default CPA v8 Compose and Runtime lifecycle E2E checks in order', () => {
    const dockerJob = jobBlock(readWorkflow('pr-check.yml'), 'docker-build');
    const lifecycleCondition = "if: needs.changes.outputs.runtime_lifecycle == 'true'";
    const lifecycleSteps = dockerJob
      .split(/^      - name: /m)
      .slice(1)
      .filter((step) => step.includes(lifecycleCondition));

    expect(lifecycleSteps.map((step) => step.split('\n')[0])).toEqual([
      'Build native smoke images',
      'Run normal default CPA v8 Compose smoke',
      'Run slim runtime CPA acquisition smoke',
      'Run signed-slot self-update and rollback smoke',
      'Reject unsupported CPA v8 architecture without fallback',
      'Run single-public-port Runtime smoke',
      'Run Runtime failure-behavior E2E',
      'Run Runtime activation and rollback E2E',
      'Run Runtime secret and state segmentation E2E',
      'Run Runtime Phase1 exit E2E',
    ]);
    expect(lifecycleSteps[0]).toContain('run: docker compose build');
    expect(lifecycleSteps[1]).toContain('python3 bin/ci/runtime-v8-default-smoke.py');
    expect(lifecycleSteps[2]).toContain('python3 bin/ci/runtime-slim-acquire-smoke.py');
    expect(lifecycleSteps[3]).toContain('python3 bin/ci/runtime-slot-self-update-smoke.py');
    expect(lifecycleSteps[4]).toContain('--platform linux/riscv64 --target cpa-v8-download');
    // The refusal must still exercise the architecture check, so the build
    // carries valid identity instead of failing the early identity guard.
    expect(lifecycleSteps[4]).toContain('--build-arg VERSION=ci');
    expect(lifecycleSteps[4]).toContain('--build-arg SOURCE_COMMIT=${{ github.sha }}');
    expect(lifecycleSteps[4]).toContain(
      'unsupported official CPA v8 target: linux/riscv64 (no v7 fallback)'
    );
    const focusedSmoke = dockerJob.indexOf('run: bin/ci/runtime12-docker-smoke.sh');
    const failureE2E = dockerJob.indexOf('run: bin/ci/runtime14-failure-e2e.sh');
    const activationE2E = dockerJob.indexOf('run: bin/ci/runtime17-activation-e2e.sh');
    const segmentationE2E = dockerJob.indexOf('run: bin/ci/runtime18-secret-state-e2e.sh');
    const exitE2E = dockerJob.indexOf('run: bin/ci/runtime19-phase1-exit-e2e.sh');

    expect(focusedSmoke).toBeGreaterThan(-1);
    expect(failureE2E).toBeGreaterThan(focusedSmoke);
    expect(activationE2E).toBeGreaterThan(failureE2E);
    expect(segmentationE2E).toBeGreaterThan(activationE2E);
    expect(exitE2E).toBeGreaterThan(segmentationE2E);
    expect(dockerJob).toContain("CPAMP_RUNTIME14_PORT: '18317'");
    expect(dockerJob).toContain("CPAMP_RUNTIME14_SKIP_BUILD: 'true'");
    expect(dockerJob).toContain("CPAMP_RUNTIME17_PORT: '18317'");
    expect(dockerJob).toContain("CPAMP_RUNTIME17_SKIP_BUILD: 'true'");
    expect(dockerJob).toContain("CPAMP_RUNTIME18_PORT: '18317'");
    expect(dockerJob).toContain("CPAMP_RUNTIME18_SKIP_BUILD: 'true'");
    expect(dockerJob).toContain("CPAMP_RUNTIME19_PORT: '18317'");
    expect(dockerJob).toContain("CPAMP_RUNTIME19_SKIP_BUILD: 'true'");
    expect(dockerJob).not.toContain('continue-on-error');
    expect(
      existsSync(path.join(repoRoot, 'bin', 'ci', 'runtime19-phase1-exit-e2e.sh'))
    ).toBe(true);
  });

  it('passes fail-closed image identity to every Docker build caller', () => {
    const imageDockerfiles = ['Dockerfile'];
    const mergeCommit = '${{ github.sha }}';
    const readYaml = (relative) => parseYaml(readFileSync(path.join(repoRoot, relative), 'utf8'));
    const stepsOf = (parsed) => Object.values(parsed.jobs).flatMap((job) => job.steps ?? []);
    const imageBuilds = (parsed) =>
      stepsOf(parsed).filter((step) => step.with && imageDockerfiles.includes(step.with.file));

    // PR images compile the checked-out merge commit, so the stamp must be
    // github.sha: the PR head SHA names different bytes when the base moved.
    const pullRequest = readYaml('.github/workflows/pr-check.yml');
    const dockerBuilds = imageBuilds(pullRequest);
    expect(dockerBuilds.map((step) => [step.with.file, step.with.target])).toEqual([
      ['Dockerfile', 'slim'],
      ['Dockerfile', 'slim'],
      ['Dockerfile', 'full'],
    ]);
    for (const step of dockerBuilds) {
      expect(step.with['build-args'], step.name).toContain('VERSION=ci');
      expect(step.with['build-args'], step.name).toContain(`SOURCE_COMMIT=${mergeCommit}`);
    }

    const composeSteps = stepsOf(pullRequest).filter(
      (step) =>
        typeof step.run === 'string' &&
        step.run.includes('docker compose') &&
        /\bbuild\b/.test(step.run)
    );
    expect(composeSteps.length).toBeGreaterThan(0);
    for (const step of composeSteps) {
      expect(step.env?.VERSION, step.name).toBe('ci');
      expect(step.env?.SOURCE_COMMIT, step.name).toBe(mergeCommit);
    }

    // Release images are built from the tagged commit and must carry the exact
    // expected expressions; a truncated or emptied value must not pass.
    const expectedIdentity = {
      '.github/workflows/release.yml': {
        VERSION: '${{ env.RELEASE_TAG }}',
        SOURCE_COMMIT: '${{ github.sha }}',
      },
      '.github/workflows/release-publish-recovery.yml': {
        VERSION: '${{ env.RELEASE_TAG }}',
        SOURCE_COMMIT: '${{ env.RELEASE_SHA }}',
      },
    };
    const identityLines = (args) =>
      String(args ?? '')
        .trim()
        .split('\n')
        .map((line) => line.trim());
    const hasExactIdentity = (args, expected) => {
      const lines = identityLines(args);
      return (
        lines.length === 2 &&
        lines[0] === `VERSION=${expected.VERSION}` &&
        lines[1] === `SOURCE_COMMIT=${expected.SOURCE_COMMIT}`
      );
    };
    for (const [file, expected] of Object.entries(expectedIdentity)) {
      const releaseBuilds = imageBuilds(readYaml(file));
      expect(releaseBuilds.length, file).toBeGreaterThan(0);
      for (const step of releaseBuilds) {
        expect(identityLines(step.with['build-args']), `${file}: ${step.name}`).toEqual([
          `VERSION=${expected.VERSION}`,
          `SOURCE_COMMIT=${expected.SOURCE_COMMIT}`,
        ]);
        expect(hasExactIdentity(step.with['build-args'], expected), `${file}: ${step.name}`).toBe(
          true
        );
      }
      const exact = `VERSION=${expected.VERSION}\nSOURCE_COMMIT=${expected.SOURCE_COMMIT}`;
      expect(hasExactIdentity(exact, expected), file).toBe(true);
      // Mutating or emptying either expression must fail the exact check.
      expect(hasExactIdentity(`VERSION=\nSOURCE_COMMIT=${expected.SOURCE_COMMIT}`, expected), file).toBe(
        false
      );
      expect(hasExactIdentity(`VERSION=${expected.VERSION}\nSOURCE_COMMIT=`, expected), file).toBe(
        false
      );
      expect(hasExactIdentity(`SOURCE_COMMIT=${expected.SOURCE_COMMIT}`, expected), file).toBe(false);
      expect(hasExactIdentity(`VERSION=${expected.VERSION}`, expected), file).toBe(false);
    }

    // Every buildable Compose service forwards both args. The empty
    // SOURCE_COMMIT default keeps local builds fail-closed.
    for (const file of ['docker-compose.yml', 'docker-compose.manager.yml']) {
      const services = readYaml(file).services;
      const buildable = Object.entries(services).filter(([, service]) => service.build);
      expect(buildable.length, file).toBeGreaterThan(0);
      for (const [name, service] of buildable) {
        expect(imageDockerfiles, `${file}: ${name}`).toContain(service.build.dockerfile);
        expect(service.build.args?.VERSION, `${file}: ${name}`).toBe('${VERSION:-dev}');
        expect(service.build.args?.SOURCE_COMMIT, `${file}: ${name}`).toBe('${SOURCE_COMMIT:-}');
      }
    }

    // The local CI scripts derive the same identity from the checkout itself.
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })
      .stdout.trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    const quotedRoot = JSON.stringify(repoRoot);
    for (const script of [
      'runtime12-docker-smoke.sh',
      'runtime14-failure-e2e.sh',
      'runtime17-activation-e2e.sh',
      'runtime18-secret-state-e2e.sh',
      'runtime19-phase1-exit-e2e.sh',
    ]) {
      const lines = readFileSync(path.join(repoRoot, 'bin', 'ci', script), 'utf8').split('\n');
      const lastExport = lines.map((line) => line.startsWith('export SOURCE_COMMIT=')).lastIndexOf(true);
      expect(lastExport, script).toBeGreaterThan(0);
      const header = lines
        .slice(0, lastExport + 1)
        // `bash -c` leaves BASH_SOURCE empty, so pin the worktree root instead.
        .map((line) => (line.startsWith('repo_root=') ? `repo_root=${quotedRoot}` : line))
        .join('\n');
      const result = spawnSync(
        'bash',
        ['-c', `${header}\nprintf '%s\\n%s' "$VERSION" "$SOURCE_COMMIT"`],
        { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, VERSION: '', SOURCE_COMMIT: '' } }
      );
      expect(result.status, `${script}: ${result.stderr}`).toBe(0);
      const [version, commit] = result.stdout.split('\n');
      expect(version, script).toMatch(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/);
      expect(version.toLowerCase(), script).not.toBe('unknown');
      expect(commit, script).toBe(head);
    }
  });

  it('keeps Manager Runtime race, vet, and Windows portability gates', () => {
    const workflow = readWorkflow('pr-check.yml');
    const managerJob = jobBlock(workflow, 'manager-server');
    const windowsJob = jobBlock(workflow, 'manager-server-windows-sqlite');

    expect(managerJob).toContain(
      'go test -race ./internal/service/cpaupdate ./internal/service/runtime ./internal/repository/setting ./internal/service/bootstrap'
    );
    expect(managerJob).toContain("if: needs.changes.outputs.manager_runtime == 'true'");
    expect(managerJob).not.toContain("if: needs.changes.outputs.runtime_lifecycle == 'true'");
    expect(managerJob).toContain('run: go vet ./...');
    expect(windowsJob).toContain(
      'go test ./internal/service/runtime ./internal/repository/setting ./internal/service/bootstrap'
    );
    expect(windowsJob).toContain("needs.changes.outputs.manager_runtime == 'true'");
    expect(windowsJob).not.toContain("needs.changes.outputs.runtime_lifecycle == 'true'");
    expect(windowsJob).toContain('run: go build ./cmd/cpa-manager-plus');
  });

  it('keeps bundle and Windows preflight validation as conditional required gates', () => {
    const workflow = readWorkflow('pr-check.yml');
    const scopeJob = jobBlock(workflow, 'changes');
    const bundleJob = jobBlock(workflow, 'manager-bundle-race');
    const windowsJob = jobBlock(workflow, 'manager-server-windows-sqlite');

    for (const output of ['windows_preflight', 'bundle_boundary', 'manager_runtime', 'runtime_lifecycle']) {
      expect(scopeJob).toContain(`${output}: \${{ steps.classify.outputs.${output} }}`);
    }

    // The maintenancebundle race gate is sharded; the planner assigns its
    // tests, and the small companion packages stay in a separate invocation so
    // the shard's `-run` filter cannot silence them.
    expect(bundleJob).toContain("needs.changes.outputs.bundle_boundary == 'true'");
    expect(bundleJob).toContain('go test -race -count=1 -timeout 20m -json -run');
    expect(bundleJob).toContain('--pkg ./internal/service/maintenancebundle');
    expect(bundleJob).toContain('--race');
    expect(bundleJob).toContain('--shards 4');
    expect(bundleJob).toContain(
      'go test -race -count=1 -timeout 20m -json ./internal/command/managerdatabundle ./internal/processlock'
    );
    expect(windowsJob).toContain("needs.changes.outputs.windows_preflight == 'true'");
    expect(windowsJob).toContain("needs.changes.outputs.bundle_boundary == 'true'");
    expect(windowsJob).toContain(
      'go test -count=1 -timeout 20m -json ./internal/service/maintenancebundle ./internal/command/managerdatabundle'
    );
    expect(windowsJob).toContain('./internal/command/cpaexport');
  });

  it('shards the Manager Server race gates without dropping coverage', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const freshJob = workflow.jobs['manager-fresh-race'];
    const bundleJob = workflow.jobs['manager-bundle-race'];

    // Both race gates fan out over the same four shards their planner is told
    // about; a mismatch would leave tests unassigned.
    for (const [jobName, job] of [
      ['manager-fresh-race', freshJob],
      ['manager-bundle-race', bundleJob],
    ]) {
      expect(job, jobName).toBeDefined();
      expect(job.needs, jobName).toEqual('changes');
      expect(job.strategy, jobName).toEqual({
        'fail-fast': false,
        matrix: { shard: [0, 1, 2, 3] },
      });
      const plan = job.steps.find((step) => /plan/i.test(step.name));
      expect(plan.run, jobName).toContain('--shards 4');
      expect(plan.run, jobName).toContain('${{ matrix.shard }}');
      const run = job.steps.find((step) => /json -run/.test(step.run ?? ''));
      expect(run.run, jobName).toContain('bin/ci/go-test-shard.mjs verify');
      expect(job.steps.some((step) => step.if === 'always()'), jobName).toBe(true);
    }

    expect(freshJob.if).toBe("needs.changes.outputs.manager_server == 'true'");
    expect(bundleJob.if).toBe(
      "needs.changes.outputs.manager_server == 'true' && needs.changes.outputs.bundle_boundary == 'true'"
    );

    // The packages outside the sharded command must run on exactly one shard,
    // in an invocation without `-run`: that filter is global to every named
    // package, so mixing them in would select nothing.
    for (const [jobName, job, marker] of [
      ['manager-fresh-race', freshJob, './cmd/cpa-manager-plus'],
      ['manager-bundle-race', bundleJob, './internal/service/maintenancebundle'],
    ]) {
      const support = job.steps.filter(
        (step) => step.if === 'matrix.shard == 0' && /go test/.test(step.run ?? '')
      );
      expect(support.length, jobName).toBe(1);
      expect(support[0].run, jobName).not.toContain('-run');
      expect(support[0].run, jobName).not.toContain(marker);
      // Only the sharded step may carry a `-run` value.
      expect(
        job.steps.filter((step) => /-json -run/.test(step.run ?? '')).length,
        jobName
      ).toBe(1);
    }
  });

  // The aggregate is what branch protection reads, so every job in the file
  // must be one of its needs; adding a gate without wiring it here would let a
  // failure pass the PR.
  it('requires every workflow job in the required-check aggregate', () => {
    const workflow = parseYaml(readWorkflow('pr-check.yml'));
    const requiredNeeds = workflow.jobs.required.needs;
    for (const jobName of Object.keys(workflow.jobs)) {
      if (jobName === 'required') continue;
      expect(requiredNeeds, jobName).toContain(jobName);
    }
  });

  it('fails Required checks when required Runtime validation fails or is cancelled', () => {
    const requiredJob = jobBlock(readWorkflow('pr-check.yml'), 'required');
    const script = requiredJob.split('        run: |\n')[1].replace(/^ {10}/gm, '');
    const successResults = Object.fromEntries(
      [...requiredJob.matchAll(/^\s+([A-Z0-9_]+_RESULT):/gm)].map(([, name]) => [name, 'success'])
    );

    for (const [resultName, checkName] of [
      ['RUNTIME_SUPERVISOR_RESULT', 'Runtime Supervisor'],
      ['RUNTIME_SUPERVISOR_WINDOWS_RESULT', 'Runtime Supervisor (Windows)'],
      ['ARM64_LINUX_RESULT', 'ARM64 Linux'],
      ['DOCKER_BUILD_RESULT', 'Docker Build'],
      ['MANAGER_FRESH_RACE_RESULT', 'Manager Server Fresh race'],
      ['MANAGER_BUNDLE_RACE_RESULT', 'Manager Server bundle race'],
    ]) {
      for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
        const execution = spawnSync('bash', ['-c', script], {
          encoding: 'utf8',
          env: { ...process.env, ...successResults, [resultName]: result },
        });
        expect(execution.error).toBeUndefined();
        expect(execution.status).toBe(['success', 'skipped'].includes(result) ? 0 : 1);
        if (['failure', 'cancelled'].includes(result)) {
          expect(execution.stderr).toContain(
            `${checkName} did not complete successfully: ${result}`
          );
        }
      }
    }
  });

  it('keeps the existing main, dev, and v2 workflow triggers', () => {
    const workflow = readWorkflow('pr-check.yml');
    const trigger = workflow.slice(0, workflow.indexOf('\npermissions:'));
    for (const event of ['pull_request', 'push']) {
      expect(trigger).toContain(
        `  ${event}:\n    branches:\n      - main\n      - dev\n      - v2\n`
      );
    }
  });

  it('keeps release content validation inside the stable required-check aggregate', () => {
    const workflow = readWorkflow('pr-check.yml');
    const releaseJob = jobBlock(workflow, 'release-content');
    const requiredJob = jobBlock(workflow, 'required');

    expect(releaseJob).toContain('name: Release Content');
    expect(releaseJob).toContain('--changed-content --null');
    expect(releaseJob).toContain('--dry-run --allow-v2-beta');
    expect(releaseJob).toContain('--diff-filter=A -z');
    expect(requiredJob).toContain('- release-content');
    expect(requiredJob).toContain("RELEASE_CONTENT_RESULT: ${{ needs['release-content'].result }}");
    expect(requiredJob).toContain('"Release Content:${RELEASE_CONTENT_RESULT}"');
  });

  it('runs migration tests in Native Control and gates ARM64 Linux verification in pr-check.yml', () => {
    const raw = readWorkflow('pr-check.yml');
    const workflow = parseYaml(raw);
    const changesJob = workflow.jobs.changes;
    expect(changesJob.outputs.arm64_linux).toBe('${{ steps.classify.outputs.arm64_linux }}');

    const nativeControl = jobBlock(raw, 'native-control');
    expect(nativeControl).toContain('node --test bin/native/native-launcher.test.mjs bin/native/migrate-from-v1.test.mjs');

    const arm64Job = workflow.jobs['arm64-linux'];
    expect(arm64Job).toBeDefined();
    expect(arm64Job['runs-on']).toBe('ubuntu-24.04-arm');
    expect(arm64Job.needs).toBe('changes');
    expect(arm64Job.if).toBe("needs.changes.outputs.arm64_linux == 'true'");
    const arm64Block = jobBlock(raw, 'arm64-linux');
    expect(arm64Block).toContain('go test -count=1 ./internal/service/updatecheck ./internal/service/upgradeworker');
    expect(arm64Block).toContain('go test -count=1 ./cmd/cpamp-launcher ./internal/update');
    expect(arm64Block).toContain("go test -count=1 -run '^TestAcquireArtifact' ./internal/lifecycle");
    expect(arm64Block).toContain('node --test bin/native/migrate-from-v1.test.mjs');
    expect(arm64Block).toContain('bash -n');

    const requiredJob = jobBlock(raw, 'required');
    expect(requiredJob).toContain('- arm64-linux');
    expect(requiredJob).toContain("ARM64_LINUX_RESULT: ${{ needs['arm64-linux'].result }}");
    expect(requiredJob).toContain('"ARM64 Linux:${ARM64_LINUX_RESULT}"');
  });

  it('prevents metadata-action from moving the mutable latest tag', () => {
    for (const workflowName of ['release.yml', 'release-publish-recovery.yml']) {
      const workflow = readWorkflow(workflowName);
      expect(workflow).toContain('flavor: |\n            latest=false');
    }
  });

  it('runs repository-level release and installer tests from the root test entry', () => {
    const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    expect(packageJson.scripts.test).toContain('test:web');
    expect(packageJson.scripts.test).toContain('test:repo');
    expect(packageJson.scripts['test:repo']).toBe(
      'vitest run tests/*.test.mjs --exclude tests/nativeControlScripts.test.mjs'
    );
  });

  it('runs the Upgrade harness unit tests on every run, without Docker', () => {
    const workflow = readWorkflow('upgrade-docker.yml');
    const job = jobBlock(workflow, 'upgrade-docker');
    const nodeStep = stepBlock(job, 'Set up Node');
    const testStep = stepBlock(job, 'Test the Upgrade harness without Docker');

    expect(testStep).toContain('run: node --test bin/ci/upgrade-docker.test.mjs');
    expect(testStep).not.toMatch(/^\s+if:/m);
    expect(testStep).not.toContain('continue-on-error');
    expect(nodeStep).not.toMatch(/^\s+if:/m);
    expect(job.indexOf('- name: Set up Node')).toBeLessThan(
      job.indexOf('- name: Test the Upgrade harness without Docker')
    );
    expect(job.indexOf('- name: Test the Upgrade harness without Docker')).toBeLessThan(
      job.indexOf('- name: Classify the skip variable')
    );
  });

  it('runs the Panel Lite harness suite in the Frontend job', () => {
    const frontendJob = jobBlock(readWorkflow('pr-check.yml'), 'frontend');
    const testStep = stepBlock(frontendJob, 'Test Panel Lite acceptance harness');

    expect(testStep).toContain('run: node --test bin/ci/panel-lite-cpa-v8.test.mjs');
    expect(testStep).not.toMatch(/^\s+if:/m);
    expect(testStep).not.toContain('continue-on-error');
    expect(frontendJob.indexOf('- name: Test D harness lifecycle')).toBeLessThan(
      frontendJob.indexOf('- name: Test Panel Lite acceptance harness')
    );
  });

  it('runs the Docker upgrade orchestration and harness suites in the Frontend PR check job', () => {
    const frontendJob = jobBlock(readWorkflow('pr-check.yml'), 'frontend');
    const orchestrationStep = stepBlock(frontendJob, 'Test Docker upgrade orchestration');
    const harnessStep = stepBlock(frontendJob, 'Test Upgrade Docker acceptance harness');

    expect(orchestrationStep).toContain('bash -n bin/upgrade-cpamp-v2.sh');
    expect(orchestrationStep).toContain('node --test bin/upgrade/upgrade-cpamp-v2.test.mjs');
    expect(orchestrationStep).not.toMatch(/^\s+if:/m);
    expect(orchestrationStep).not.toContain('continue-on-error');

    expect(harnessStep).toContain('run: node --test bin/ci/upgrade-docker.test.mjs');
    expect(harnessStep).not.toMatch(/^\s+if:/m);
    expect(harnessStep).not.toContain('continue-on-error');

    expect(frontendJob.indexOf('- name: Test Gate B/C readiness harness')).toBeLessThan(
      frontendJob.indexOf('- name: Test Docker upgrade orchestration')
    );
    expect(frontendJob.indexOf('- name: Test Docker upgrade orchestration')).toBeLessThan(
      frontendJob.indexOf('- name: Test Upgrade Docker acceptance harness')
    );
    expect(frontendJob.indexOf('- name: Test Upgrade Docker acceptance harness')).toBeLessThan(
      frontendJob.indexOf('- name: Build')
    );
  });

  it('uses NUL-delimited Git paths before classification and release validation', () => {
    const workflow = readWorkflow('pr-check.yml');

    expect(workflow).toContain('git diff --name-only --no-renames -z');
    expect(workflow).toContain('git show --pretty=format: --name-only --no-renames -z');
    expect(workflow).toContain('classify-pr-checks.mjs --null');
  });

  it('serializes every publishing stage behind release preflight', () => {
    const workflow = parseYaml(readWorkflow('release.yml'));
    for (const jobName of [
      'build_release_assets',
      'inspect_github_release',
      'build_and_push_docker',
      'update_dockerhub_overview',
      'package_release_assets',
      'publish_github_release',
      'publish_update_index',
      'reconcile_v2_beta_aliases',
      'notify_telegram',
    ]) {
      const needs = workflow.jobs[jobName]?.needs;
      const list = Array.isArray(needs) ? needs : needs ? [needs] : [];
      expect(list, `${jobName} must depend on preflight`).toContain('preflight');
    }
  });

  it('exposes a serialized dry-run path and rejects legacy release-note fallback', () => {
    const workflow = readWorkflow('release.yml');

    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('version:');
    expect(workflow).toContain('dry_run=true');
    expect(workflow).toContain(
      "import { parseReleaseTag } from './bin/release/validate-release.mjs'"
    );
    expect(workflow).toContain('group: release-publish');
    expect(workflow).toContain('cancel-in-progress: false');
    expect(workflow).not.toContain('Generate release notes');
    expect(workflow).not.toContain('git log --pretty');
    expect(workflow).not.toContain('previous_tag');
  });

  it.each([
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0-beta.1', 'true', true],
    ['workflow_dispatch', 'refs/heads/v2', 'v2.0.0-beta.1', 'true', true],
    ['workflow_dispatch', 'refs/heads/dev', 'v2.0.0-beta.1', 'true', false],
    ['workflow_dispatch', 'refs/heads/v2', 'v1.14.11', 'true', false],
    ['workflow_dispatch', 'refs/heads/main', 'v1.14.11', 'true', true],
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0-beta.1', 'false', false],
    ['workflow_dispatch', 'refs/heads/v2', 'v2.0.0-beta.1', 'false', false],
    ['push', 'refs/tags/v2.0.0-beta.1', 'v2.0.0-beta.1', '', true],
    ['push', 'refs/tags/v2.0.0', 'v2.0.0', '', false],
    ['push', 'refs/tags/v2.0.0-rc.1', 'v2.0.0-rc.1', '', false],
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0', 'false', false],
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0-rc.1', 'false', false],
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0-rc.1', 'true', true],
    ['workflow_dispatch', 'refs/heads/main', 'v2.0.0', 'true', true],
    ['workflow_dispatch', 'refs/heads/v2', 'v2.0.0', 'true', false],
    ['workflow_dispatch', 'refs/heads/v2', 'v2.0.0-rc.1', 'true', false],
    ['workflow_dispatch', 'refs/heads/dev', 'v2.0.0', 'true', false],
    ['workflow_dispatch', 'refs/heads/dev', 'v2.0.0-rc.1', 'true', false],
  ])('enforces release context gates: %s %s %s dry=%s', (event, ref, tag, dryRun, accepted) => {
    const workflow = parseYaml(readWorkflow('release.yml'));
    const script = workflow.jobs.preflight.steps.find((step) => step.id === 'context').run;
    const scratch = mkdtempSync(path.join(tmpdir(), 'cpamp-release-context-'));
    try {
      const result = spawnSync('bash', ['-c', script], {
        cwd: repoRoot, encoding: 'utf8', env: { ...process.env,
          EVENT_NAME: event, EVENT_REF: ref, EVENT_REF_NAME: tag,
          INPUT_VERSION: tag, INPUT_DRY_RUN: dryRun, GITHUB_OUTPUT: path.join(scratch, 'output'),
        },
      });
      expect(result.status === 0, result.stderr).toBe(accepted);
      const isRcOrStable = tag === 'v2.0.0' || tag === 'v2.0.0-rc.1';
      if (isRcOrStable && (event === 'push' || dryRun !== 'true')) {
        expect(result.stderr).toContain('v2 Stable and RC remain fail-closed');
      } else if (isRcOrStable && !accepted) {
        expect(result.stderr).toContain('Release dispatch requires main');
      } else if (tag.startsWith('v2.') && event === 'workflow_dispatch' && dryRun === 'false') {
        expect(result.stderr).toContain('v2 Beta workflow_dispatch only allows dry_run=true');
      }
      if (accepted && tag.startsWith('v2.')) {
        const output = readFileSync(path.join(scratch, 'output'), 'utf8');
        const expectedChannel = tag.includes('-beta.') ? 'beta' : tag.includes('-rc.') ? 'rc' : 'stable';
        const expectedPrerelease = expectedChannel === 'stable' ? 'false' : 'true';
        expect(output).toContain('release_major=2');
        expect(output).toContain(`version_tag=${tag.slice(1)}`);
        expect(output).toContain(`prerelease=${expectedPrerelease}`);
        expect(output).toContain(`channel=${expectedChannel}`);
        expect(output).toContain(`dry_run=${event === 'push' ? 'false' : 'true'}`);
      }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  });

  it('keeps v2 Beta candidate build push-free, publishes immutable tags safely, reconciles aliases post-publication, and guards 1.x latest', () => {
    const rawWorkflow = readWorkflow('release.yml');
    const workflow = parseYaml(rawWorkflow);
    const jobs = workflow.jobs;
    const ociScript = readFileSync(
      path.join(repoRoot, 'bin', 'release', 'publish-v2-oci-tags.sh'),
      'utf8'
    );
    const build = jobBlock(rawWorkflow, 'build_release_assets');
    expect(build).toContain("PACKAGE_MODE: ${{ needs.preflight.outputs.release_major == '2' && 'v2' || 'v1' }}");
    expect(build).toContain('for arch in amd64 arm64; do');
    expect(build).toContain('cpamp-native-v2_${RELEASE_TAG}_linux_${arch}.tar.gz');
    expect(build).toContain('cpamp-slot_${RELEASE_TAG}_linux_${arch}.tar.gz');
    expect(build).toContain('--platform "linux/${arch}"');
    expect(build).toContain('slot_stage="${RUNNER_TEMP}/slot_stage_${arch}"');
    expect(build).toContain('extractSlotMetadataFromArchive');
    expect(build).toContain('CPAMP_SLOT_SIGNING_PRIVATE_KEY secret is required to package ${RELEASE_TAG} slot archive.');

    const docker = jobs.build_and_push_docker.steps;
    expect(jobs.build_and_push_docker.env.REGISTRY_OPERATION).toBe(
      "${{ needs.inspect_github_release.outputs.state == 'artifact' && 'reuse' || 'publish' }}"
    );
    const qemuStep = docker.find((step) => step.name === 'Set up QEMU');
    expect(qemuStep.if).toBe("env.RELEASE_MAJOR == '1' || env.DRY_RUN == 'true' || needs.inspect_github_release.outputs.state != 'artifact'");
    expect(docker.find((step) => step.name === 'Build and publish Manager Server image').if).toBe("env.RELEASE_MAJOR == '1'");
    const candidate = docker.find((step) => step.name === 'Build and verify Embedded OCI candidate without publication');
    expect(candidate.if).toBe("env.RELEASE_MAJOR == '2' && (env.DRY_RUN == 'true' || needs.inspect_github_release.outputs.state != 'artifact')");
    for (const script of ['build-embedded-candidate.sh --version "${VERSION_TAG}"', 'verify-embedded-candidate.py', 'render-embedded-compose.mjs'])
      expect(candidate.run).toContain(script);
    expect(candidate.env.CPAMP_CANDIDATE_LOAD).toBe('0');
    expect(candidate.run).not.toMatch(/--push|docker push|skopeo/);
    const evidenceUploadIndex = docker.findIndex(
      (step) => step.name === 'Upload Embedded candidate evidence'
    );
    const slimOciUploadIndex = docker.findIndex(
      (step) => step.name === 'Upload verified slim OCI archive for recovery'
    );
    const fullOciUploadIndex = docker.findIndex(
      (step) => step.name === 'Upload verified full OCI archive for recovery'
    );
    const immutablePushIndex = docker.findIndex(
      (step) => step.name === 'Publish or reuse immutable v2 Beta image tags'
    );
    expect(evidenceUploadIndex).toBeGreaterThan(-1);
    expect(slimOciUploadIndex).toBeGreaterThan(evidenceUploadIndex);
    expect(fullOciUploadIndex).toBeGreaterThan(slimOciUploadIndex);
    expect(immutablePushIndex).toBeGreaterThan(fullOciUploadIndex);
    expect(docker[slimOciUploadIndex].with.name).toBe(
      'embedded-oci-slim-${{ needs.preflight.outputs.release_tag }}'
    );
    expect(docker[slimOciUploadIndex].with.path).toBe(
      '${{ runner.temp }}/v2-embedded-candidate/slim.oci.tar'
    );
    expect(docker[fullOciUploadIndex].with.name).toBe(
      'embedded-oci-full-${{ needs.preflight.outputs.release_tag }}'
    );
    expect(docker[fullOciUploadIndex].with.path).toBe(
      '${{ runner.temp }}/v2-embedded-candidate/full.oci.tar'
    );
    const immutablePush = docker[immutablePushIndex];
    expect(immutablePush.if).toBe("env.RELEASE_MAJOR == '2' && env.DRY_RUN != 'true'");
    expect(immutablePush.run).toContain('bash bin/release/publish-v2-oci-tags.sh');
    expect(ociScript).toContain('--preserve-digests');
    expect(ociScript).toContain('ghcr.io/cpamp-hq/cpamp');
    expect(ociScript).toContain('docker.io/seakee/cpamp');
    expect(ociScript).toContain('docker.io/seakee/cpa-manager-plus');
    expect(ociScript).toContain('contents/update-index-v2.json?ref=update-channel');
    expect(ociScript).toContain('STOP: immutable tag ${dest} has ${actual}, expected ${digests[i]}');
    expect(ociScript).toContain('if [ "${post_latest_digest}" != "${pre_latest_digest}" ]; then');

    // DockerHub overview update is a non-blocking leaf job that never strands release publication
    // and never routes secret-tainted dockerhub_image through build_and_push_docker outputs.
    expect(docker.find((step) => step.name === 'Update DockerHub overview')).toBeUndefined();
    expect(jobs.build_and_push_docker.outputs?.dockerhub_image).toBeUndefined();
    expect(jobs.build_and_push_docker.outputs?.dockerhub_enabled).toBe(
      '${{ steps.docker_targets.outputs.dockerhub_enabled }}'
    );
    const dockerTargetsStep = docker.find((step) => step.id === 'docker_targets');
    expect(dockerTargetsStep.run).not.toContain('echo "dockerhub_image=');
    const overviewJob = jobs.update_dockerhub_overview;
    expect(overviewJob.needs).toEqual(['preflight', 'build_and_push_docker']);
    const overviewStep = overviewJob.steps.find((step) => step.name === 'Update DockerHub overview');
    expect(overviewStep['continue-on-error']).toBe(true);
    expect(overviewStep.with.repository).toBe(
      "${{ secrets.DOCKERHUB_USERNAME }}/${{ needs.preflight.outputs.release_major == '2' && 'cpamp' || 'cpa-manager-plus' }}"
    );
    for (const downstream of ['package_release_assets', 'publish_github_release', 'publish_update_index', 'reconcile_v2_beta_aliases', 'notify_telegram']) {
      const needs = jobs[downstream].needs ?? [];
      expect(Array.isArray(needs) ? needs : [needs]).not.toContain('update_dockerhub_overview');
    }

    expect(jobs.package_release_assets.if).toBe("needs.preflight.outputs.release_major == '2'");
    const pack = jobBlock(rawWorkflow, 'package_release_assets');
    expect(pack).toContain('--mode assets');
    expect(pack).toContain('--dry-run --allow-v2-beta');
    expect(pack).toContain('--dry-run --allow-v2-beta-dry-run');
    expect(pack).toContain('mv "dist/release/native/cpamp-native-v2_${RELEASE_TAG}_${os}_${arch}.${ext}" dist/release/');
    expect(pack).toContain('"cpamp-native-v2_${RELEASE_TAG}_darwin_arm64.tar.gz"');
    expect(pack).toContain('"cpamp-native-v2_${RELEASE_TAG}_windows_amd64.zip"');
    expect(pack).toContain('--native-archive "${native_archive}"');
    expect(pack).toContain('--slot-archive "${slot_archive}"');
    expect(pack).toContain('"cpamp-native-v2_${RELEASE_TAG}_linux_arm64.tar.gz"');
    expect(pack).toContain('"cpamp-slot_${RELEASE_TAG}_linux_arm64.tar.gz"');
    expect(pack).toContain('test -s "${RUNNER_TEMP}/v2-asset-verification.json"');
    expect(pack).toContain('test -s "${RUNNER_TEMP}/versions.json"');
    expect(pack).toContain('Create or update v2 draft GitHub Release');
    expect(pack).toContain('make_latest: false');
    expect(pack).toContain('--mode draft');

    expect(jobs.publish_github_release.if).toContain("needs.preflight.outputs.dry_run != 'true'");
    expect(jobs.publish_github_release.if).toContain('!cancelled()');
    expect(jobs.publish_update_index.with.allow_v2_beta).toBe("${{ needs.preflight.outputs.release_major == '2' }}");
    expect(jobs.publish_update_index.with.v2_channel).toBe("${{ needs.preflight.outputs.release_major == '2' && needs.preflight.outputs.channel || '' }}");
    expect(jobs.reconcile_v2_beta_aliases.needs).toEqual(['preflight', 'publish_github_release', 'publish_update_index']);
    expect(jobs.reconcile_v2_beta_aliases.if).toBe("needs.preflight.outputs.release_major == '2' && needs.preflight.outputs.channel == 'beta' && needs.preflight.outputs.dry_run != 'true'");
    expect(jobs.reconcile_v2_beta_aliases.env.REGISTRY_OPERATION).toBe('aliases');
    expect(jobs.notify_telegram.if).toContain("needs.preflight.outputs.dry_run != 'true'");
    expect(jobs.notify_telegram.if).toContain("needs.reconcile_v2_beta_aliases.result == 'success'");
    for (const step of jobs.inspect_github_release.steps.filter((step) => step.uses?.startsWith('softprops/')))
      expect(step.if).toContain("env.DRY_RUN != 'true'");
    for (const step of jobs.package_release_assets.steps.filter((step) => step.uses?.startsWith('softprops/')))
      expect(step.if).toContain("env.DRY_RUN != 'true'");

    // Walk every dependency, rejecting a cycle before it can strand artifacts.
    const visit = (name, ancestors = []) => {
      expect(ancestors, name).not.toContain(name);
      const needs = jobs[name].needs ?? [];
      for (const dependency of typeof needs === 'string' ? [needs] : needs) visit(dependency, [...ancestors, name]);
    };
    for (const name of Object.keys(jobs)) visit(name);
  });

  it('parses every Bash step across release workflows with bash -n and forbids GitHub-unsupported YAML anchors', () => {
    for (const name of ['release.yml', 'update-index-publish.yml', 'update-index-recovery.yml', 'release-publish-recovery.yml', 'release-telegram-recovery.yml']) {
      const raw = readWorkflow(name);
      for (const [index, line] of raw.split('\n').entries()) {
        expect(
          /:\s+[&*][A-Za-z_][A-Za-z0-9_-]*(\s|$)/.test(line),
          `${name}:${index + 1} must not use YAML anchor/alias syntax: ${line}`
        ).toBe(false);
      }
      const doc = parseYaml(raw);
      let checked = 0;
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (typeof step.run !== 'string') continue;
          if (step.shell && step.shell !== 'bash') continue;
          checked += 1;
          const check = spawnSync('bash', ['-n'], { input: step.run, encoding: 'utf8' });
          expect(check.status, `${name} :: ${jobName} :: ${step.name}: ${check.stderr}`).toBe(0);
        }
      }
      expect(checked).toBeGreaterThan(0);
    }
    for (const script of ['build-embedded-candidate.sh', 'package-native.sh', 'publish-v2-oci-tags.sh']) {
      const check = spawnSync('bash', ['-n', path.join(repoRoot, 'bin', 'release', script)], {
        encoding: 'utf8',
      });
      expect(check.status, `${script}: ${check.stderr}`).toBe(0);
    }
  });

  it('keeps update-index-publish.yml strictly workflow_call-only, exposes selected_beta_version output, and avoids nested concurrency locks', () => {
    const workflow = parseYaml(readWorkflow('update-index-publish.yml'));
    expect(workflow.on.workflow_dispatch).toBeUndefined();
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.on.workflow_call.inputs.dry_run.default).toBe(false);
    expect(workflow.on.workflow_call.inputs.allow_v2_beta).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_call.inputs.v2_channel).toMatchObject({ type: 'string', default: '' });
    expect(workflow.on.workflow_call.inputs.allow_v2_channel_dry_run).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_call.inputs.withdraw_release).toMatchObject({ type: 'string', default: '' });
    expect(workflow.on.workflow_call.inputs.restore_release).toMatchObject({ type: 'string', default: '' });
    expect(workflow.on.workflow_call.outputs.selected_beta_version.value).toBe(
      '${{ jobs.publish.outputs.selected_beta_version }}'
    );
    expect(workflow.on.workflow_call.outputs.selected_beta_stage.value).toBe(
      '${{ jobs.publish.outputs.selected_beta_stage }}'
    );
    expect(workflow.jobs.publish.outputs.selected_beta_version).toBe(
      '${{ steps.publish_index.outputs.selected_beta_version }}'
    );
    expect(workflow.jobs.publish.outputs.selected_beta_stage).toBe(
      '${{ steps.publish_index.outputs.selected_beta_stage }}'
    );
    const step = workflow.jobs.publish.steps.find((step) => step.id === 'publish_index');
    expect(step.name).toBe('Reconcile aliases and publish index last');
    expect(step.env.DRY_RUN).toBe('${{ inputs.dry_run }}');
    expect(step.env.ALLOW_V2_BETA).toBe('${{ inputs.allow_v2_beta }}');
    expect(step.env.V2_CHANNEL).toBe('${{ inputs.v2_channel }}');
    expect(step.env.ALLOW_V2_CHANNEL_DRY_RUN).toBe('${{ inputs.allow_v2_channel_dry_run }}');
    expect(step.run).toContain('fail-closed until GA-02 live gate unlock');
    expect(step.run).toContain('--plan-output "${plan_path}"');
    expect(step.run).toContain('selected_beta_version=');
    expect(step.run).toContain('selected_beta_stage=');
    expect(step.run).toContain('publish-update-index.mjs');
  });

  it.each([
    ['v1-stable', 'refs/heads/main', 'false', '', '', true, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'true', '', '', true, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'false', 'v1.14.11', '', true, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'false', '', 'v1.14.11', true, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'false', 'v1.14.12-rc.1', '', true, 'v1', ''],
    ['v1-stable', 'refs/heads/v2', 'false', '', '', false, 'v1', ''],
    ['v1-stable', 'refs/heads/v2', 'true', '', '', false, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'false', 'v2.0.0-beta.2', '', false, 'v1', ''],
    ['v1-stable', 'refs/heads/main', 'false', '', 'v2.0.0', false, 'v1', ''],
    ['v2-beta', 'refs/heads/v2', 'false', '', '', true, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/v2', 'true', '', '', true, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/v2', 'false', 'v2.0.0-beta.2', '', true, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/v2', 'false', '', 'v2.0.0-beta.2', true, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/v2', 'false', 'v1.14.11', '', false, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/v2', 'false', 'v2.0.0-rc.1', '', false, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/main', 'true', '', '', false, 'v2', 'beta'],
    ['v2-beta', 'refs/heads/main', 'false', '', '', false, 'v2', 'beta'],
    ['v2-rc', 'refs/heads/main', 'true', '', '', true, 'v2', 'rc'],
    ['v2-rc', 'refs/heads/main', 'true', 'v2.0.0-rc.2', '', true, 'v2', 'rc'],
    ['v2-rc', 'refs/heads/main', 'false', '', '', false, 'v2', 'rc'],
    ['v2-rc', 'refs/heads/v2', 'true', '', '', false, 'v2', 'rc'],
    ['v2-stable', 'refs/heads/main', 'true', '', '', true, 'v2', 'stable'],
    ['v2-stable', 'refs/heads/main', 'true', 'v2.0.1', '', true, 'v2', 'stable'],
    ['v2-stable', 'refs/heads/main', 'false', '', '', false, 'v2', 'stable'],
    ['v2-stable', 'refs/heads/v2', 'true', '', '', false, 'v2', 'stable'],
  ])(
    'enforces update-index-recovery.yml 1.x and v2 ref/tag boundaries and alias reconciliation: channel=%s ref=%s dry=%s withdraw=%s restore=%s',
    (channel, eventRef, dryRun, withdraw, restore, accepted, expectedMajorLine, expectedV2Channel) => {
      const workflow = parseYaml(readWorkflow('update-index-recovery.yml'));
      expect(workflow.concurrency).toEqual({ group: 'release-publish', 'cancel-in-progress': false });
      expect(workflow.on.workflow_dispatch.inputs.channel).toMatchObject({
        type: 'choice',
        default: 'v1-stable',
        options: ['v1-stable', 'v2-beta', 'v2-rc', 'v2-stable'],
      });
      expect(workflow.on.workflow_dispatch.inputs.dry_run).toMatchObject({ type: 'boolean', default: false });
      expect(workflow.jobs.reconcile.uses).toBe('./.github/workflows/update-index-publish.yml');
      expect(workflow.jobs.reconcile.with.allow_v2_beta).toBe(
        "${{ needs.validate_recovery.outputs.allow_v2_beta == 'true' }}"
      );
      expect(workflow.jobs.reconcile.with.v2_channel).toBe(
        '${{ needs.validate_recovery.outputs.v2_channel }}'
      );
      expect(workflow.jobs.reconcile_v2_beta_aliases.needs).toEqual(['validate_recovery', 'reconcile']);
      expect(workflow.jobs.reconcile_v2_beta_aliases.if).toContain("major_line == 'v2'");
      expect(workflow.jobs.reconcile_v2_beta_aliases.if).toContain("v2_channel == 'beta'");
      expect(workflow.jobs.reconcile_v2_beta_aliases.if).toContain("dry_run != 'true'");
      expect(workflow.jobs.reconcile_v2_beta_aliases.if).toContain("selected_beta_version != ''");
      const aliasStep = workflow.jobs.reconcile_v2_beta_aliases.steps.find(
        (s) => s.name === 'Reconcile published Beta aliases to selected update-index target'
      );
      expect(aliasStep.env.SELECTED_BETA_VERSION).toBe(
        '${{ needs.reconcile.outputs.selected_beta_version }}'
      );
      expect(aliasStep.env.SELECTED_BETA_STAGE).toBe(
        '${{ needs.reconcile.outputs.selected_beta_stage }}'
      );
      expect(aliasStep.run).toContain('SELECTED_BETA_STAGE');
      expect(aliasStep.run).toContain('publish-v2-oci-tags.sh --reconcile-beta-aliases');
      const script = workflow.jobs.validate_recovery.steps.find((s) => s.id === 'policy').run;
      const scratch = mkdtempSync(path.join(tmpdir(), 'cpamp-index-recovery-'));
      try {
        const outputPath = path.join(scratch, 'output');
        const result = spawnSync('bash', ['-c', script], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            EVENT_REF: eventRef,
            CHANNEL: channel,
            DRY_RUN: dryRun,
            WITHDRAW_RELEASE: withdraw,
            RESTORE_RELEASE: restore,
            GITHUB_OUTPUT: outputPath,
          },
        });
        expect(result.status === 0, result.stderr).toBe(accepted);
        if (accepted) {
          const out = readFileSync(outputPath, 'utf8');
          expect(out).toContain(`channel=${channel}`);
          expect(out).toContain(`major_line=${expectedMajorLine}`);
          expect(out).toContain(`v2_channel=${expectedV2Channel}`);
          expect(out).toContain(`dry_run=${dryRun}`);
          expect(out).toContain(`allow_v2_beta=${channel === 'v2-beta' ? 'true' : 'false'}`);
          expect(out).toContain(
            `allow_v2_channel_dry_run=${channel === 'v2-rc' || channel === 'v2-stable' ? 'true' : 'false'}`
          );
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
  );

  it('fails closed in update-index-recovery.yml Beta-only alias reconciliation when selected_beta_stage is non-Beta (T08 / F04)', () => {
    const workflow = parseYaml(readWorkflow('update-index-recovery.yml'));
    const aliasStep = workflow.jobs.reconcile_v2_beta_aliases.steps.find(
      (s) => s.name === 'Reconcile published Beta aliases to selected update-index target'
    );
    for (const [stage, version] of [
      ['rc', 'v2.0.0-rc.1'],
      ['stable', 'v2.0.0'],
      ['', 'v2.0.0-beta.5'],
    ]) {
      const result = spawnSync('bash', ['-c', aliasStep.run], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          SELECTED_BETA_STAGE: stage,
          SELECTED_BETA_VERSION: version,
        },
      });
      expect(result.status, `stage=${stage} version=${version}`).not.toBe(0);
      expect(result.stderr).toContain('Beta-only OCI alias reconciliation requires selected_beta_stage=beta');
    }
  });

  it('enforces failed-run provenance, pre-push checkpoint persistence, and immutable failed-run artifact reuse in release-publish-recovery.yml (T01, T02, T04, T09)', () => {
    const raw = readWorkflow('release-publish-recovery.yml');
    expect(raw).not.toContain('R1-2');
    const workflow = parseYaml(raw);
    expect(workflow.concurrency).toEqual({ group: 'release-publish', 'cancel-in-progress': false });
    expect(workflow.on.workflow_dispatch.inputs.dry_run).toMatchObject({ type: 'boolean', default: false });
    expect(workflow.on.workflow_dispatch.inputs.recovery_checkpoint_run_id).toMatchObject({
      type: 'string',
      required: false,
      default: '',
    });
    expect(workflow.jobs.prepare_release.outputs.v2_failed_run_attempt).toContain(
      'steps.v2_source.outputs.failed_run_attempt'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_release_assets_artifact_id).toContain(
      'steps.v2_source.outputs.release_assets_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_embedded_candidate_artifact_id).toContain(
      'steps.v2_source.outputs.embedded_candidate_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_embedded_oci_slim_artifact_id).toContain(
      'steps.v2_source.outputs.embedded_oci_slim_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_embedded_oci_full_artifact_id).toContain(
      'steps.v2_source.outputs.embedded_oci_full_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_release_bundle_artifact_id).toContain(
      'steps.v2_source.outputs.release_bundle_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_allow_fresh_oci_build).toContain(
      'steps.v2_source.outputs.allow_fresh_oci_build'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_checkpoint_run_id).toContain(
      'steps.v2_source.outputs.checkpoint_run_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_checkpoint_run_attempt).toContain(
      'steps.v2_source.outputs.checkpoint_run_attempt'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_checkpoint_artifact_id).toContain(
      'steps.v2_source.outputs.checkpoint_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_checkpoint_oci_slim_artifact_id).toContain(
      'steps.v2_source.outputs.checkpoint_oci_slim_artifact_id'
    );
    expect(workflow.jobs.prepare_release.outputs.v2_checkpoint_oci_full_artifact_id).toContain(
      'steps.v2_source.outputs.checkpoint_oci_full_artifact_id'
    );
    const v2SourceStep = workflow.jobs.prepare_release.steps.find((s) => s.id === 'v2_source');
    expect(v2SourceStep.run).toContain('bin/release/verify-v2-recovery-source.mjs');
    expect(v2SourceStep.run).toContain('--failed-run-id "${FAILED_RUN_ID}"');
    expect(v2SourceStep.run).toContain('--recovery-checkpoint-run-id "${RECOVERY_CHECKPOINT_RUN_ID}"');
    expect(v2SourceStep.run).toContain('--verify-checkpoint-dir');

    expect(workflow.jobs.recover_v2_beta_release.permissions).toEqual({
      actions: 'read',
      contents: 'write',
      packages: 'write',
    });
    expect(workflow.jobs.recover_v2_beta_release.if).toContain("release_major == '2'");
    expect(workflow.jobs.recover_v2_beta_release.if).toContain("release_channel == 'beta'");
    expect(workflow.jobs.recover_v2_beta_release.if).toContain("dry_run != 'true'");
    const v2Steps = workflow.jobs.recover_v2_beta_release.steps;
    const downloadStep = v2Steps.find(
      (s) => s.name === 'Download and verify immutable v2 Beta artifacts from failed run'
    );
    expect(downloadStep.run).toContain('/actions/artifacts/${artifact_id}/zip');
    expect(downloadStep.run).toContain('--verify-release-assets-dir');
    expect(downloadStep.run).toContain('--verify-checkpoint-dir');
    expect(downloadStep.run).toContain('--verify-oci-archive');
    expect(downloadStep.run).toContain('verify-embedded-candidate.py');
    expect(downloadStep.run).toContain('extractSlotMetadataFromArchive');
    expect(downloadStep.run).toContain('allowEphemeralSlotKey: false');
    expect(downloadStep.run).toContain('validateV2Pairing');
    const ociRecoveryStep = v2Steps.find((s) => s.id === 'oci_recovery');
    expect(ociRecoveryStep.run).toContain('REGISTRY_OPERATION=reuse');
    expect(ociRecoveryStep.run).toContain('REGISTRY_OPERATION=recover');
    expect(ociRecoveryStep.run).toContain('REGISTRY_OPERATION=probe-absent');
    expect(ociRecoveryStep.run).toContain('SLIM_OCI_LAYOUT=');
    expect(ociRecoveryStep.run).toContain('FULL_OCI_LAYOUT=');
    expect(ociRecoveryStep.run).toContain('recovered_from_oci_archive');
    expect(ociRecoveryStep.run).toContain('needs_fresh_oci_build=false');

    // F01: Fresh OCI build MUST persist recovery checkpoint + OCI archives BEFORE first remote OCI push.
    const freshBuildIdx = v2Steps.findIndex(
      (s) => s.name === 'Build and verify fresh v2 Beta Embedded OCI candidate + recovery checkpoint'
    );
    const cpMetaUploadIdx = v2Steps.findIndex(
      (s) => s.name === 'Upload v2 Beta recovery checkpoint metadata'
    );
    const cpSlimUploadIdx = v2Steps.findIndex(
      (s) => s.name === 'Upload v2 Beta recovery slim OCI archive'
    );
    const cpFullUploadIdx = v2Steps.findIndex(
      (s) => s.name === 'Upload v2 Beta recovery full OCI archive'
    );
    const freshPublishIdx = v2Steps.findIndex(
      (s) => s.name === 'Publish immutable v2 Beta single-image exact OCI tags from persisted checkpoint'
    );
    expect(freshBuildIdx).toBeGreaterThan(-1);
    expect(cpMetaUploadIdx).toBeGreaterThan(freshBuildIdx);
    expect(cpSlimUploadIdx).toBeGreaterThan(cpMetaUploadIdx);
    expect(cpFullUploadIdx).toBeGreaterThan(cpSlimUploadIdx);
    expect(freshPublishIdx).toBeGreaterThan(cpFullUploadIdx);
    for (const idx of [freshBuildIdx, cpMetaUploadIdx, cpSlimUploadIdx, cpFullUploadIdx, freshPublishIdx]) {
      expect(v2Steps[idx].if).toBe("steps.oci_recovery.outputs.needs_fresh_oci_build == 'true'");
    }
    expect(v2Steps[freshBuildIdx].run).not.toMatch(/publish-v2-oci-tags\.sh|skopeo|--push|docker push/);
    expect(v2Steps[freshBuildIdx].run).toContain('recovery-checkpoint.json');
    expect(v2Steps[freshBuildIdx].run).toContain('original_failed_run_id');
    expect(v2Steps[freshBuildIdx].run).toContain('recovery_run_attempt');
    expect(v2Steps[cpMetaUploadIdx].with.name).toBe('embedded-recovery-checkpoint-${{ inputs.release_tag }}');
    expect(v2Steps[cpSlimUploadIdx].with.name).toBe('embedded-recovery-oci-slim-${{ inputs.release_tag }}');
    expect(v2Steps[cpFullUploadIdx].with.name).toBe('embedded-recovery-oci-full-${{ inputs.release_tag }}');
    expect(v2Steps[freshPublishIdx].env.REGISTRY_OPERATION).toBe('publish');
    expect(v2Steps[freshPublishIdx].run).toContain('publish-v2-oci-tags.sh');

    for (const setupName of ['Setup Go for fresh v2 Beta OCI recovery build', 'Set up QEMU', 'Set up Docker Buildx']) {
      const step = v2Steps.find((s) => s.name === setupName);
      expect(step.if, setupName).toBe("steps.oci_recovery.outputs.needs_fresh_oci_build == 'true'");
    }
    const v2JobText = jobBlock(raw, 'recover_v2_beta_release');
    expect(v2JobText).not.toContain('package-native.sh');
    expect(v2JobText).not.toContain('package-cpamp-slot.mjs');
    expect(v2JobText).not.toContain('--allow-ephemeral-slot-key');
    expect(v2JobText).toContain('make_latest: false');
    expect(v2JobText).toContain('"make_latest":"false"');
    expect(workflow.jobs.publish_update_index.uses).toBe('./.github/workflows/update-index-publish.yml');
    expect(workflow.jobs.publish_update_index.with.allow_v2_beta).toBe("${{ needs.prepare_release.outputs.release_major == '2' }}");
    expect(workflow.jobs.publish_update_index.with.v2_channel).toBe('${{ needs.prepare_release.outputs.release_channel }}');
    expect(workflow.jobs.reconcile_v2_beta_aliases.if).toContain("release_channel == 'beta'");
    expect(workflow.jobs.reconcile_v2_beta_aliases.env.GITHUB_SHA).toBe('${{ needs.prepare_release.outputs.release_sha }}');

    const policyScript = workflow.jobs.prepare_release.steps.find((s) => s.id === 'policy').run;
    const cases = [
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '', '', '', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', 'abc', '', '', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', '', '', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', '67890', '', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', '', '54321', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', '', '12345', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', '', 'bad-cp', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'true', 'false', '', '', '54321', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'true', 'false', '12345', '', '54321', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'true', '12345', 'bad', '', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'false', 'false', '12345', '', '', false],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'true', 'false', '', '', '', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'true', 'false', '12345', '', '', true],
      ['v2.0.0-beta.5', 'refs/heads/v2', 'true', 'false', 'not-a-run', '', '', false],
      ['v2.0.0-beta.5', 'refs/heads/main', 'true', 'false', '', '', '', false],
      ['v2.0.0-rc.1', 'refs/heads/main', 'true', 'false', '', '', '', true],
      ['v2.0.0-rc.1', 'refs/heads/main', 'true', 'false', '12345', '', '54321', false],
      ['v2.0.0-rc.1', 'refs/heads/main', 'false', 'true', '12345', '', '', false],
      ['v2.0.0-rc.1', 'refs/heads/v2', 'true', 'false', '', '', '', false],
      ['v2.0.0', 'refs/heads/main', 'true', 'false', '', '', '', true],
      ['v2.0.0', 'refs/heads/main', 'false', 'true', '12345', '', '', false],
      ['v2.0.0', 'refs/heads/v2', 'true', 'false', '', '', '', false],
      ['v1.14.12', 'refs/heads/main', 'false', 'true', '12345', '67890', '', true],
      ['v1.14.12', 'refs/heads/main', 'false', 'true', '12345', '67890', '54321', false],
      ['v1.14.12', 'refs/heads/main', 'false', 'true', '', '67890', '', false],
      ['v1.14.12', 'refs/heads/main', 'false', 'true', '12345', '', '', false],
      ['v1.14.12', 'refs/heads/v2', 'true', 'false', '', '', '', false],
    ];
    const scratch = mkdtempSync(path.join(tmpdir(), 'cpamp-release-recovery-policy-'));
    try {
      for (const [tag, eventRef, dryRun, confirmPublish, failedRunId, artifactId, cpRunId, accepted] of cases) {
        const outputPath = path.join(scratch, `out-${tag}-${dryRun}-${confirmPublish}-${failedRunId}-${artifactId}-${cpRunId}`);
        const result = spawnSync('bash', ['-c', policyScript], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            RELEASE_TAG: tag,
            EVENT_REF: eventRef,
            DRY_RUN: dryRun,
            CONFIRM_PUBLISH: confirmPublish,
            FAILED_RUN_ID: failedRunId,
            ARTIFACT_ID: artifactId,
            RECOVERY_CHECKPOINT_RUN_ID: cpRunId,
            GITHUB_OUTPUT: outputPath,
          },
        });
        expect(
          result.status === 0,
          `${tag} ${eventRef} dry=${dryRun} run=${failedRunId} artifact=${artifactId} cp=${cpRunId}: ${result.stderr}`
        ).toBe(accepted);
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('verifies attempt-scoped provenance, checkpoint binding, stale cross-attempt rejection, and minimum recovery contract diagnostics (F01, F02, F03, F05 / T01, T06, T07)', async () => {
    const {
      MINIMUM_V2_RECOVERY_CONTRACT,
      verifyV2OciArchiveAgainstEvidence,
      verifyV2RecoveryCheckpoint,
      verifyV2RecoverySource,
      verifyV2ReleaseAssetsLayout,
    } = await import('../bin/release/verify-v2-recovery-source.mjs');
    const releaseTag = 'v2.0.0-beta.5';
    const releaseSha = 'a'.repeat(40);
    const dispatchV2Sha = 'd'.repeat(40);
    const failedRunId = '987654321';
    const checkpointRunId = '999888777';
    const repo = 'cpamp-hq/cpamp';
    const requestedUrls = [];

    const makeFixture = ({
      runOverride = {},
      workflowOverride = {},
      jobsOverride,
      artifactsOverride,
      artifactDetailOverride = {},
      cpRunOverride = {},
      cpWorkflowOverride = {},
      cpJobsOverride,
      cpArtifactsOverride,
      cpArtifactDetailOverride = {},
      includeCheckpoint = false,
      checkpointRecord = null,
    } = {}) => {
      const runAttempt = runOverride.run_attempt ?? 1;
      const runStartedAt = runOverride.run_started_at ?? '2026-12-10T10:00:00Z';
      const run = {
        id: Number(failedRunId),
        path: '.github/workflows/release.yml',
        name: 'Build and Release',
        event: 'push',
        status: 'completed',
        conclusion: 'failure',
        head_sha: releaseSha,
        head_branch: releaseTag,
        run_attempt: runAttempt,
        run_started_at: runStartedAt,
        workflow_id: 42,
        repository: { full_name: repo },
        head_repository: { full_name: repo },
        ...runOverride,
      };
      const workflow = {
        id: 42,
        path: '.github/workflows/release.yml',
        name: 'Build and Release',
        state: 'active',
        ...workflowOverride,
      };
      const jobs = (
        jobsOverride ?? [
          { name: 'Release preflight', status: 'completed', conclusion: 'success' },
          { name: 'Build release assets', status: 'completed', conclusion: 'success' },
          { name: 'Inspect GitHub Release state', status: 'completed', conclusion: 'success' },
          { name: 'Build and publish Docker images', status: 'completed', conclusion: 'success' },
          { name: 'Package v2 release assets', status: 'completed', conclusion: 'failure' },
          { name: 'Publish GitHub Release', status: 'completed', conclusion: 'skipped' },
        ]
      ).map((job) => ({ run_attempt: runAttempt, ...job }));
      const artifacts = (
        artifactsOverride ?? [
          { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T10:05:00Z' },
          { id: 1002, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T10:06:00Z' },
          { id: 1004, name: `embedded-oci-slim-${releaseTag}`, size_in_bytes: 120000, created_at: '2026-12-10T10:06:30Z' },
          { id: 1005, name: `embedded-oci-full-${releaseTag}`, size_in_bytes: 140000, created_at: '2026-12-10T10:07:00Z' },
        ]
      );

      const cpRunAttempt = cpRunOverride.run_attempt ?? 1;
      const cpRunStartedAt = cpRunOverride.run_started_at ?? '2026-12-10T11:00:00Z';
      const cpRun = {
        id: Number(checkpointRunId),
        path: '.github/workflows/release-publish-recovery.yml',
        name: 'Recover Release Publication',
        event: 'workflow_dispatch',
        status: 'completed',
        conclusion: 'failure',
        head_sha: dispatchV2Sha,
        head_branch: 'v2',
        run_attempt: cpRunAttempt,
        run_started_at: cpRunStartedAt,
        workflow_id: 99,
        repository: { full_name: repo },
        head_repository: { full_name: repo },
        ...cpRunOverride,
      };
      const cpWorkflow = {
        id: 99,
        path: '.github/workflows/release-publish-recovery.yml',
        name: 'Recover Release Publication',
        state: 'active',
        ...cpWorkflowOverride,
      };
      const cpJobs = (
        cpJobsOverride ?? [
          { name: 'Validate and prepare GitHub Release', status: 'completed', conclusion: 'success' },
          { name: 'Recover v2 Beta single-image, MWN native, and GitHub Prerelease', status: 'completed', conclusion: 'failure' },
        ]
      ).map((job) => ({ run_attempt: cpRunAttempt, ...job }));
      const cpArtifacts = (
        cpArtifactsOverride ?? [
          { id: 2001, name: `embedded-recovery-checkpoint-${releaseTag}`, size_in_bytes: 9000, created_at: '2026-12-10T11:05:00Z' },
          { id: 2002, name: `embedded-recovery-oci-slim-${releaseTag}`, size_in_bytes: 120000, created_at: '2026-12-10T11:05:30Z' },
          { id: 2003, name: `embedded-recovery-oci-full-${releaseTag}`, size_in_bytes: 140000, created_at: '2026-12-10T11:06:00Z' },
        ]
      );

      const fetchImpl = async (url) => {
        requestedUrls.push(url);
        const response = (payload, status = 200) =>
          new Response(JSON.stringify(payload), { status });
        if (url.endsWith(`/actions/runs/${failedRunId}`)) return response(run);
        if (url.endsWith(`/actions/workflows/${run.workflow_id}`)) return response(workflow);
        if (url.includes(`/actions/runs/${failedRunId}/attempts/${run.run_attempt}/jobs`)) {
          return response({ total_count: jobs.length, jobs });
        }
        if (url.includes(`/actions/runs/${failedRunId}/artifacts`)) {
          return response({ total_count: artifacts.length, artifacts });
        }
        if (url.endsWith(`/actions/runs/${checkpointRunId}`)) return response(cpRun);
        if (url.endsWith(`/actions/workflows/${cpRun.workflow_id}`)) return response(cpWorkflow);
        if (url.includes(`/actions/runs/${checkpointRunId}/attempts/${cpRun.run_attempt}/jobs`)) {
          return response({ total_count: cpJobs.length, jobs: cpJobs });
        }
        if (url.includes(`/actions/runs/${checkpointRunId}/artifacts`)) {
          return response({ total_count: cpArtifacts.length, artifacts: cpArtifacts });
        }
        const artifactMatch = /\/actions\/artifacts\/(\d+)$/.exec(url);
        if (artifactMatch) {
          const idNum = Number(artifactMatch[1]);
          const found = artifacts.find((entry) => entry.id === idNum);
          if (found) {
            return response({
              ...found,
              expired: false,
              updated_at: found.created_at,
              workflow_run: { id: Number(failedRunId), head_sha: releaseSha },
              ...(artifactDetailOverride[found.id] ?? {}),
            });
          }
          const foundCp = cpArtifacts.find((entry) => entry.id === idNum);
          if (foundCp) {
            return response({
              ...foundCp,
              expired: false,
              updated_at: foundCp.created_at,
              workflow_run: { id: Number(checkpointRunId), head_sha: cpRun.head_sha },
              ...(cpArtifactDetailOverride[foundCp.id] ?? {}),
            });
          }
          return response({}, 404);
        }
        return response({}, 404);
      };
      return {
        apiBase: 'https://api.github.invalid',
        repository: repo,
        token: 'fixture-token',
        releaseTag,
        releaseSha,
        failedRunId,
        ...(includeCheckpoint ? { recoveryCheckpointRunId: checkpointRunId } : {}),
        ...(checkpointRecord ? { checkpointRecord } : {}),
        fetchImpl,
      };
    };

    // Valid post-OCI failure (Docker succeeded, Package failed): reuses release-assets + embedded-candidate + OCI archives, forbids fresh OCI rebuild.
    const postOci = await verifyV2RecoverySource(makeFixture());
    expect(postOci).toMatchObject({
      failed_run_id: failedRunId,
      failed_run_attempt: 1,
      run_attempt: 1,
      release_tag: releaseTag,
      release_sha: releaseSha,
      docker_job_conclusion: 'success',
      package_job_conclusion: 'failure',
      release_assets_artifact_id: '1001',
      embedded_candidate_artifact_id: '1002',
      embedded_oci_slim_artifact_id: '1004',
      embedded_oci_full_artifact_id: '1005',
      has_embedded_oci_archives: true,
      release_bundle_artifact_id: '',
      allow_fresh_oci_build: false,
    });
    expect(
      requestedUrls.some((u) => u.includes(`/actions/runs/${failedRunId}/attempts/1/jobs`))
    ).toBe(true);
    expect(
      requestedUrls.some((u) => /\/actions\/runs\/\d+\/jobs(?:\?|$)/.test(u))
    ).toBe(false);

    // Valid post-package failure (Publish failed): requires v2-release-bundle artifact too and forbids fresh OCI rebuild.
    const postPackage = await verifyV2RecoverySource(
      makeFixture({
        jobsOverride: [
          { name: 'Release preflight', status: 'completed', conclusion: 'success' },
          { name: 'Build release assets', status: 'completed', conclusion: 'success' },
          { name: 'Inspect GitHub Release state', status: 'completed', conclusion: 'success' },
          { name: 'Build and publish Docker images', status: 'completed', conclusion: 'success' },
          { name: 'Package v2 release assets', status: 'completed', conclusion: 'success' },
          { name: 'Publish GitHub Release', status: 'completed', conclusion: 'failure' },
        ],
        artifactsOverride: [
          { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T10:05:00Z' },
          { id: 1002, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T10:06:00Z' },
          { id: 1003, name: `v2-release-bundle-${releaseTag}`, size_in_bytes: 60000, created_at: '2026-12-10T10:07:00Z' },
        ],
      })
    );
    expect(postPackage.release_bundle_artifact_id).toBe('1003');
    expect(postPackage.allow_fresh_oci_build).toBe(false);

    // Valid pre-OCI failure (Inspect failed): allows fresh OCI build ONLY after registry absent probe.
    const preOciJobs = [
      { name: 'Release preflight', status: 'completed', conclusion: 'success' },
      { name: 'Build release assets', status: 'completed', conclusion: 'success' },
      { name: 'Inspect GitHub Release state', status: 'completed', conclusion: 'failure' },
      { name: 'Build and publish Docker images', status: 'completed', conclusion: 'skipped' },
    ];
    const preOciArtifacts = [
      { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T10:05:00Z' },
    ];
    const preOci = await verifyV2RecoverySource(
      makeFixture({ jobsOverride: preOciJobs, artifactsOverride: preOciArtifacts })
    );
    expect(preOci.release_assets_artifact_id).toBe('1001');
    expect(preOci.embedded_candidate_artifact_id).toBe('');
    expect(preOci.allow_fresh_oci_build).toBe(true);

    // T01 / F01: Resuming from a failed recovery checkpoint run verifies checkpoint run + artifacts and forces allow_fresh_oci_build=false!
    const withCheckpoint = await verifyV2RecoverySource(
      makeFixture({
        jobsOverride: preOciJobs,
        artifactsOverride: preOciArtifacts,
        includeCheckpoint: true,
        cpRunOverride: { run_attempt: 2, run_started_at: '2026-12-10T12:00:00Z' },
        cpArtifactsOverride: [
          { id: 2001, name: `embedded-recovery-checkpoint-${releaseTag}`, size_in_bytes: 9000, created_at: '2026-12-10T12:05:00Z' },
          { id: 2002, name: `embedded-recovery-oci-slim-${releaseTag}`, size_in_bytes: 120000, created_at: '2026-12-10T12:05:30Z' },
          { id: 2003, name: `embedded-recovery-oci-full-${releaseTag}`, size_in_bytes: 140000, created_at: '2026-12-10T12:06:00Z' },
        ],
      })
    );
    expect(withCheckpoint).toMatchObject({
      failed_run_id: failedRunId,
      failed_run_attempt: 1,
      allow_fresh_oci_build: false,
      checkpoint_run_id: checkpointRunId,
      checkpoint_run_attempt: 2,
      checkpoint_head_sha: dispatchV2Sha,
      checkpoint_artifact_id: '2001',
      checkpoint_oci_slim_artifact_id: '2002',
      checkpoint_oci_full_artifact_id: '2003',
    });

    // Reject checkpoint run pointing to wrong workflow, non-v2 branch, success conclusion, or missing checkpoint OCI archive.
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          jobsOverride: preOciJobs,
          artifactsOverride: preOciArtifacts,
          includeCheckpoint: true,
          cpRunOverride: { path: '.github/workflows/release.yml' },
        })
      )
    ).rejects.toThrow(/release-publish-recovery\.yml/);
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          jobsOverride: preOciJobs,
          artifactsOverride: preOciArtifacts,
          includeCheckpoint: true,
          cpRunOverride: { head_branch: 'main' },
        })
      )
    ).rejects.toThrow(/head_branch.*must be v2/);
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          jobsOverride: preOciJobs,
          artifactsOverride: preOciArtifacts,
          includeCheckpoint: true,
          cpRunOverride: { conclusion: 'success' },
        })
      )
    ).rejects.toThrow(/conclusion=failure/);
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          jobsOverride: preOciJobs,
          artifactsOverride: preOciArtifacts,
          includeCheckpoint: true,
          cpArtifactsOverride: [
            { id: 2001, name: `embedded-recovery-checkpoint-${releaseTag}`, size_in_bytes: 9000, created_at: '2026-12-10T11:05:00Z' },
            { id: 2002, name: `embedded-recovery-oci-slim-${releaseTag}`, size_in_bytes: 120000, created_at: '2026-12-10T11:05:30Z' },
          ],
        })
      )
    ).rejects.toThrow(/missing required artifact "embedded-recovery-oci-full-v2\.0\.0-beta\.5"/);

    // T06 / F03: Attempt-level provenance — reject cross-attempt job mixing, duplicate artifact names, stale pre-attempt artifacts, and missing run_started_at on attempt > 1.
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          runOverride: { run_attempt: 2, run_started_at: '2026-12-10T12:00:00Z' },
          jobsOverride: [
            { name: 'Release preflight', status: 'completed', conclusion: 'success', run_attempt: 1 },
            { name: 'Build release assets', status: 'completed', conclusion: 'success', run_attempt: 2 },
            { name: 'Inspect GitHub Release state', status: 'completed', conclusion: 'failure', run_attempt: 2 },
          ],
          artifactsOverride: [
            { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T12:05:00Z' },
          ],
        })
      )
    ).rejects.toThrow(/Cross-attempt job mixing detected/);

    // Stale artifact from attempt 1 (created_at < attempt 2 run_started_at) MUST fail closed!
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          runOverride: { run_attempt: 2, run_started_at: '2026-12-10T12:00:00Z' },
          jobsOverride: preOciJobs,
          artifactsOverride: [
            { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T12:05:00Z' },
            { id: 1002, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T10:06:00Z' },
          ],
        })
      )
    ).rejects.toThrow(/predates verified attempt 2.*refusing stale cross-attempt artifact/);

    // Duplicate artifact names across attempts MUST fail closed!
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          artifactsOverride: [
            { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T10:05:00Z' },
            { id: 1002, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T10:06:00Z' },
            { id: 1099, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T10:07:00Z' },
          ],
        })
      )
    ).rejects.toThrow(/duplicate\/multi-attempt artifact name collision/);

    // Missing run_started_at on run_attempt > 1 MUST fail closed!
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          runOverride: { run_attempt: 2, run_started_at: '' },
        })
      )
    ).rejects.toThrow(/run_attempt=2 without run_started_at/);

    // Clean run_attempt=2 where all jobs match attempt 2 and all artifacts postdate attempt 2 start succeeds!
    const cleanAttempt2 = await verifyV2RecoverySource(
      makeFixture({
        runOverride: { run_attempt: 2, run_started_at: '2026-12-10T12:00:00Z' },
        artifactsOverride: [
          { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T12:05:00Z' },
          { id: 1002, name: `embedded-candidate-${releaseTag}`, size_in_bytes: 8000, created_at: '2026-12-10T12:06:00Z' },
        ],
      })
    );
    expect(cleanAttempt2.failed_run_attempt).toBe(2);

    // Missing / non-numeric failed_run_id, non-failed run, wrong SHA, wrong workflow/event/branch, expired artifact -> REJECT
    await expect(
      verifyV2RecoverySource({ ...makeFixture(), failedRunId: '' })
    ).rejects.toThrow(/failed_run_id must be a positive decimal integer/);
    await expect(
      verifyV2RecoverySource(makeFixture({ runOverride: { conclusion: 'success' } }))
    ).rejects.toThrow(/conclusion=failure/);
    await expect(
      verifyV2RecoverySource(makeFixture({ runOverride: { head_sha: 'b'.repeat(40) } }))
    ).rejects.toThrow(/head_sha.*does not match/);
    await expect(
      verifyV2RecoverySource(makeFixture({ runOverride: { path: '.github/workflows/pr-check.yml' } }))
    ).rejects.toThrow(/\.github\/workflows\/release\.yml/);
    await expect(
      verifyV2RecoverySource(makeFixture({ runOverride: { event: 'workflow_dispatch' } }))
    ).rejects.toThrow(/triggered by tag push/);
    await expect(
      verifyV2RecoverySource(makeFixture({ runOverride: { head_branch: 'v2.0.0-beta.4' } }))
    ).rejects.toThrow(/head_branch.*does not match/);
    await expect(
      verifyV2RecoverySource(makeFixture({ workflowOverride: { state: 'disabled_manually' } }))
    ).rejects.toThrow(/not the active Build and Release workflow/);
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          jobsOverride: [
            { name: 'Release preflight', status: 'completed', conclusion: 'success' },
            { name: 'Build release assets', status: 'completed', conclusion: 'failure' },
          ],
        })
      )
    ).rejects.toThrow(/Build release assets must have succeeded/);
    await expect(
      verifyV2RecoverySource(makeFixture({ artifactDetailOverride: { 1002: { expired: true } } }))
    ).rejects.toThrow(/failed provenance verification/);
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          artifactDetailOverride: {
            1001: { workflow_run: { id: Number(failedRunId), head_sha: 'c'.repeat(40) } },
          },
        })
      )
    ).rejects.toThrow(/failed provenance verification/);

    // T07 / F05: Missing embedded-candidate after Docker succeeded cites minimum recovery contract explicitly.
    await expect(
      verifyV2RecoverySource(
        makeFixture({
          artifactsOverride: [
            { id: 1001, name: `release-assets-${releaseTag}`, size_in_bytes: 50000, created_at: '2026-12-10T10:05:00Z' },
          ],
        })
      )
    ).rejects.toThrow(/Minimum v2 Beta recovery contract/);

    // T07 / F05: Historical pre-MWN (Linux-only), single-arch slot, pre-slot, and ephemeral-key release-assets fail closed with explicit minimum recovery contract diagnostics!
    const completeAssets = [
      'management.html',
      'release-notes.md',
      `cpamp-slot_${releaseTag}_linux_amd64.tar.gz`,
      `cpamp-slot_${releaseTag}_linux_arm64.tar.gz`,
      `native/cpamp-native-v2_${releaseTag}_linux_amd64.tar.gz`,
      `native/cpamp-native-v2_${releaseTag}_linux_arm64.tar.gz`,
      `native/cpamp-native-v2_${releaseTag}_darwin_amd64.tar.gz`,
      `native/cpamp-native-v2_${releaseTag}_darwin_arm64.tar.gz`,
      `native/cpamp-native-v2_${releaseTag}_windows_amd64.zip`,
      `native/cpamp-native-v2_${releaseTag}_windows_arm64.zip`,
    ];
    expect(verifyV2ReleaseAssetsLayout(completeAssets, releaseTag).native_archives).toHaveLength(6);
    expect(() =>
      verifyV2ReleaseAssetsLayout(
        completeAssets.filter((f) => !f.includes('darwin') && !f.includes('windows')),
        releaseTag
      )
    ).toThrow(/missing 4\/6 MWN 6-platform native archive.*Minimum v2 Beta recovery contract/);
    expect(() =>
      verifyV2ReleaseAssetsLayout(
        completeAssets.filter((f) => !f.includes('cpamp-slot_v2.0.0-beta.5_linux_arm64')),
        releaseTag
      )
    ).toThrow(/missing 1\/2 dual-arch slot archive.*Minimum v2 Beta recovery contract/);
    expect(() =>
      verifyV2ReleaseAssetsLayout([...completeAssets, 'ephemeral-slot-signing-key.pub.json'], releaseTag)
    ).toThrow(/ephemeral slot signing key.*production-signed slot/);
    expect(MINIMUM_V2_RECOVERY_CONTRACT).toContain('6-platform MWN native');
    expect(MINIMUM_V2_RECOVERY_CONTRACT).toContain('dual-arch production-signed slot');
    expect(MINIMUM_V2_RECOVERY_CONTRACT).toContain('OCI layout archive');

    // T01 / F01: Checkpoint directory verification validates all cryptographic bindings and rejects any tampered field.
    const cpDir = mkdtempSync(path.join(tmpdir(), 'cpamp-v2-checkpoint-verify-'));
    try {
      const sha256Of = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');
      const slimTar = Buffer.from('verified-slim-oci-tar-bytes');
      const fullTar = Buffer.from('verified-full-oci-tar-bytes');
      const composeText = 'services:\n  cpamp:\n    image: seakee/cpamp:2.0.0-beta.5-full\n';
      const composeSha = sha256Of(Buffer.from(composeText));
      const slimDigest = 'sha256:' + '1'.repeat(64);
      const fullDigest = 'sha256:' + '2'.repeat(64);
      const pairing = {
        schema_version: 2,
        version: releaseTag,
        source_commit: releaseSha,
        platforms: ['linux/amd64', 'linux/arm64'],
        compose: {
          filename: 'docker-compose.v2-embedded.yml',
          sha256: composeSha,
          size: Buffer.byteLength(composeText),
        },
        cpa: {
          version: '8.1.12',
          artifacts: {
            'linux/amd64': { artifact_id: 'sha256:' + '3'.repeat(64) },
            'linux/arm64': { artifact_id: 'sha256:' + '4'.repeat(64) },
          },
        },
        fullweb: { manifest_sha256: 'sha256:' + '3'.repeat(64) },
        api_contract: { sha256: 'sha256:' + '4'.repeat(64) },
        images: {
          slim: {
            repository: 'seakee/cpamp',
            tag: '2.0.0-beta.5',
            manifest_digest: slimDigest,
            image_ref: `seakee/cpamp:2.0.0-beta.5@${slimDigest}`,
            platforms: {
              'linux/amd64': {
                manifest_digest: 'sha256:' + '5'.repeat(64),
                image_config_digest: 'sha256:' + '6'.repeat(64),
                release_provenance_sha256: 'sha256:' + '7'.repeat(64),
              },
              'linux/arm64': {
                manifest_digest: 'sha256:' + '8'.repeat(64),
                image_config_digest: 'sha256:' + '9'.repeat(64),
                release_provenance_sha256: 'sha256:' + 'a'.repeat(64),
              },
            },
          },
          full: {
            repository: 'seakee/cpamp',
            tag: '2.0.0-beta.5-full',
            manifest_digest: fullDigest,
            image_ref: `seakee/cpamp:2.0.0-beta.5-full@${fullDigest}`,
            platforms: {
              'linux/amd64': {
                manifest_digest: 'sha256:' + 'b'.repeat(64),
                image_config_digest: 'sha256:' + 'c'.repeat(64),
                release_provenance_sha256: 'sha256:' + 'd'.repeat(64),
              },
              'linux/arm64': {
                manifest_digest: 'sha256:' + 'e'.repeat(64),
                image_config_digest: 'sha256:' + 'f'.repeat(64),
                release_provenance_sha256: 'sha256:' + '0'.repeat(64),
              },
            },
          },
        },
      };
      const pairingRaw = JSON.stringify(pairing, null, 2);
      const evidence = {
        schemaVersion: 2,
        sourceCommitClaim: releaseSha,
        images: {
          slim: {
            archive: 'slim.oci.tar',
            archiveSHA256: sha256Of(slimTar),
            archiveSize: slimTar.length,
            manifestDigest: slimDigest,
          },
          full: {
            archive: 'full.oci.tar',
            archiveSHA256: sha256Of(fullTar),
            archiveSize: fullTar.length,
            manifestDigest: fullDigest,
          },
        },
      };
      const checkpoint = {
        schema_version: 1,
        original_failed_run_id: failedRunId,
        recovery_run_id: checkpointRunId,
        recovery_run_attempt: 2,
        release_tag: releaseTag,
        release_sha: releaseSha,
        slim_digest: slimDigest,
        full_digest: fullDigest,
        pairing_sha256: sha256Of(Buffer.from(pairingRaw)),
        compose_sha256: composeSha,
        slim_oci_tar_sha256: sha256Of(slimTar),
        full_oci_tar_sha256: sha256Of(fullTar),
        slim_oci_tar_size: slimTar.length,
        full_oci_tar_size: fullTar.length,
      };
      writeFileSync(path.join(cpDir, 'recovery-checkpoint.json'), JSON.stringify(checkpoint, null, 2));
      writeFileSync(path.join(cpDir, 'embedded-release-pairing.json'), pairingRaw);
      writeFileSync(path.join(cpDir, 'docker-compose.v2-embedded.yml'), composeText);
      writeFileSync(path.join(cpDir, 'candidate-evidence.json'), JSON.stringify(evidence, null, 2));
      writeFileSync(path.join(cpDir, 'slim.oci.tar'), slimTar);
      writeFileSync(path.join(cpDir, 'full.oci.tar'), fullTar);

      const verifiedCp = verifyV2RecoveryCheckpoint({
        checkpointDir: cpDir,
        releaseTag,
        releaseSha,
        failedRunId,
        recoveryCheckpointRunId: checkpointRunId,
        checkpointRunAttempt: 2,
        requireOciArchives: true,
      });
      expect(verifiedCp.slim_digest).toBe(slimDigest);
      expect(verifiedCp.full_digest).toBe(fullDigest);
      expect(
        verifyV2OciArchiveAgainstEvidence({
          ociPath: path.join(cpDir, 'full.oci.tar'),
          role: 'full',
          evidence,
          pairing,
        }).archive_size
      ).toBe(fullTar.length);
      // Verify CLI modes (--verify-checkpoint-dir, --verify-oci-archive, --verify-release-assets-dir)
      const cpCli = spawnSync(
        process.execPath,
        [
          'bin/release/verify-v2-recovery-source.mjs',
          '--verify-checkpoint-dir',
          cpDir,
          '--tag',
          releaseTag,
          '--sha',
          releaseSha,
          '--failed-run-id',
          failedRunId,
          '--recovery-checkpoint-run-id',
          checkpointRunId,
          '--checkpoint-run-attempt',
          '2',
        ],
        { cwd: repoRoot, encoding: 'utf8' }
      );
      expect(cpCli.status, cpCli.stderr).toBe(0);
      const ociCli = spawnSync(
        process.execPath,
        [
          'bin/release/verify-v2-recovery-source.mjs',
          '--verify-oci-archive',
          path.join(cpDir, 'full.oci.tar'),
          '--role',
          'full',
          '--evidence',
          path.join(cpDir, 'candidate-evidence.json'),
          '--pairing',
          path.join(cpDir, 'embedded-release-pairing.json'),
        ],
        { cwd: repoRoot, encoding: 'utf8' }
      );
      expect(ociCli.status, ociCli.stderr).toBe(0);
      const assetsDir = path.join(cpDir, 'release-assets');
      mkdirSync(path.join(assetsDir, 'native'), { recursive: true });
      for (const rel of completeAssets) {
        writeFileSync(path.join(assetsDir, rel), 'fixture');
      }
      const assetsCli = spawnSync(
        process.execPath,
        [
          'bin/release/verify-v2-recovery-source.mjs',
          '--verify-release-assets-dir',
          assetsDir,
          '--tag',
          releaseTag,
        ],
        { cwd: repoRoot, encoding: 'utf8' }
      );
      expect(assetsCli.status, assetsCli.stderr).toBe(0);
      rmSync(path.join(assetsDir, `native/cpamp-native-v2_${releaseTag}_windows_arm64.zip`));
      const missingMwnCli = spawnSync(
        process.execPath,
        [
          'bin/release/verify-v2-recovery-source.mjs',
          '--verify-release-assets-dir',
          assetsDir,
          '--tag',
          releaseTag,
        ],
        { cwd: repoRoot, encoding: 'utf8' }
      );
      expect(missingMwnCli.status).not.toBe(0);
      expect(missingMwnCli.stderr).toContain('MWN 6-platform native archive');
      expect(missingMwnCli.stderr).toContain('Minimum v2 Beta recovery contract');

      // Reject wrong original_failed_run_id or wrong checkpointRunAttempt
      expect(() =>
        verifyV2RecoveryCheckpoint({
          checkpointDir: cpDir,
          releaseTag,
          releaseSha,
          failedRunId: '111111111',
          recoveryCheckpointRunId: checkpointRunId,
          checkpointRunAttempt: 2,
        })
      ).toThrow(/original_failed_run_id.*does not match/);
      expect(() =>
        verifyV2RecoveryCheckpoint({
          checkpointDir: cpDir,
          releaseTag,
          releaseSha,
          failedRunId,
          recoveryCheckpointRunId: checkpointRunId,
          checkpointRunAttempt: 3,
        })
      ).toThrow(/recovery_run_attempt.*does not match/);

      // Reject altered full.oci.tar bytes
      writeFileSync(path.join(cpDir, 'full.oci.tar'), Buffer.from('corrupted-full-oci-tar-bytes'));
      expect(() =>
        verifyV2RecoveryCheckpoint({
          checkpointDir: cpDir,
          releaseTag,
          releaseSha,
          failedRunId,
          recoveryCheckpointRunId: checkpointRunId,
          checkpointRunAttempt: 2,
          requireOciArchives: true,
        })
      ).toThrow(/SHA-256 mismatch/);
    } finally {
      rmSync(cpDir, { recursive: true, force: true });
    }
  });

  it('scopes Telegram secrets to the delivery step', () => {
    const workflow = readWorkflow('release.yml');
    const notifyJob = jobBlock(workflow, 'notify_telegram');
    const stepsOffset = notifyJob.indexOf('\n    steps:');
    const jobConfiguration = notifyJob.slice(0, stepsOffset);
    const deliveryStep = notifyJob.slice(notifyJob.indexOf('- name: Send Telegram'));

    expect(jobConfiguration).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(jobConfiguration).not.toContain('TELEGRAM_CHAT_ID');
    expect(deliveryStep).toContain('TELEGRAM_BOT_TOKEN: ${{ secrets.TELEGRAM_BOT_TOKEN }}');
    expect(deliveryStep).toContain('TELEGRAM_CHAT_ID: ${{ secrets.TELEGRAM_CHAT_ID }}');
  });

  it('keeps published Release reruns idempotent and fail-closed', () => {
    const workflow = readWorkflow('release.yml');
    const inspectJob = jobBlock(workflow, 'inspect_github_release');
    const dockerJob = jobBlock(workflow, 'build_and_push_docker');
    const packageJob = jobBlock(workflow, 'package_release_assets');
    const publishJob = jobBlock(workflow, 'publish_github_release');

    expect(inspectJob).toContain('name: Resolve GitHub Release state');
    expect(inspectJob).toContain('bin/release/verify-published-release.mjs');
    expect(inspectJob).toContain('--allow-missing-assets "${allow_missing}"');
    expect(inspectJob).toContain('only missing assets will be uploaded');
    expect(inspectJob).toContain('matching_release_count');
    expect(inspectJob).toContain('multiple entries for ${RELEASE_TAG}');
    expect(dockerJob).toContain('- inspect_github_release');
    expect(packageJob).toContain('- inspect_github_release');
    expect(packageJob).toContain('- build_and_push_docker');
    expect(publishJob).toContain('- inspect_github_release');
    expect(publishJob).toContain('- package_release_assets');
    expect(publishJob).toContain("V1_PUBLISH: ${{ needs.inspect_github_release.outputs.publish }}");
    expect(publishJob).toContain("V2_PUBLISH: ${{ needs.package_release_assets.outputs.publish }}");
    expect(publishJob).toContain("if: steps.target.outputs.publish == 'true'");
    expect(workflow.indexOf('  inspect_github_release:')).toBeLessThan(
      workflow.indexOf('  build_and_push_docker:')
    );
    expect(inspectJob).toContain('overwrite_files: false');
    expect(packageJob).toContain('overwrite_files: false');
  });

  it('uploads every new Release as a draft and publishes only after verification', () => {
    const workflow = readWorkflow('release.yml');
    const inspectJob = jobBlock(workflow, 'inspect_github_release');
    const packageJob = jobBlock(workflow, 'package_release_assets');
    const publishJob = jobBlock(workflow, 'publish_github_release');

    expect(inspectJob).toContain('contents: write');
    expect(inspectJob).toContain('verification_mode=draft');
    expect(inspectJob).toContain('draft: true');
    expect(inspectJob).toContain('Resolve prepared GitHub Release id');
    expect(inspectJob).toContain('release_id: ${{ steps.prepared_release.outputs.release_id }}');
    expect(inspectJob).toContain('Verify prepared draft Release');
    expect(inspectJob).toContain('/releases/${RELEASE_ID}');
    expect(packageJob).toContain('contents: write');
    expect(packageJob).toContain('draft: true');
    expect(packageJob).toContain('Verify prepared v2 draft Release');
    expect(publishJob).toContain('Publish verified draft GitHub Release');
    expect(publishJob).toContain(
      "if: steps.target.outputs.publish == 'true' && steps.target.outputs.finalize == 'true'"
    );
    expect(publishJob).toContain('--request PATCH');
    expect(publishJob).toContain(
      'RELEASE_ID: ${{ steps.target.outputs.release_id }}'
    );
    expect(publishJob).toContain(
      '"${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/${RELEASE_ID}"'
    );
    expect(publishJob).not.toContain('/releases/tags/${RELEASE_TAG}');
    expect(publishJob).toContain('draft: false');
    expect(publishJob).toContain('--mode published');
    expect(publishJob).toContain(
      'Verified draft GitHub Release published after all assets were uploaded.'
    );
    expect(inspectJob).toContain('echo "state=${verification_mode}"');
    expect(inspectJob).toContain('echo "state=missing"');
  });

  it('prevents automatic Telegram delivery on workflow reruns', () => {
    const workflow = readWorkflow('release.yml');
    const notifyJob = jobBlock(workflow, 'notify_telegram');

    expect(notifyJob).toContain('github.run_attempt == 1');
    expect(notifyJob).toContain('run: bash bin/release/send-telegram-release.sh');
    expect(telegramScript).not.toContain('--retry');
    expect(telegramScript).not.toContain('--retry-all-errors');
  });

  it('preserves false-valued GitHub API booleans during release recovery', () => {
    const workflow = readWorkflow('release-publish-recovery.yml');
    const booleanFilter = 'if type == "boolean" then tostring else empty end';

    expect(workflow).toContain(`.expired | ${booleanFilter}`);
    expect(workflow.match(new RegExp(`\\.draft \\| ${booleanFilter}`, 'g'))).toHaveLength(2);
    expect(workflow).not.toMatch(/\.(?:expired|draft)\s*\/\/\s*empty/);
  });

  it('allows release recovery to revalidate its prepared draft before publishing images', () => {
    const workflow = readWorkflow('release-publish-recovery.yml');
    const dockerJob = jobBlock(workflow, 'build_and_push_docker');
    const stepsOffset = dockerJob.indexOf('\n    steps:');
    const jobConfiguration = dockerJob.slice(0, stepsOffset);

    expect(jobConfiguration).toContain('contents: write');
    expect(jobConfiguration).toContain('packages: write');
    expect(dockerJob).toContain(
      'name: Revalidate prepared GitHub Release before registry mutation'
    );
    expect(dockerJob).toContain(
      '"${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/${RELEASE_ID}"'
    );
  });

  it('provides a validated explicit Telegram recovery workflow', () => {
    const workflow = readWorkflow('release-telegram-recovery.yml');
    const notifyJob = jobBlock(workflow, 'notify');
    const stepsOffset = notifyJob.indexOf('\n    steps:');
    const jobConfiguration = notifyJob.slice(0, stepsOffset);
    const deliveryStep = notifyJob.slice(notifyJob.indexOf('- name: Send Telegram'));

    expect(workflow).toContain('workflow_dispatch:');
    expect(workflow).toContain('confirm_resend:');
    expect(workflow).toContain('type: boolean');
    expect(notifyJob).toContain('refs/heads/main');
    expect(notifyJob).toContain('refs/heads/v2');
    expect(notifyJob).toContain('name: Validate tagged release provenance');
    expect(notifyJob).not.toContain('git checkout --detach');
    expect(notifyJob).toContain('git merge-base --is-ancestor "${RELEASE_SHA}" origin/main');
    expect(notifyJob).toContain('git merge-base --is-ancestor "${release_dev_sha}" origin/dev');
    expect(notifyJob).toContain('git merge-base --is-ancestor "${RELEASE_SHA}" origin/v2');
    expect(notifyJob).toContain('--main-ref "${RELEASE_SHA}"');
    expect(notifyJob).toContain('--dev-ref "${release_dev_sha}"');
    expect(notifyJob).toContain('--allow-v2-beta');
    expect(notifyJob).toContain('--allow-v2-ancestor');
    expect(notifyJob).toContain('"docs/release-notes/${RELEASE_TAG}-ja.md"');
    expect(notifyJob).toContain('git show "${release_sha}:docs/release-posts/');
    expect(notifyJob).toContain('--mode metadata');
    expect(notifyJob).toContain('--dry-run false');
    expect(jobConfiguration).not.toContain('TELEGRAM_BOT_TOKEN');
    expect(jobConfiguration).not.toContain('TELEGRAM_CHAT_ID');
    expect(deliveryStep).toContain("TELEGRAM_STRICT: 'true'");
    expect(deliveryStep).toContain(
      'RELEASE_POST_PATH: ${{ steps.release_source.outputs.release_post }}'
    );
    expect(deliveryStep).toContain('run: bash bin/release/send-telegram-release.sh');
  });

  it('does not retain the main-only standalone Demo and Docs workflow', () => {
    expect(existsSync(path.join(workflowDir, 'demo-docs-check.yml'))).toBe(false);
  });

  // The demo and docs moved to cpamp-demo.seakee.dev / cpamp-docs.seakee.dev;
  // the legacy Pages origin keeps working only through the static redirect site.
  it('publishes the legacy Pages redirect site from main alone', () => {
    const workflow = parseYaml(readWorkflow('demo-pages.yml'));
    const build = workflow.jobs.build;
    const upload = build.steps.find((step) => step.uses?.startsWith('actions/upload-pages-artifact'));
    const checkout = build.steps.find((step) => step.uses?.startsWith('actions/checkout'));

    expect(workflow.on.push.branches).toEqual(['main']);
    expect(Object.keys(workflow.on)).not.toContain('pull_request');
    expect(workflow.concurrency).toEqual({ group: 'pages', 'cancel-in-progress': false });
    expect(workflow.permissions).toEqual({
      contents: 'read',
      pages: 'write',
      'id-token': 'write',
    });
    expect(upload.with.path).toBe('dist/pages');
    expect(checkout.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
    expect(upload.uses).toMatch(/^actions\/upload-pages-artifact@[0-9a-f]{40}$/);
    expect(build.steps.map((step) => step.run ?? '').join('\n')).toContain(
      'cp -R bin/pages-redirect/. dist/pages/'
    );
    for (const step of build.steps.filter((entry) => entry.run)) {
      expect(step.run).not.toContain('npm ci');
      expect(step.run).not.toContain('docs');
      expect(step.run).not.toContain('build:demo');
    }
    for (const file of ['index.html', '404.html', '.nojekyll']) {
      expect(existsSync(path.join(repoRoot, 'bin', 'pages-redirect', file)), file).toBe(true);
    }
  });

  it('keeps GitHub Actions dependency updates on the integration branch', () => {
    expect(dependabotConfig).toContain('package-ecosystem: github-actions');
    expect(dependabotConfig).toContain('target-branch: dev');
    expect(dependabotConfig).toContain('interval: weekly');
  });
});
