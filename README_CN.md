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

面向 CPA / CLIProxyAPI 的自托管管理面板与 AI Gateway 可观测性仪表盘，覆盖请求、Token 成本、配额、脱敏失败诊断与账号健康。

在一个本地控制台中运维 Provider、认证凭证、OAuth、插件与网关配置，并将请求历史、成本分析与账号自动化状态持久化到本地 SQLite。

[官网](https://cpamp.seakee.dev/zh/) ｜ [English](README.md) ｜ [日本語](README_JA.md) ｜ [v2 在线演示](https://cpamp-demo.seakee.dev/v2/) ｜ [v2 文档](https://cpamp-docs.seakee.dev/next/) ｜ [1.x 稳定版文档](https://cpamp-docs.seakee.dev/) ｜ [快速开始](#快速开始)

</div>

> **赞助合作：** 欢迎赞助支持 CPAMP，联系我们：[成为赞助商](mailto:seakee23@gmail.com?subject=CPAMP%20Sponsorship) · [Telegram](https://t.me/cpa_mp)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/v2/dashboard-zh-dark.webp">
    <img src="img/v2/dashboard-zh-light.webp" alt="CPAMP v2 仪表盘：网关概览、客户端流量与账号健康状态" width="840">
  </picture>
</p>

## 部署模式与单镜像架构

| 模式 | 适用场景 | 入口与运行形态 |
| --- | --- | --- |
| **CPAMP 完整模式（v2）** | 需要请求历史、成本分析、巡检自动化与插件开放接入 | 单容器（`:18317`）或 6 平台原生包；独立随机管理/推理前缀 |
| **CPAMP 轻量面板** | 仅用单文件 HTML 替换 CPA 原生界面，不新增服务或数据库 | 直接挂载于 CPA `:8317/management.html` |
| **官方 CPAMC** | 保持上游 [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center) 界面 | 直接由 CPA `:8317/management.html` 提供 |
| **CPAMP 1.x 稳定版（`maint/1.14`）** | 既有 1.x 生产环境（仅安全与维护更新，不再新增功能） | 旧版 Manager Server `:18317/management.html` |

v2 采用单容器集成架构：由 `cpamp-launcher` 作为 PID 1 统一拉起并监管 CPA `v8`、Manager Server 与 Ingress，对外仅暴露单一端口 `:18317` 与单一 `/data` 卷，内部端口（`8317`、`18319`、`9081`）保持私有不暴露。镜像提供 `full`（`-full` 标签，内置固定 CPA——`dev` 分支为 `v8.1.29`，已发布的 `v2.0.0-beta.3`–`beta.7` 为 `v8.1.12`）与 `slim`（无 `-full` 标签，连接已有外部 CPA `>= v8.0.55`）。初始化向导支持 **新建托管（New Managed）**、**接管现有（Adopt）** 与 **连接外部（External）** 三种接入模式。

> **发布状态：** CPAMP v2 当前处于预发布阶段（已发布 `v2.0.0-beta.7`，正推进至 `v2.0.0-rc.1`）；在 v2 GA 前，Docker `:latest` 与 GitHub `releases/latest` 仍指向 `1.x 稳定版`。

## 快速开始

> **红线警告：** 严禁将 1.x 的 `/data` 数据卷直接挂载到 v2 容器中！两者目录属主（`10002:10002`）与数据库结构不兼容，请务必通过 `bin/upgrade-cpamp-v2.sh` 完成离线预检、拷贝导入与对账迁移。

### Docker（v2 单镜像）

将 `CPAMP_VERSION` 设为已发布的 v2 标签（去掉开头的 `v`，例如 `2.0.0-beta.7`），将 `CPAMP_PUBLIC_ORIGIN` 设为外部可访问的 `http(s)://host[:port]`。多架构镜像（`linux/amd64`、`linux/arm64`）同步发布于 `seakee/cpamp` 与 `ghcr.io/cpamp-hq/cpamp`。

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

- 打开 `cpamp initialize` 输出的短时有效 **Handoff** 链接完成初始化，并保存完成页一次性展示的首把 Client Key。
- 管理入口与推理入口各自使用独立的随机前缀（`controlBasePath` / `inferenceBasePath`）；`/management.html` **不是** Full Web 入口。
- 随时只读查看已保存的访问地址：`docker exec -u 10002:10002 cpamp cpamp access show`。
- 严禁传入 `--init` 或 `--pid=host`，严禁挂载 `docker.sock`，也不要将内部端口（`8317`、`18319`、`9081`）映射至宿主机。
- Compose 部署（`docker-compose.yml`）及宿主机单目录 Bind 存储（`docker-compose.bind.yml` + `bin/cpamp-docker-storage.sh`）详见 [v2 Docker 指南](https://cpamp-docs.seakee.dev/next/deployment/docker.html)。

### 原生安装包（6 平台）

在 [GitHub Releases](https://github.com/cpamp-hq/cpamp/releases) 提供 `linux/amd64`、`linux/arm64`、`darwin/amd64`、`darwin/arm64`、`windows/amd64` 与 `windows/arm64` 完整原生包。Linux 环境下解压至 `/opt/cpamp` 后执行 `sudo /opt/cpamp/cpampctl install --home /opt/cpamp && sudo systemctl start cpamp.service`，再运行 `sudo env USAGE_DATA_DIR=/opt/cpamp/data /opt/cpamp/bin/cpamp initialize`；日常使用 `cpampctl`（Linux/macOS）或 `cpampctl.ps1`（Windows）执行 `start`/`stop`/`status`/`logs`。注意：在线 Slot 自更新与受管 CPA 在线升级**仅支持 Linux**；macOS 与 Windows 需先备份 `data.key` 与数据目录，再整包替换升级。详见 [v2 原生部署指南](https://cpamp-docs.seakee.dev/next/deployment/native.html)。

<details>
<summary>轻量面板（<code>management.html</code>）与 1.x 稳定版维护入口</summary>

- **轻量面板（Panel Lite）**：从 Releases 下载 `management.html` 并挂载到 CPA `:8317/management.html`，无需额外服务或数据库（见 [轻量面板指南](https://cpamp-docs.seakee.dev/next/deployment/cpa-panel.html)）。
- **1.x 稳定版（`maint/1.14`，仅维护）**：使用 1.x 安装脚本（`CPAMP_DRY_RUN=1` 可先预览不改动系统，详见 [1.x 安装脚本指南](https://cpamp-docs.seakee.dev/deployment/installer.html)）：

```bash
curl -fsSLO https://raw.githubusercontent.com/cpamp-hq/cpamp/main/bin/install-cpamp.sh
bash install-cpamp.sh
```

</details>

## 从 1.x 升级、自更新与 2027-01-01 兼容性说明

- **离线 1.x → v2 迁移**：Docker 环境先不带 `--confirm` 运行 `bin/upgrade-cpamp-v2.sh` 输出只读预检计划，确认后再加 `--confirm` 执行拷贝与对账（接管受管 1.x CPA 需附带 `--authorize-cpa-stop-import`；支持 `--rollback`，且绝不改动原 1.x 数据卷）。原生环境使用 `cpampctl migrate-from-v1`（Linux 先不传 `--confirm`、macOS/Windows 传 `--dry-run` 预检，再加 `--confirm` 执行）。
- **自更新与 60 秒试运行回滚**：Manager Server 通过独立的 `update-index-v2.json` 通道检查更新。Docker 与 Linux 原生支持校验 Ed25519 签名 Slot 包、通过 `unix.Exec` 原地替换主进程，并在 60 秒 Trial Watchdog 健康检查失败时自动回滚。
- **2027-01-01 00:00 UTC 上游 CPA 移除 `/v0/management` 通告**：上游 CLIProxyAPI 将于 `2027-01-01 00:00 UTC` 移除内置 `/v0/management/*` 路由。CPAMP v2（`dev`）已将内置管理调用全面迁移至 `/v8/management/*`，保留 `/v0/resource/plugins/*` 提供静态插件资源，并通过 `/v8/management/plugin-routes/*` 代理插件后端路由；`1.x 稳定版`（`maint/1.14`）仍使用 `/v0/management/*`，需在此截止时间前锁定兼容版本 CPA 或迁移至 v2。

## 核心能力与界面预览

- **CPA 网关与客户端 API 密钥**：统一管理 Gemini、Codex、Claude、Vertex、xAI 及 OpenAI 兼容 Provider、认证文件与 Sub2API OpenAI OAuth 多账号导入拆分；支持高熵自动生成（`cpamp_sk_…`）或自定义 8–256 位 ASCII 客户端密钥、明确区分生效与未知变更状态，并隔离管理与推理前缀。
- **请求监控与脱敏失败诊断**：从 CPA usage queue 持久化请求到本地 SQLite，支持按账号/Key 与实时视图检索、追踪链路/延迟/缓存与脱敏失败证据，并支持 JSONL 导入导出（[请求监控演示](https://cpamp-demo.seakee.dev/v2/monitoring)）。
- **成本与用量分析**：按 input、output、reasoning、cache、service tier 与长上下文计费语义多维拆解调用量与成本；优先从 **`models.dev`** 同步模型价格，并支持 LiteLLM、OpenRouter 回退与本地覆盖（[用量分析演示](https://cpamp-demo.seakee.dev/v2/usage-analytics)）。
- **账号健康、配额与自动化**：查看多 Provider 配额窗口与重置预测，本地或定时巡检 Codex / xAI 账号，对明确限额执行受控冷却并在账号处理队列中集中复核恢复（[账号管理演示](https://cpamp-demo.seakee.dev/v2/accounts)）。
- **第三方插件开放接入与原生 OAuth 对齐**：兼容 Tier 1 零修改 CPAMC 同源嵌入（默认不透明隔离容器），并提供 Tier 2 可选 `schemaVersion: 1` 扩展清单——支持按需开启 `@layer cpamp-base` 原生视觉套件、懒加载 `account-detail` 抽屉页签（轮换 `channelToken` 与四重门禁动作）、统一原生 OAuth 网格与一次性核验重授权、全局 `logoDark`/多语言品牌适配以及加固后的 `/v8/management/plugin-routes/*` 代理。详见 [第三方插件开发与开放接入指南](https://cpamp-docs.seakee.dev/next/reference/plugin-development.html) 及演示（[OAuth](https://cpamp-demo.seakee.dev/v2/oauth) · [插件](https://cpamp-demo.seakee.dev/v2/plugins)）。
- **生产运维**：单容器 Docker（`linux/amd64`、`linux/arm64`）与 6 平台原生安装包，全部配置与监控数据仅存本地，无任何遥测。

<table>
  <tr>
    <td align="center">
      <strong>请求监控</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/monitoring-zh-dark.webp"><img src="img/v2/monitoring-zh-light.webp" alt="CPAMP v2 请求监控与脱敏失败诊断" width="420"></picture>
    </td>
    <td align="center">
      <strong>成本与用量分析</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/usage-analytics-zh-dark.webp"><img src="img/v2/usage-analytics-zh-light.webp" alt="CPAMP v2 用量与成本分析（models.dev 价格源）" width="420"></picture>
    </td>
  </tr>
  <tr>
    <td align="center">
      <strong>账号、配额与插件品牌</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/credential-quota-zh-dark.webp"><img src="img/v2/credential-quota-zh-light.webp" alt="CPAMP v2 账号管理、配额窗口与插件抽屉页签" width="420"></picture>
    </td>
    <td align="center">
      <strong>统一 OAuth 与插件生态</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/oauth-plugins-zh-dark.webp"><img src="img/v2/oauth-plugins-zh-light.webp" alt="CPAMP v2 统一原生 OAuth 与第三方插件生态" width="420"></picture>
    </td>
  </tr>
</table>

> **演示说明：** [v2 在线演示](https://cpamp-demo.seakee.dev/v2/) 与 [1.x 演示](https://cpamp-demo.seakee.dev/) 仅使用虚构模拟数据，并非运行模式，不能连接或监控真实 CPA 实例。

## 数据、隐私与安全

- **零遥测**：不包含分析 SDK，不回传遥测，无需账号注册。外发请求仅限于 CPA 网关及用户显式配置或触发的检查/同步（版本更新、固定 CPA 下载、OAuth、Provider 检查、插件 Release 与模型价格同步）。
- **完整备份 `/data`**：停机或一致性检查点后同时备份 `usage.sqlite`、`usage.sqlite-wal`、`usage.sqlite-shm`、`data.key` 与 `usage-archives/`；`/data` 内部严格 UID 属主由 `cpamp-launcher` 统一维护。
- **脱敏输出**：常规接口与 JSONL 导出只暴露脱敏后的失败摘要，不暴露原始失败响应体或保存的原始 JSON。
- **同源插件信任边界**：已启用的插件以同源方式渲染以兼容 CPAMC——请仅启用受信任的插件；Manager Server 保留非沙箱响应加固（白名单响应头、剥离 `Set-Cookie` 与全局指令、`SAMEORIGIN`、`no-referrer`、`nosniff`、Fetch Metadata 校验及前缀限域重定向）。
- **漏洞报告**：发现疑似安全漏洞请通过 [GitHub 私密通道](https://github.com/cpamp-hq/cpamp/security/advisories/new) 提交，并遵守 [SECURITY.md](SECURITY.md)，切勿在公开 Issue 披露未修复细节。

## 文档、开发与发布

| 任务 | 文档 |
| --- | --- |
| 选择合适的面板与部署模式 | [如何选择 CPA 面板](https://cpamp-docs.seakee.dev/next/guide/choosing-a-panel.html) · [轻量面板指南](https://cpamp-docs.seakee.dev/next/deployment/cpa-panel.html) |
| 使用 Docker 或 6 平台原生包部署 v2 | [v2 Docker 指南](https://cpamp-docs.seakee.dev/next/deployment/docker.html) · [v2 原生部署指南](https://cpamp-docs.seakee.dev/next/deployment/native.html) |
| 升级 v2 或从 1.x 迁移 | [v2 更新指南](https://cpamp-docs.seakee.dev/next/operations/update.html) · [CPA-Manager 迁移指南](https://cpamp-docs.seakee.dev/next/migration/from-cpa-manager.html) |
| 开发与接入第三方插件 | [第三方插件开发与开放接入](https://cpamp-docs.seakee.dev/next/reference/plugin-development.html) |
| 配置客户端、Provider 与账号 | [客户端接入](https://cpamp-docs.seakee.dev/next/gateway/clients.html) · [AI Provider](https://cpamp-docs.seakee.dev/next/manual/ai-providers.html) · [账号管理](https://cpamp-docs.seakee.dev/next/manual/accounts.html) |
| 备份数据、重置管理员密钥与排障 | [备份与恢复](https://cpamp-docs.seakee.dev/next/operations/backup.html) · [重置管理员密钥](https://cpamp-docs.seakee.dev/next/operations/reset-admin-key.html) · [请求监控排障](https://cpamp-docs.seakee.dev/next/troubleshooting/request-monitoring.html) |

```bash
# 前端（apps/web）
npm install && npm run dev
npm run type-check && npm run lint && npm run test && npm run build

# Go 后端服务（apps/manager-server、apps/ingress、apps/runtime-supervisor）
(cd apps/manager-server && go test -race ./... && go vet ./...)
(cd apps/ingress && go test ./... && go vet ./...)
(cd apps/runtime-supervisor && go test ./... && go vet ./...)

# 本地构建 Docker 镜像（full 使用 docker-compose.yml；slim 使用 docker-compose.manager.yml）
export SOURCE_COMMIT="$(git rev-parse HEAD)"
docker compose up --build -d
```

**发布流程：** 三语言发布说明（`zh`/`en`/`ja`）、Telegram 通告、`npm run release:validate` 校验与 `.github/workflows/release.yml` 串行发布规范见 [`docs/release.md`](docs/release.md)。用户文档仓库位于 [cpamp-hq/docs](https://github.com/cpamp-hq/docs)。

## 社区、致谢、更多作品与许可证

- **社区与反馈**：[Telegram 交流群](https://t.me/cpa_mp) · [GitHub Issues](https://github.com/cpamp-hq/cpamp/issues) · [GitHub Discussions](https://github.com/cpamp-hq/cpamp/discussions)
- **致谢**：感谢 [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)、官方 [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center) 与 [Linux.do](https://linux.do/) 社区。

### 更多作品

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
      <p><strong><a href="https://github.com/seakee/MaskRail">MaskRail</a></strong> · <code>AGPL-3.0</code> · <a href="https://github.com/seakee/MaskRail">GitHub</a> · <a href="https://www.maskrail.com/zh-cn/">官网</a> · <a href="https://doc.maskrail.com/zh-CN/">文档</a></p>
      <p>本地优先的数据脱敏与隐私打码工具箱，支持日志、配置、W3C HAR 抓包、截图与 PDF 离线脱敏（0 上传，内置 20 组规则包 / 116 条规则，支持 Web / CLI / MCP）。与 <strong>CPAMP</strong> 搭配使用，可在分享排障日志、配置文件或发给 AI 前先在本地安全脱敏。</p>
    </td>
  </tr>
</table>

### 许可证

[MIT](LICENSE) — Copyright 2026 Seakee。随包分发的 CPA 及第三方开源声明可在 `provenance.json`、容器 `/usr/local/share/licenses/`、原生包 `share/licenses/` 及控制台页脚离线「开源许可」弹窗中核验。
