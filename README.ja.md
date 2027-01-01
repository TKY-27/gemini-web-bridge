<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/mark-dark.svg">
    <img src="docs/logo/mark-light.svg" width="120" alt="Gemini Web Bridge のロゴ">
  </picture>
  <br>
  Gemini Web Bridge
</h1>

<p align="center">
  <a href="https://github.com/TKY-27/gemini-web-bridge/releases"><img src="https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases&amp;style=for-the-badge&amp;labelColor=24292f&amp;color=0969da" alt="最新リリース"></a>
  <a href="https://技術者倫理.com"><img src="https://img.shields.io/badge/%E6%8A%80%E8%A1%93%E8%80%85%E5%80%AB%E7%90%86-%E9%81%B5%E5%AE%88%E6%B8%88%E3%81%BF-0a0a0a?style=for-the-badge&amp;labelColor=ffffff" alt="技術者倫理 遵守済み"></a>
</p>

<p align="center"><a href="README.md">English</a> · 日本語 · <a href="README.zh-CN.md">简体中文</a></p>

Pi、DeepSeek Harness、Hermes、Codex CLI、OpenCode 2.x、Mistral Vibe、Aider で Gemini Web のモデルを利用できます。内蔵の[ローカル Agent と MCP サーバー](docs/agent.md)により、ファイル操作・外部 CLI・Headless Blender・Browser Use (CDP)・Computer Use・MCP を横断する自律ワークフローにも対応します。

