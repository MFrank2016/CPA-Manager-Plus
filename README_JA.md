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

CPA / CLIProxyAPI 向けのセルフホスト管理パネル兼 AI ゲートウェイ可観測性ダッシュボード。リクエスト、トークンコスト、クォータ、マスク済み障害診断、アカウント健全性を一元可視化します。

プロバイダー、認証情報、OAuth、プラグイン、ゲートウェイ設定を単一のローカルコンソールで運用しつつ、永続的な SQLite リクエスト履歴、コスト分析、アカウント自動化を保持できます。

[公式サイト](https://cpamp.seakee.dev/) ｜ [English](README.md) ｜ [简体中文](README_CN.md) ｜ [v2 ライブデモ](https://cpamp-demo.seakee.dev/v2/) ｜ [v2 ドキュメント](https://cpamp-docs.seakee.dev/next/en/) ｜ [1.x 安定版ドキュメント](https://cpamp-docs.seakee.dev/en/) ｜ [クイックスタート](#クイックスタート)

</div>

> **スポンサー：** CPAMP のスポンサーにご興味がありますか？ [スポンサーになる](mailto:seakee23@gmail.com?subject=CPAMP%20Sponsorship) · [Telegram](https://t.me/cpa_mp)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="img/v2/dashboard-dark.webp">
    <img src="img/v2/dashboard-light.webp" alt="CPAMP v2 ダッシュボード：ゲートウェイ概要、クライアントトラフィック、健全性指標" width="840">
  </picture>
</p>

## デプロイモードと単一イメージアーキテクチャ

| オプション | 適している用途 | エントリとランタイム構成 |
| --- | --- | --- |
| **CPAMP フルモード（v2）** | リクエスト履歴、コスト分析、点検自動化、プラグイン拡張連携 | 単一コンテナ（`:18317`）または 6 環境ネイティブ版；独立プレフィックス |
| **CPAMP 軽量パネル** | 別サービスや DB を増やさず単一 HTML で CPA UI のみ置換 | CPA `:8317/management.html` から直接配信 |
| **公式 CPAMC** | 上流 [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center) UI を維持 | CPA `:8317/management.html` から直接配信 |
| **CPAMP 1.x 安定版（`maint/1.14`）** | 既存 1.x 本番環境の継続運用（保守のみ・新規機能追加なし） | 旧 Manager Server `:18317/management.html` |

v2 では `cpamp-launcher` が PID 1 として動作し、CPA `v8`・Manager Server・Ingress を単一公開ポート（`:18317`）および単一 `/data` ボリューム配下で統括します（内部ポート `8317`・`18319`・`9081` は非公開）。`full`（`-full` タグ：`dev` では CPA `v8.1.29`、公開済み `v2.0.0-beta.3`〜`beta.7` では `v8.1.12` を同梱）と `slim`（`-full` なし：既存の外部 CPA `>= v8.0.55` に接続）を選択でき、初回ウィザードでは **New Managed**（同梱 CPA）、**Adopt**（要件を満たす既存 CPA の取り込み）、**External**（独立運用の外部 CPA `>= v8.0.55`）から選択します。

> **リリース状況：** CPAMP v2 は現在プレリリース段階（`v2.0.0-beta.7` 公開済み、`v2.0.0-rc.1` へ進行中）です。v2 GA までは Docker `:latest` および GitHub `releases/latest` は引き続き `1.x 安定版` を指します。

## クイックスタート

> **重要警告：** 1.x の `/data` ボリュームを v2 コンテナへ直接マウントしないでください。UID 所有権（`10002:10002`）と DB スキーマが異なるため、`bin/upgrade-cpamp-v2.sh` によるオフライン事前検証・コピー取込・照合移行を利用してください。

### Docker（v2 単一イメージ）

`CPAMP_VERSION` に公開済みの v2 タグ（先頭の `v` を除く、例：`2.0.0-beta.7`）、`CPAMP_PUBLIC_ORIGIN` に外部到達可能な `http(s)://host[:port]` を設定します。マルチアーキテクチャイメージ（`linux/amd64`・`linux/arm64`）は `seakee/cpamp` および `ghcr.io/cpamp-hq/cpamp` で提供しています。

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

- `cpamp initialize` が出力する短時間有効な **Handoff** リンクを開いて初期設定を完了し、完了画面で 1 回のみ表示される初回 Client Key を保存してください。
- 管理用と推論用には独立したランダムプレフィックス（`controlBasePath` / `inferenceBasePath`）が割り当てられます。`/management.html` は Full Web のエントリポイントでは**ありません**。
- 保存済みアクセス URL はいつでも読み取り専用で確認できます：`docker exec -u 10002:10002 cpamp cpamp access show`。
- `--init` や `--pid=host` の付与、`docker.sock` のマウント、内部ポート（`8317`・`18319`・`9081`）の公開は絶対に行わないでください。
- Compose（`docker-compose.yml`）やホスト単一ディレクトリ Bind 構成（`docker-compose.bind.yml` + `bin/cpamp-docker-storage.sh`）は [v2 Docker ガイド](https://cpamp-docs.seakee.dev/next/en/deployment/docker.html) を参照してください。

### ネイティブパッケージ（6 環境対応）

[GitHub Releases](https://github.com/cpamp-hq/cpamp/releases) にて `linux/amd64`・`linux/arm64`・`darwin/amd64`・`darwin/arm64`・`windows/amd64`・`windows/arm64` 向け完全パッケージを配布しています。Linux では `/opt/cpamp` に展開して `sudo /opt/cpamp/cpampctl install --home /opt/cpamp && sudo systemctl start cpamp.service` 実行後、`sudo env USAGE_DATA_DIR=/opt/cpamp/data /opt/cpamp/bin/cpamp initialize` で初期化します（`start`/`stop`/`status`/`logs` は Linux/macOS で `cpampctl`、Windows で `cpampctl.ps1` を使用）。オンライン Slot 自己更新と管理対象 CPA のオンライン更新は **Linux 専用** です。macOS / Windows は `data.key` とデータディレクトリをバックアップのうえ完全アーカイブを差し替えてアップグレードしてください。詳細は [v2 ネイティブガイド](https://cpamp-docs.seakee.dev/next/en/deployment/native.html) を参照してください。

<details>
<summary>軽量パネル（<code>management.html</code>）および 1.x 安定版メンテナンス導線</summary>

- **軽量パネル（Panel Lite）**：Releases から `management.html` を取得して CPA `:8317/management.html` に配置するだけで追加サービス・DB なしに利用できます（[軽量パネルガイド](https://cpamp-docs.seakee.dev/next/en/deployment/cpa-panel.html)）。
- **1.x 安定版（`maint/1.14`・保守専用）**：1.x インストーラーを利用します（`CPAMP_DRY_RUN=1` で変更なしの事前確認が可能。[1.x インストーラーガイド](https://cpamp-docs.seakee.dev/en/deployment/installer.html)）：

```bash
curl -fsSLO https://raw.githubusercontent.com/cpamp-hq/cpamp/main/bin/install-cpamp.sh
bash install-cpamp.sh
```

</details>

## 1.x からの移行・自己更新・2027-01-01 互換性通知

- **オフライン 1.x → v2 移行**：Docker では初回に `--confirm` なしで `bin/upgrade-cpamp-v2.sh` を実行して読み取り専用計画を確認し、問題なければ `--confirm`（管理下 1.x CPA の停止取込時は `--authorize-cpa-stop-import`）を付けて実行します（`--rollback` 対応・元 1.x ボリュームは非破壊）。ネイティブ版は `cpampctl migrate-from-v1` を使用します（Linux は `--confirm` なし、macOS/Windows は `--dry-run` で事前検証したうえで `--confirm` 実行）。
- **自己更新と 60 秒試行ウォッチドッグ**：Manager Server は分離された `update-index-v2.json` チャネルを参照します。Docker と Linux ネイティブでは Ed25519 署名済み Slot パッケージを検証し、`unix.Exec` でプロセスを置換したうえで 60 秒間の Trial Watchdog が異常時に自動ロールバックします。
- **2027-01-01 00:00 UTC 上流 CPA `/v0/management` 廃止**：上流 CLIProxyAPI は `2027-01-01 00:00 UTC` に組み込み `/v0/management/*` ルートを廃止します。CPAMP v2（`dev`）は組み込み管理 API 呼び出しを `/v8/management/*` へ移行済みであり、静的プラグイン資産向けに `/v0/resource/plugins/*` を維持しつつプラグインのバックエンドルートを `/v8/management/plugin-routes/*` 経由でプロキシします。`1.x 安定版`（`maint/1.14`）は `/v0/management/*` に留まるため、期限前に互換バージョンの CPA へ固定するか v2 へ移行してください。

## コア機能とインターフェースプレビュー

- **CPA ゲートウェイとクライアント API キー**：Gemini・Codex・Claude・Vertex・xAI・OpenAI 互換プロバイダー、認証ファイル、Sub2API OpenAI OAuth 複数アカウント分割インポート、暗号化クライアントキー（自動生成 `cpamp_sk_…` または 8〜256 文字 ASCII カスタムキー）、反映確認と保留/不明状態の区別、管理・推論プレフィックス分離を提供します。
- **リクエスト監視と障害診断**：CPA usage queue を SQLite に永続化し、リアルタイム／アカウント／キー検索、トレース・レイテンシ・キャッシュ可視化、生ボディを露出しないマスク済み失敗証跡、JSONL 入出力に対応します（[監視デモ](https://cpamp-demo.seakee.dev/v2/monitoring)）。
- **コストと使用量分析**：input・output・reasoning・cache・service tier・長文コンテキスト料金体系で呼び出しとコストを分解し、モデル価格は **`models.dev` を優先** として LiteLLM・OpenRouter・ローカル上書きで同期します（[使用量分析デモ](https://cpamp-demo.seakee.dev/v2/usage-analytics)）。
- **アカウント健全性・クォータ・自動化**：マルチプロバイダーのクォータウィンドウとリセット予測、Codex / xAI のローカルおよび定期スケジュール点検、制御されたクォータクールダウン、アクションキュー復旧を提供します（[アカウントデモ](https://cpamp-demo.seakee.dev/v2/accounts)）。
- **サードパーティプラグイン公開連携とネイティブ OAuth 統合**：Tier 1 として既存の CPAMC プラグインを不透明デフォルト面で無修正同一オリジン実行でき、Tier 2 の任意 `schemaVersion: 1` 拡張マニフェストにより `@layer cpamp-base` ネイティブ UI キット、遅延マウント型 `account-detail` ドロワータブ（ローテーション `channelToken` と 4 重ゲートアクション）、単回利用検証付き再認証を備えた統合ネイティブ OAuth グリッド、`logoDark`／多言語ブランディング、堅牢化された `/v8/management/plugin-routes/*` プロキシを利用できます。詳細は [プラグイン開発・オープンアクセスガイド](https://cpamp-docs.seakee.dev/next/en/reference/plugin-development.html) およびデモ（[OAuth](https://cpamp-demo.seakee.dev/v2/oauth) · [プラグイン](https://cpamp-demo.seakee.dev/v2/plugins)）を参照してください。
- **本番運用**：単一コンテナ Docker（`linux/amd64`・`linux/arm64`）および 6 環境ネイティブパッケージに対応し、すべての状態をローカルファイルのみに保持しテレメトリ送信を行いません。

<table>
  <tr>
    <td align="center">
      <strong>リクエスト監視</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/monitoring-dark.webp"><img src="img/v2/monitoring-light.webp" alt="CPAMP v2 リクエスト監視およびマスク済み障害診断" width="420"></picture>
    </td>
    <td align="center">
      <strong>コスト・使用量分析</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/usage-analytics-dark.webp"><img src="img/v2/usage-analytics-light.webp" alt="models.dev 連動の CPAMP v2 トークン使用量・コスト分析" width="420"></picture>
    </td>
  </tr>
  <tr>
    <td align="center">
      <strong>アカウント・クォータ・プラグイン表示</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/credential-quota-dark.webp"><img src="img/v2/credential-quota-light.webp" alt="CPAMP v2 アカウント管理・クォータウィンドウ・プラグイン連携" width="420"></picture>
    </td>
    <td align="center">
      <strong>統合 OAuth とプラグインエコシステム</strong><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="img/v2/oauth-plugins-dark.webp"><img src="img/v2/oauth-plugins-light.webp" alt="CPAMP v2 統合ネイティブ OAuth とサードパーティプラグイン" width="420"></picture>
    </td>
  </tr>
</table>

> **デモに関する注記：** [v2 ライブデモ](https://cpamp-demo.seakee.dev/v2/) および [1.x デモ](https://cpamp-demo.seakee.dev/) は架空の合成データのみを使用しており、実際の CPA インスタンスへ接続・監視することはできません。

## データ・プライバシー・セキュリティ

- **テレメトリゼロ**：外部送信や分析 SDK、アカウント登録は一切ありません。外部通信は CPA ゲートウェイおよびユーザー設定・操作に基づく更新確認、固定 CPA 取得、OAuth、プロバイダー点検、プラグイン配布元、モデル価格同期に限定されます。
- **`/data` の確実なバックアップ**：停止中または整合チェックポイント取得後に `usage.sqlite`・`usage.sqlite-wal`・`usage.sqlite-shm`・`data.key`・`usage-archives/` を一式バックアップしてください。`/data` 配下の厳格な UID 所有権は `cpamp-launcher` が管理します。
- **マスク済みエクスポート**：通常 API と JSONL エクスポートはマスク済み失敗サマリーのみを返し、生の失敗本文や保存済み生 JSON は露出しません。
- **同一オリジンプラグインの信頼境界**：有効化したプラグインは CPAMC 互換のため同一オリジンで描画されます。信頼できるプラグインのみ有効にしてください。Manager Server は非サンドボックス応答ハードニング（許可ヘッダー制限、`Set-Cookie`・オリジン全体ヘッダー除去、`SAMEORIGIN`、`no-referrer`、`nosniff`、Fetch Metadata 検査、プレフィックス制限リダイレクト）を維持します。
- **脆弱性報告**：セキュリティ上の懸念がある場合は公開 Issue に記載せず、[GitHub で非公開報告](https://github.com/cpamp-hq/cpamp/security/advisories/new) し、[SECURITY.md](SECURITY.md) に従ってください。

## ドキュメント・開発・リリース

| タスク | ガイド |
| --- | --- |
| 適切なパネルとデプロイモードを選ぶ | [CPA パネルの選び方](https://cpamp-docs.seakee.dev/next/en/guide/choosing-a-panel.html) · [軽量パネル](https://cpamp-docs.seakee.dev/next/en/deployment/cpa-panel.html) |
| v2 を Docker または 6 環境ネイティブで導入 | [v2 Docker ガイド](https://cpamp-docs.seakee.dev/next/en/deployment/docker.html) · [v2 ネイティブガイド](https://cpamp-docs.seakee.dev/next/en/deployment/native.html) |
| v2 更新・1.x からの移行 | [v2 更新ガイド](https://cpamp-docs.seakee.dev/next/en/operations/update.html) · [CPA-Manager からの移行](https://cpamp-docs.seakee.dev/next/en/migration/from-cpa-manager.html) |
| サードパーティプラグイン開発とオープンアクセス | [プラグイン開発・オープンアクセス](https://cpamp-docs.seakee.dev/next/en/reference/plugin-development.html) |
| クライアント・プロバイダー・アカウント設定 | [クライアントアクセス](https://cpamp-docs.seakee.dev/next/en/gateway/clients.html) · [AI プロバイダー](https://cpamp-docs.seakee.dev/next/en/manual/ai-providers.html) · [アカウント](https://cpamp-docs.seakee.dev/next/en/manual/accounts.html) |
| `/data` バックアップ・管理者キー復旧・排障 | [バックアップ](https://cpamp-docs.seakee.dev/next/en/operations/backup.html) · [管理者キーリセット](https://cpamp-docs.seakee.dev/next/en/operations/reset-admin-key.html) · [トラブルシューティング](https://cpamp-docs.seakee.dev/next/en/troubleshooting/request-monitoring.html) |

```bash
# Web フロントエンド（apps/web）
npm install && npm run dev
npm run type-check && npm run lint && npm run test && npm run build

# Go バックエンド（apps/manager-server / apps/ingress / apps/runtime-supervisor）
(cd apps/manager-server && go test -race ./... && go vet ./...)
(cd apps/ingress && go test ./... && go vet ./...)
(cd apps/runtime-supervisor && go test ./... && go vet ./...)

# ローカル Docker ビルド（full は docker-compose.yml、slim は docker-compose.manager.yml）
export SOURCE_COMMIT="$(git rev-parse HEAD)"
docker compose up --build -d
```

**リリース手順：** 3 言語リリースノート（`zh`/`en`/`ja`）・Telegram 投稿・`npm run release:validate`・`.github/workflows/release.yml` 直列公開手順は [`docs/release.md`](docs/release.md) を参照してください。ユーザードキュメントは [cpamp-hq/docs](https://github.com/cpamp-hq/docs) で管理されています。

## コミュニティ・謝辞・その他のプロジェクト・ライセンス

- **コミュニティ・フィードバック**：[Telegram](https://t.me/cpa_mp) · [GitHub Issues](https://github.com/cpamp-hq/cpamp/issues) · [GitHub Discussions](https://github.com/cpamp-hq/cpamp/discussions)
- **謝辞**：[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)、公式 [CLI Proxy API Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center)、および [Linux.do](https://linux.do/) コミュニティに感謝いたします。

### その他のプロジェクト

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
      <p><strong><a href="https://github.com/seakee/MaskRail">MaskRail</a></strong> · <code>AGPL-3.0</code> · <a href="https://github.com/seakee/MaskRail">GitHub</a> · <a href="https://www.maskrail.com/ja/">公式サイト</a> · <a href="https://doc.maskrail.com/">ドキュメント</a></p>
      <p>ログ・設定ファイル・W3C HAR トレース・スクリーンショット・PDF をローカル完結でマスキングできるプライバシー保護ツールキット（アップロード不要、20 パック / 116 ルール内蔵、Web / CLI / MCP 対応）。<strong>CPAMP</strong> と組み合わせることで、Issue 共有や AI への貼り付け前に機密情報を安全にマスキングできます。</p>
    </td>
  </tr>
</table>

### ライセンス

[MIT](LICENSE) — Copyright 2026 Seakee。同梱 CPA およびサードパーティライセンス通知は、配布物内の `provenance.json`、コンテナ `/usr/local/share/licenses/`、ネイティブ版 `share/licenses/`、および Web UI フッターのオフライン「Licenses」ダイアログから確認できます。
