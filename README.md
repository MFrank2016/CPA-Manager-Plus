<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="logo-white.svg">
  <img src="logo.svg" alt="CPAMP" width="480">
</picture>

# CPAMP

[![Release](https://img.shields.io/github/v/release/cpamp-hq/cpamp?style=flat-square)](https://github.com/cpamp-hq/cpamp/releases/latest)
[![License](https://img.shields.io/github/license/cpamp-hq/cpamp?style=flat-square&color=blue)](LICENSE)
[![Docker Pulls](https://img.shields.io/docker/pulls/seakee/cpamp?style=flat-square)](https://hub.docker.com/r/seakee/cpamp)
[![Stars](https://img.shields.io/github/stars/cpamp-hq/cpamp?style=flat-square&label=stars)](https://github.com/cpamp-hq/cpamp/stargazers)

A self-hosted management panel and AI gateway observability dashboard for CPA / CLIProxyAPI, covering requests, token cost, quotas, redacted failure diagnosis, and account health.

Operate providers, credentials, OAuth, plugins, and gateway config in one local console with persistent SQLite request history, cost analytics, and account automation.

[Homepage](https://cpamp.seakee.dev/) ｜ [中文](README_CN.md) ｜ [日本語](README_JA.md) ｜ [v2 Live Demo](https://cpamp-demo.seakee.dev/v2/) ｜ [v2 Docs](https://cpamp-docs.seakee.dev/next/en/) ｜ [1.x Stable Docs](https://cpamp-docs.seakee.dev/en/) ｜ [Quick Start](#quick-start)

</div>

> **Sponsor:** Interested in sponsoring CPAMP? [Become a sponsor](mailto:seakee23@gmail.com?subject=CPAMP%20Sponsorship) · [Telegram](https://t.me/cpa_mp)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/v2/dashboard-dark.webp">
    <img src="img/v2/dashboard-light.webp" alt="CPAMP v2 dashboard showing gateway overview, client traffic, and health indicators" width="840">
  </picture>
</p>

## Deployment Modes & Single-Image Architecture

| Option | Best for | Entry & Runtime |
| --- | --- | --- |
| **CPAMP Full Mode (v2)** | Request history, cost analytics, inspection, automation, and plugin open-access | Single container (`:18317`) or 6-platform Native package; installation-specific prefixes |
| **CPAMP Lightweight Panel** | Replacing the CPA UI with a single HTML file and no extra service or DB | Served directly at CPA `:8317/management.html` |
| **Official CPAMC** | Keeping the upstream [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center) UI | Served directly at CPA `:8317/management.html` |
| **CPAMP 1.x Stable (`maint/1.14`)** | Existing production 1.x stacks (maintenance-only; no new features) | Legacy Manager Server `:18317/management.html` |

In v2, `cpamp-launcher` runs as PID 1 and supervises CPA `v8`, Manager Server, and Ingress behind a single public port (`:18317`) and a single `/data` volume, keeping internal ports (`8317`, `18319`, `9081`) private. Choose `full` (`-full` image tag, bundling pinned CPA `v8.1.29` on `dev` and `v8.1.12` on published `v2.0.0-beta.3`–`beta.7`) or `slim` (tag without `-full`, connecting to existing CPA `>= v8.0.55`). First-time setup supports **New Managed** (bundled CPA), **Adopt** (take over a qualified existing CPA), or **External** (independently operated CPA `>= v8.0.55`).

> **Release Status:** CPAMP v2 is currently in prerelease (`v2.0.0-beta.7` published, heading to `v2.0.0-rc.1`). Docker `:latest` and GitHub `releases/latest` remain on `1.x Stable` until v2 GA.

## Quick Start

> **Red-Line Warning:** NEVER mount a 1.x `/data` volume directly into a v2 container. UID ownership (`10002:10002`) and schemas differ; use `bin/upgrade-cpamp-v2.sh` for offline preflight, copy-in, and reconciliation instead.

### Docker (v2 Single-Image)

Set `CPAMP_VERSION` to a published v2 tag without the leading `v` (for example `2.0.0-beta.7`) and `CPAMP_PUBLIC_ORIGIN` to the externally reachable `http(s)://host[:port]`. Multi-arch images (`linux/amd64`, `linux/arm64`) are published on `seakee/cpamp` and `ghcr.io/cpamp-hq/cpamp`.

```bash
docker run -d \
  --name cpamp \
  --restart unless-stopped \
  --stop-timeout 150 \
  -p 18317:18317 \
  -v cpamp-data:/data \
  -e CPAMP_PUBLIC_ORIGIN="$CPAMP_PUBLIC_ORIGIN" \
  seakee/cpamp:"${CPAMP_VERSION}-full"
docker exec -u 10002:10002 cpamp cpamp initialize
```

- Open the short-lived **Handoff** link printed by `cpamp initialize`, complete setup, and save the one-time first Client Key shown at completion.
- Management and inference receive independent random prefixes (`controlBasePath` / `inferenceBasePath`); `/management.html` is **not** a Full Web entry point.
- Inspect saved access URLs read-only anytime with `docker exec -u 10002:10002 cpamp cpamp access show`.
- Never pass `--init` or `--pid=host`, never mount `docker.sock`, and never publish internal ports (`8317`, `18319`, `9081`).
- For Compose (`docker-compose.yml`) or host-directory bind storage (`docker-compose.bind.yml` + `bin/cpamp-docker-storage.sh`), see the [v2 Docker Guide](https://cpamp-docs.seakee.dev/next/en/deployment/docker.html).

### Native Packages (6 Platforms)

Full v2 native bundles ship for `linux/amd64`, `linux/arm64`, `darwin/amd64`, `darwin/arm64`, `windows/amd64`, and `windows/arm64` on [GitHub Releases](https://github.com/cpamp-hq/cpamp/releases). On Linux, install and start with `sudo /opt/cpamp/cpampctl install --home /opt/cpamp && sudo systemctl start cpamp.service`, then run `sudo env USAGE_DATA_DIR=/opt/cpamp/data /opt/cpamp/bin/cpamp initialize`; use `cpampctl` (macOS/Linux) or `cpampctl.ps1` (Windows) for `start`/`stop`/`status`/`logs`. Online slot self-updates and managed CPA online updates are **Linux-only**; macOS and Windows upgrade by backing up `data.key` and `/data` (or `data/`) and replacing the full archive. See the [v2 Native Guide](https://cpamp-docs.seakee.dev/next/en/deployment/native.html).

<details>
<summary>Panel Lite (<code>management.html</code>) &amp; 1.x Stable Maintenance Exit</summary>

- **Panel Lite**: Download `management.html` from Releases and mount it on CPA `:8317/management.html` with no extra service or database ([Panel Lite Guide](https://cpamp-docs.seakee.dev/next/en/deployment/cpa-panel.html)).
- **1.x Stable (`maint/1.14`, maintenance-only)**: Use the 1.x installer (`CPAMP_DRY_RUN=1` previews without changes; see [1.x Installer Guide](https://cpamp-docs.seakee.dev/en/deployment/installer.html)):

```bash
curl -fsSLO https://raw.githubusercontent.com/cpamp-hq/cpamp/main/bin/install-cpamp.sh
bash install-cpamp.sh
```

</details>

## Upgrade from 1.x, Self-Updates & 2027-01-01 Compatibility

- **Offline 1.x → v2 Migration**: On Docker, run `bin/upgrade-cpamp-v2.sh` without `--confirm` first for a read-only preflight plan, then execute copy-in and reconciliation with `--confirm` (add `--authorize-cpa-stop-import` when importing a managed 1.x CPA; supports `--rollback` and leaves source 1.x volumes untouched). On Native, use `cpampctl migrate-from-v1` (omit `--confirm` on Linux, or pass `--dry-run` on macOS/Windows, before running with `--confirm`).
- **Self-Updates & 60s Trial Rollback**: Manager Server checks the isolated `update-index-v2.json` channel. On Docker and Linux Native, control-plane updates verify Ed25519-signed slot archives, replace the launcher in place via `unix.Exec`, and run a 60-second Trial Watchdog that automatically rolls back on health failure.
- **2027-01-01 00:00 UTC Upstream CPA `/v0/management` Removal**: Upstream CLIProxyAPI removes `/v0/management/*` on `2027-01-01 00:00 UTC`. CPAMP v2 (`dev`) has migrated all built-in management calls to `/v8/management/*`, retains `/v0/resource/plugins/*` for static plugin assets, and proxies plugin backend endpoints via `/v8/management/plugin-routes/*`. `1.x Stable` (`maint/1.14`) remains on `/v0/management/*` and must pin a compatible CPA release or migrate to v2 before that cutoff.

## Core Capabilities & Interface Previews

- **CPA Gateway & Client API Keys**: Configure Gemini, Codex, Claude, Vertex, xAI, and OpenAI-compatible providers, auth files, Sub2API OpenAI OAuth multi-account import, encrypted Client Keys (generated `cpamp_sk_…` or custom 8–256 ASCII values), observed vs pending/unknown mutation state, and independent management/inference prefixes.
- **Request Monitoring & Failure Diagnosis**: Persist CPA usage queue events in SQLite with realtime/account/key search, trace/latency/cache views, redacted failure evidence, and JSONL import/export ([Monitoring Demo](https://cpamp-demo.seakee.dev/v2/monitoring)).
- **Cost & Usage Analytics**: Break down calls, tokens, cost, latency, and failures across input, output, reasoning, cache, service-tier, and long-context semantics; sync prices from **`models.dev` first**, with LiteLLM, OpenRouter, and local overrides ([Usage Analytics Demo](https://cpamp-demo.seakee.dev/v2/usage-analytics)).
- **Account Health, Quota & Automation**: Inspect multi-provider quota windows and reset forecasts, schedule Codex & xAI health checks, apply controlled quota cooldowns, and triage failures in the action queue ([Accounts Demo](https://cpamp-demo.seakee.dev/v2/accounts)).
- **Third-Party Plugin Open-Access & Native OAuth Parity**: Supports Tier 1 zero-modification CPAMC same-origin compatibility on an opaque default surface plus Tier 2 optional `schemaVersion: 1` Extension Manifests with opt-in `@layer cpamp-base` native UI kit, lazy-mounted `account-detail` drawer tabs (rotated `channelToken` and 4-way gated actions), unified native OAuth grid with single-use verified re-auth, `logoDark`/localized branding, and hardened `/v8/management/plugin-routes/*` proxying. See [Plugin Development & Open-Access](https://cpamp-docs.seakee.dev/next/en/reference/plugin-development.html) and demos ([OAuth](https://cpamp-demo.seakee.dev/v2/oauth) · [Plugins](https://cpamp-demo.seakee.dev/v2/plugins)).
- **Production Operations**: Single-container Docker (`linux/amd64`, `linux/arm64`) and 6-platform Native bundles with local-only state and zero telemetry.

<table>
  <tr>
    <td align="center">
      <strong>Request Monitoring</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/monitoring-dark.webp"><img src="img/v2/monitoring-light.webp" alt="CPAMP v2 request monitoring and redacted failure diagnosis" width="420"></picture>
    </td>
    <td align="center">
      <strong>Cost &amp; Usage Analytics</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/usage-analytics-dark.webp"><img src="img/v2/usage-analytics-light.webp" alt="CPAMP v2 token usage and cost analytics with models.dev pricing" width="420"></picture>
    </td>
  </tr>
  <tr>
    <td align="center">
      <strong>Accounts, Quotas &amp; Plugin Branding</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/credential-quota-dark.webp"><img src="img/v2/credential-quota-light.webp" alt="CPAMP v2 accounts, quota windows, and plugin drawer integration" width="420"></picture>
    </td>
    <td align="center">
      <strong>Unified OAuth &amp; Plugin Ecosystem</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/oauth-plugins-dark.webp"><img src="img/v2/oauth-plugins-light.webp" alt="CPAMP v2 unified native OAuth and third-party plugin ecosystem" width="420"></picture>
    </td>
  </tr>
</table>

> **Demo Notice:** Both the [v2 Live Demo](https://cpamp-demo.seakee.dev/v2/) and [1.x Demo](https://cpamp-demo.seakee.dev/) use fictional synthetic data only; neither connects to or monitors a real CPA instance.

## Data, Privacy & Security

- **Zero Telemetry**: No phone-home telemetry, analytics SDKs, or account registration. Outbound calls occur only for the CPA gateway and user-configured/triggered actions (update checks, pinned CPA artifact fetch, OAuth, provider checks, plugin releases, model price sync).
- **Clean `/data` Backups**: Back up `usage.sqlite`, `usage.sqlite-wal`, `usage.sqlite-shm`, `data.key`, and `usage-archives/` together while stopped or checkpointed; `cpamp-launcher` enforces strict internal UID ownership inside `/data`.
- **Redacted Exports**: Normal APIs and JSONL exports emit redacted failure summaries, never raw failure response bodies or stored raw JSON.
- **Same-Origin Plugin Trust Boundary**: Enabled plugins render same-origin for CPAMC compatibility — enable only trusted plugins. Manager Server preserves non-sandbox response hardening (header allowlist, `Set-Cookie`/origin-wide directive stripping, `SAMEORIGIN`, `no-referrer`, `nosniff`, Fetch Metadata checks, and prefix-confined redirects).
- **Vulnerability Disclosure**: Suspect a security issue? [Report it privately](https://github.com/cpamp-hq/cpamp/security/advisories/new) per [SECURITY.md](SECURITY.md) — never post unpatched details in public issues.

## Documentation, Development & Release

| Task | Guide |
| --- | --- |
| Choose a panel or deployment mode | [Choosing A CPA Panel](https://cpamp-docs.seakee.dev/next/en/guide/choosing-a-panel.html) · [Panel Lite](https://cpamp-docs.seakee.dev/next/en/deployment/cpa-panel.html) |
| Deploy v2 via Docker or 6-platform Native | [v2 Docker Guide](https://cpamp-docs.seakee.dev/next/en/deployment/docker.html) · [v2 Native Guide](https://cpamp-docs.seakee.dev/next/en/deployment/native.html) |
| Upgrade v2 or migrate from 1.x | [Updating CPAMP (v2)](https://cpamp-docs.seakee.dev/next/en/operations/update.html) · [Migration From CPA-Manager](https://cpamp-docs.seakee.dev/next/en/migration/from-cpa-manager.html) |
| Build & integrate third-party plugins | [Third-Party Plugin Development & Open-Access](https://cpamp-docs.seakee.dev/next/en/reference/plugin-development.html) |
| Configure clients, providers, and accounts | [Client Access](https://cpamp-docs.seakee.dev/next/en/gateway/clients.html) · [AI Providers](https://cpamp-docs.seakee.dev/next/en/manual/ai-providers.html) · [Accounts](https://cpamp-docs.seakee.dev/next/en/manual/accounts.html) |
| Back up `/data`, reset admin key, or troubleshoot | [Backup](https://cpamp-docs.seakee.dev/next/en/operations/backup.html) · [Reset Admin Key](https://cpamp-docs.seakee.dev/next/en/operations/reset-admin-key.html) · [Troubleshooting](https://cpamp-docs.seakee.dev/next/en/troubleshooting/request-monitoring.html) |

```bash
# Web (apps/web)
npm install && npm run dev
npm run type-check && npm run lint && npm run test && npm run build

# Go services (apps/manager-server, apps/ingress, apps/runtime-supervisor)
(cd apps/manager-server && go test -race ./... && go vet ./...)
(cd apps/ingress && go test ./... && go vet ./...)
(cd apps/runtime-supervisor && go test ./... && go vet ./...)

# Local Docker build (full via docker-compose.yml; slim via docker-compose.manager.yml)
export SOURCE_COMMIT="$(git rev-parse HEAD)"
docker compose up --build -d
```

**Release Workflow:** Versioned release notes (`zh`/`en`/`ja`), Telegram posts, `npm run release:validate`, and serialized `.github/workflows/release.yml` publication follow [`docs/release.md`](docs/release.md). User documentation lives in [cpamp-hq/docs](https://github.com/cpamp-hq/docs).

## Community, Acknowledgements, More Projects & License

- **Community & Feedback**: [Telegram](https://t.me/cpa_mp) · [GitHub Issues](https://github.com/cpamp-hq/cpamp/issues) · [GitHub Discussions](https://github.com/cpamp-hq/cpamp/discussions)
- **Acknowledgements**: [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), official [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center), and the [Linux.do](https://linux.do/) community.

### More Projects

<table>
  <tr>
    <td width="204" align="center" valign="middle">
      <a href="https://github.com/seakee/MaskRail">
        <picture>
          <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/seakee/MaskRail/main/assets/readme/maskrail-logo-dark.svg">
          <img src="https://raw.githubusercontent.com/seakee/MaskRail/main/assets/readme/maskrail-logo.svg" alt="MaskRail" width="164">
        </picture>
      </a>
    </td>
    <td valign="middle">
      <p><strong><a href="https://github.com/seakee/MaskRail">MaskRail</a></strong> · <code>AGPL-3.0</code> · <a href="https://github.com/seakee/MaskRail">GitHub</a> · <a href="https://www.maskrail.com/">Website</a> · <a href="https://doc.maskrail.com/">Docs</a></p>
      <p>Local-first privacy &amp; secret redaction toolkit for logs, configs, W3C HAR traces, screenshots, and PDFs — 0 uploads, 20 built-in rule packs / 116 rules, Web / CLI / MCP. Pair <strong>CPAMP</strong> with <strong>MaskRail</strong> to locally sanitize logs, configs, and screenshots before sharing issues or prompting AI.</p>
    </td>
  </tr>
</table>

### License

[MIT](LICENSE) — Copyright 2026 Seakee. Bundled CPA and third-party notices ship offline in `provenance.json`, container `/usr/local/share/licenses/`, Native `share/licenses/`, and the Web UI Licenses dialog.