ローカルゲートウェイがクライアントからのリクエストを [Gemini-Web2API](https://github.com/Mag1cFall/Gemini-Web2API/tree/v0.2.4) などの OpenAI 互換バックエンドへ中継します。既定のモデルや他プロバイダーの設定、ツール実行、権限確認は変更されません。常駐導入せずに既存のバックエンドで各 CLI を試す場合は[単発実行](integrations/README.md#run-once)を参照してください。

## インストール

Node.js 24 以上と npm が必要です。DeepSeek Harness を使う場合は Node.js 24.9 以上を用意してください。

```sh
git clone https://github.com/TKY-27/gemini-web-bridge.git
cd gemini-web-bridge
```

| OS | コマンド | 前提条件 |
| --- | --- | --- |
| macOS / Linux | `make install` | `make` と `curl`。同梱バックエンドの初回ビルドには Git、Go 1.27 以上、pnpm も必要です。 |
| Windows | `node integrations/windows.mjs` | 試験対応。先に [Windows 版 Gemini-Web2API](https://github.com/Mag1cFall/Gemini-Web2API/releases/tag/v0.2.4) を起動してください。 |

arm64 / x64 の macOS と Linux では、`make install PREBUILT=1` で[ビルド済みバックエンド](https://github.com/TKY-27/gemini-web-bridge/releases)を導入できます。`tar` があれば Go と pnpm は不要です。更新時も `make update PREBUILT=1` を使えます。

インストーラーは `PATH` 上の Pi、DeepSeek Harness、Hermes に Gemini Web を一括登録します。Codex CLI、OpenCode、Mistral Vibe、Aider は個別の登録が不要です。どれか1つがあればゲートウェイを導入できます。

対応クライアントが見つからない場合は、ターミナルで導入するクライアントを選択できます。macOS と Linux では Pi、DeepSeek Harness、Hermes、Windows では Pi、DeepSeek Harness が対象です。

- **macOS / Linux**: macOS では `launchd`、Linux では `systemd` のユーザーサービスとしてゲートウェイを起動します。カスタム URL 未設定かつ `127.0.0.1:18007` が未使用の場合は、パッチ適用済みバックエンドの導入と起動も自動で行います。導入前に [`make check`](CONTRIBUTING.md#local-checks) を実行すると、Google アカウントなしでオフラインテストを実行できます。
- **[Windows](integrations/README.md#windows)**: クライアント設定を保存し、フォアグラウンドでゲートウェイを起動します。利用中はターミナルを閉じないでください。次回以降はバックエンドを起動してから `node integrations/serve.mjs` を実行します。

### プラグイン「Helium Task Unlimited」

通常の利用枠を使い切った後も、Google 側で Helium Task が利用可能なら、同じアカウントで使い続けられます。Google 側の利用制限は変わりません。

macOS・Linux 用の ZIP は [Releases](https://github.com/TKY-27/gemini-web-bridge/releases) で別配布しています。本体の導入後、[手順](plugins/README.md)に沿って ZIP を検証し、`plugins/` 内に展開してリポジトリ直下で `./plugins/helium-task-unlimited/install.sh` を実行します。

## 有料モデルの認証

インストール後は[クライアント一括設定](http://127.0.0.1:18008/#setup)で登録対象と起動方法を、[アカウント](http://127.0.0.1:18008/#account)でインポート手順を確認できます。ポートを変更した場合は、インストール時に表示された URL を開いてください。

`make install` を実行すると、バックエンドである Gemini-Web2API のローカル管理画面が `http://127.0.0.1:18007/` で起動します。アカウント未登録の状態では未ログイン用のゲストモデルのみが提供されるため、有料モデルを使うには以下の手順でアカウントを取り込みます。

### macOS / Linux

1. Chrome・Chromium・Brave・Edge のいずれかがインストールされている場合、常駐インストールの `make install` は専用プロファイル（`~/.gemini-web-bridge/chrome-cdp`）の Chrome を起動し、対話端末では最大 5 分間ログインを待ちます。開いたウィンドウで `https://gemini.google.com/app` にログインします。
2. インストーラーはログイン済みアカウントを自動で取り込み、5 分ごとの keepalive がその Chrome プロファイルの Cookie からセッションを更新します。すぐに再試行するには `make keepalive`、サービスを修復し、ウィンドウが閉じていれば開き直すには `make keepalive-install` を実行します。Google 側でこのプロファイルがログアウトされた場合は、専用ウィンドウで再ログインしてください。
3. 手動で取り込む場合は、ブラウザで `https://gemini.google.com/app` にログインし、開発者ツールの `Network` タブを開いてページを再読み込みします。一覧先頭の `app` をクリックして `Request Headers` にある `cookie` の値をコピーし、`http://127.0.0.1:18007/` の `アカウントをインポート` から `Cookie からインポート` に貼り付けます。
4. Pi では `/model` を開くと新しいモデルが表示されます。DSH や Hermes で一覧が古い場合は、作業終了後に `make connect` を実行してクライアントを再起動します。

### Windows

1. バックエンドの管理画面 `http://127.0.0.1:8007/` を開き、`アカウントをインポート` の `Chrome からインポート` からログイン済みの Chrome プロファイルを取り込みます。
2. Pi では `/model` を開きます。DSH や Hermes で一覧が古い場合は、ゲートウェイを `Ctrl+C` で停止し、`node integrations/windows.mjs` を再実行してクライアントを再起動します。

利用可能なモデル ID は `node integrations/gemini-web.mjs setup` で確認できます。`No available account at this endpoint:` の行にのみ表示されるモデルには有効なアカウントが割り当てられていません。

セッション Cookie が漏洩すると Google アカウントへ不正アクセスされる危険があります。ターミナルやクライアントの設定ファイルには貼り付けないでください。Cookie を使わずに利用する場合は、[公式の Gemini API キー](https://ai.google.dev/gemini-api/docs/api-key)をクライアントに直接設定してください。API の課金と利用枠は Web 版の Google AI プランとは独立しています。

## 使い方

クライアントを再起動して新しいチャットを開きます。以前のプロバイダーを選択すればいつでも元に戻せます。

| クライアント | モデルの選択方法 |
| --- | --- |
| Pi | `/model` で `gemini-web-local` を選択します。Pi は `integrations/pi-extension` を直接読み込むため、導入後もこのリポジトリを移動・削除しないでください。 |
| DSH Web | `dsh web` を起動し、入力欄のモデルメニューから **Gemini Web** を選択します。 |
| Hermes | 初回のみ `hermes setup` を実行し、`/model` で `gemini-web` を選択します。 |
| Codex CLI | 単発なら `node integrations/gemini-web.mjs codex`、下記の専用プロファイル作成後は `codex -p gemini-web` で起動します。 |
| OpenCode 2.x | `node integrations/gemini-web.mjs opencode` で単発起動します。 |
| Mistral Vibe / Aider | `node integrations/gemini-web.mjs vibe` または `node integrations/gemini-web.mjs aider` で単発起動できます。 |
| 内蔵ローカル Agent | `node integrations/gemini-web.mjs agent`（または `make agent`、macOS Seatbelt / Linux Bubblewrap カーネル隔離は `--sandbox auto` または `--sandbox strict`）で、ファイル操作・外部 CLI・Headless Blender・ローカル/リモート MCP・Browser Use (CDP)・Computer Use・カスタムツールプラグインを用いた自律ワークフローを実行できます。 |
| MCP 対応クライアント | `node integrations/gemini-web.mjs mcp-serve` を `stdio` MCP サーバーとして登録すると、Gemini Desktop・Pi・Claude・Codex CLI 等から Bridge のローカルツール群を利用できます。セッション状態と Vision 画像送信の有効確認は `node integrations/gemini-web.mjs auth status`（または `make auth`）で行えます。詳細は [Agent・ツール基盤ガイド](docs/agent.md) を参照してください。 |

Gemini デスクトップアプリで MCP を使わずフォルダ共有のみで作業する場合は、手動確認式の [Blender 連携](docs/blender.md)も利用できます。ローカルツールの検出状況は `node integrations/gemini-web.mjs tools check` または管理画面の [エージェント](http://127.0.0.1:18008/#agent) で確認できます。

モデルが表示されない場合は、ゲートウェイ起動中に `node integrations/serve.mjs --doctor` を実行してください。推論リクエストを送らずに、バックエンド・保存済み設定・稼働中ゲートウェイのモデル一覧を照合します。

常駐ゲートウェイの稼働中に `node integrations/gemini-web.mjs codex-profile --model gemini-auto` を実行すると、通常の Codex 設定を変更せずに[専用プロファイル](integrations/README.md#codex-profile)を作成できます。作成後は `codex -p gemini-web` で起動します。

DSH でレート制限の解除時刻を取得できた場合は、最長 2 時間待機して 1 回だけ再試行します。`--doctor` で待機中のリクエスト数と直近のエラーを確認できます。

旧版のゲートウェイ（配布ファイルが3つの構成）を使っている場合は、最初に[移行手順](docs/lifecycle.md)を確認してください。

更新の確認には `make check-update` を使います。実行中のタスクがない状態で [`make update`](integrations/README.md#updating-the-service) を実行すると、設定を保持したままリポジトリと macOS / Linux の常駐サービスを更新できます。Windows では `node integrations/update.mjs` の実行後にゲートウェイを再起動してください。

同梱のバックエンドを更新しても、登録済みのアカウント情報は残ります。macOS / Linux の常駐インストールではブラウザセッション用サービスも更新されます。専用 Chrome プロファイルがログアウトされた場合は、そのウィンドウで再ログインしてください。

ゲートウェイは SSE の keepalive とトークン使用量をクライアントへ中継し、コンテキスト上限到達時の要約と再開は各クライアントが処理します。出力トークン上限やコンテキスト長の調整は [Long sessions](integrations/README.md#long-sessions) を参照してください。

長いコーディング作業で `-task` モデルを使う場合、対応モデルでは思考レベル `medium` を推奨します。バックエンドが出力上限を返さない場合の既定値は最大 65,536 トークンです。回答やツール呼び出しの前に思考が長引くと、`thinking_runaway` で停止します。Pi は古い結果の一部を非公開の一時ファイルに退避できます。[判定基準と無効化の方法](integrations/README.md#task-safeguards)を参照してください。

## ゲートウェイの運用

`make dashboard` で処理中のリクエスト、応答時間、トークン消費量、エラーを確認できます。[ダッシュボードの手引き](docs/monitor.md)では、上流が報告する値の読み方と、任意のローカル記録・オフライン再生を説明しています。稼働中のモデル一覧は [`make refresh`](docs/catalog.md) で更新できます。一覧を保存するクライアントでは別途設定の更新が必要な場合があります。

- macOS のメニューバーアプリは `make menubar` でビルドできます。[Windows のバックグラウンド起動](docs/platforms.md)も選べます。
- [障害復旧とフォールバック](docs/resilience.md)の設定前に、送信先と料金を確認してください。別の事業者にコードが送信される場合があります。
- [ツール引数の検証](docs/schema.md)・[更新と削除](docs/lifecycle.md)（macOS / Linux は `make uninstall`）・[性能比較](lab/README.md)（ローカル計測は `make bench`）

## ベンチマーク: Neon Task

2026年12月21日に `gemini-neon-task` へ同一プロンプトを送信し、自転車に乗るペリカンの 2D SVG アニメーションを単一 HTML ファイルとして生成した結果です。出力トークン上限は指定せず、thinking level `low` と `high` で各 1 回実行しました。

| Neon Task · `low` | Neon Task · `high` |
| :---: | :---: |
| ![海沿いを自転車で走るペリカンと前かごの魚](docs/neon/neon-low.gif) | ![ヤシの木の前を自転車で走る水玉スカーフのペリカン](docs/neon/neon-high.gif) |
| 145 s · 19,326 tokens · [PNG](docs/neon/neon-low.png) | 123 s · 15,903 tokens · [PNG](docs/neon/neon-high.png) |

`low` と `high` はリクエスト時に指定した値であり、上記 2 回の実行では上流サーバーからのモデルラベルは記録されていません。以下は別リクエストのデバッグログで、`model_name` は上流レスポンスからデコードされたラベル、`思考强度` はバックエンドが記録した指定値です。いずれもサーバー側の実際の計算量を示すものではありません。

```text
13:02:14  上游模型标识  model_name=Neon High
13:02:17  请求完成  200  gemini-neon-task  思考强度=high
```

[計測条件と結果](docs/neon/results.json) · [ログ抜粋](docs/neon/response.txt) · [ラベルの確認方法](integrations/README.md#checking-the-reported-thinking-level)

## ドキュメント

- [ローカル Agent・ツール基盤ガイド](docs/agent.md) — 反復 Agent ループ、Headless Blender 生成・レンダリング、ローカル/リモート MCP、Browser Use (CDP)、Computer Use、宣言型カスタム CLI 追加、権限ポリシー
- [クライアント連携ガイド](integrations/README.md) — [常駐インストール](integrations/README.md#persistent-install)、[単発実行](integrations/README.md#run-once)、[長時間セッション](integrations/README.md#long-sessions)、[同梱バックエンド](integrations/README.md#optional-backend)、[アンインストール](integrations/README.md#removal)
- [クライアント比較ラボ](lab/README.md) — 同一の不具合修正課題と独立採点スクリプトによる Pi・DSH・Hermes の比較手順
- [コントリビューションガイド](CONTRIBUTING.md) — [ローカルテスト](CONTRIBUTING.md#local-checks)と変更手順
- [セキュリティとプライバシー](SECURITY.md) — 信頼境界、ローカルトークンの保管場所、脆弱性の報告手順

## セキュリティとライセンス

バックエンドがローカルで動作していても、プロンプト・ソースコード・ツールの実行結果は外部サーバーへ送信されます。非公式バックエンドとの連携は上流の仕様変更による動作停止やアカウント制限につながる危険があります。利用前に [SECURITY.md](SECURITY.md) を確認してください。

[MIT License](LICENSE) · [Gemini-Web2API v0.2.4 License](https://github.com/Mag1cFall/Gemini-Web2API/blob/v0.2.4/LICENSE)
