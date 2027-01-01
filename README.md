<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo/mark-dark.svg">
    <img src="docs/logo/mark-light.svg" width="120" alt="Gemini Web Bridge logo">
  </picture>
  <br>
  Gemini Web Bridge
</h1>

<p align="center">
  <a href="https://github.com/TKY-27/gemini-web-bridge/releases"><img src="https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases&amp;style=for-the-badge&amp;labelColor=24292f&amp;color=0969da" alt="GitHub release"></a>
  <img src="https://img.shields.io/badge/Educational%20Purposes-Only-22863a?style=for-the-badge&amp;labelColor=ffffff" alt="Educational Purposes Only">
</p>

<p align="center">English · <a href="README.ja.md">日本語</a> · <a href="README.zh-CN.md">简体中文</a></p>

Use Gemini Web models in Pi, DeepSeek Harness, Hermes, Codex CLI, OpenCode 2.x, Mistral Vibe, or Aider, or run multi-tool workflows directly through the built-in [Local Agent and MCP server](docs/agent.md) across files, external CLIs, Headless Blender, Browser Use (CDP), Computer Use, and MCP.

Gemini Web Bridge runs a loopback gateway between your client and a local OpenAI-compatible backend such as [Gemini-Web2API](https://github.com/Mag1cFall/Gemini-Web2API/tree/v0.2.4). Your default model, other providers, tool execution, and permission prompts remain unchanged. To launch a client against an existing backend without installing a background service, see [Run once](integrations/README.md#run-once).

## Installation

Requires Node.js 24+ and npm. DeepSeek Harness requires Node.js 24.9+.

```sh
git clone https://github.com/TKY-27/gemini-web-bridge.git
cd gemini-web-bridge
```

| Platform | Command | Prerequisites |
| --- | --- | --- |
| macOS / Linux | `make install` | `make` and `curl`. Building the bundled backend for the first time also requires Git, Go 1.27+, and pnpm. |
| Windows | `node integrations/windows.mjs` | Experimental. Start a local backend like the [Gemini-Web2API Windows build](https://github.com/Mag1cFall/Gemini-Web2API/releases/tag/v0.2.4) first. |

On arm64 or x64 macOS and Linux, run `make install PREBUILT=1` to use the [prebuilt backend](https://github.com/TKY-27/gemini-web-bridge/releases) instead of building from source. This requires `tar` and skips Go and pnpm. Use `make update PREBUILT=1` for subsequent updates.

A single install registers Gemini Web in Pi, DeepSeek Harness, and Hermes when found on `PATH`. Codex CLI, OpenCode, Mistral Vibe, and Aider use launch commands without registration. Any one of the seven clients is enough to install the gateway.

If none is found, interactive setup offers to install Pi, DeepSeek Harness, or Hermes on macOS and Linux, or Pi or DeepSeek Harness on Windows.

- **macOS / Linux**: Registers a `launchd` on macOS or `systemd` user service on Linux for the gateway. When no custom URL is set and nothing listens on `127.0.0.1:18007`, `make install` also installs and starts the patched local backend. Run [`make check`](CONTRIBUTING.md#local-checks) first if you want to run the offline test suite without a Google account.
- **[Windows](integrations/README.md#windows)**: Saves client settings and runs the gateway in the foreground. Keep that terminal open while working. On later sessions, start your backend and run `node integrations/serve.mjs`.

### Helium Task Unlimited plugin

If Google still offers Helium Task after you reach your regular quota, this plugin lets you keep using it on the same account. Google's limits still apply.

The macOS and Linux ZIPs are separate downloads on [Releases](https://github.com/TKY-27/gemini-web-bridge/releases). After installing the bridge, [verify the ZIP](plugins/README.md) for your platform, extract it into `plugins/`, and run `./plugins/helium-task-unlimited/install.sh` from the repository root.

## Paid models and authentication

After installation, open [Client setup](http://127.0.0.1:18008/#setup) for registration and launch commands or [Accounts](http://127.0.0.1:18008/#account) for import instructions. If you changed the port, use the address printed by the installer.

`make install` starts a local Gemini-Web2API server with an admin console at `http://127.0.0.1:18007/`. Until you import a Google account, it serves signed-out guest models only.

### macOS and Linux

1. When Chrome, Chromium, Brave, or Edge is installed, managed `make install` starts a dedicated Chrome profile at `~/.gemini-web-bridge/chrome-cdp` and waits up to 5 minutes for sign-in when run in a terminal. Sign in to `https://gemini.google.com/app` in that window.
2. The installer imports the signed-in account automatically, and a keepalive check every 5 minutes refreshes the stored session from that profile. Run `make keepalive` to retry immediately or `make keepalive-install` to install or repair the services and reopen the window if needed. If Google signs the profile out, sign in again in the dedicated window.
3. To import manually instead, sign in to `https://gemini.google.com/app`, open Developer Tools → **Network**, reload, click the top `app` request, copy the `cookie` value from **Request Headers**, open `http://127.0.0.1:18007/`, select **Import account**, and paste it into **Import from cookie**.
4. In Pi, open `/model` to see new models immediately. If DSH or Hermes still shows an old list, run `make connect` after your tasks finish and restart the client.

### Windows

1. Open the local backend console at `http://127.0.0.1:8007/`, select **Import account**, and import your signed-in profile under **Import from Chrome**.
2. In Pi, open `/model`. For an outdated DSH or Hermes list, stop the gateway with `Ctrl+C`, rerun `node integrations/windows.mjs` and restart the client.

Run `node integrations/gemini-web.mjs setup` to check available model IDs. Models listed after `No available account at this endpoint:` have no active account assigned.

A session cookie grants access to your Google account. Never paste it into a terminal or client configuration file. To use Gemini without session cookies, set an [official Gemini API key](https://ai.google.dev/gemini-api/docs/api-key) directly in your client. Gemini API billing and quotas are separate from Google AI web plans.

## Usage

Restart your client and start a new chat. Select your previous provider at any time to switch back.

| Client | Selecting Gemini Web |
| --- | --- |
| Pi | Open `/model` and select `gemini-web-local`. Keep this repository in place because Pi loads `integrations/pi-extension` from it. |
| DSH Web | Run `dsh web` and select **Gemini Web** from the model menu in the composer. |
| Hermes | Run `hermes setup` on first use, then open `/model` and select `gemini-web`. |
| Codex CLI | Run `node integrations/gemini-web.mjs codex` for one session or use `codex -p gemini-web` after creating the profile below. |
| OpenCode 2.x | Run `node integrations/gemini-web.mjs opencode` for one session. |
| Mistral Vibe / Aider | For a single session, run `node integrations/gemini-web.mjs vibe` or `node integrations/gemini-web.mjs aider`. |
| Built-in Local Agent | Run `node integrations/gemini-web.mjs agent` (or `make agent`; add `--sandbox auto` or `--sandbox strict` for OS kernel isolation via macOS Seatbelt / Linux Bubblewrap) to use Workspace & CLI tools, Headless Blender, local/remote MCP, Browser Use (CDP), Computer Use, and custom tool manifests directly with Gemini Web models. |
| MCP Clients (Gemini Desktop, Pi, Claude, Codex) | Run `node integrations/gemini-web.mjs mcp-serve` as a `stdio` MCP server to mount Bridge's local tool suites in any MCP client. Check session & Vision upload readiness with `node integrations/gemini-web.mjs auth status` (or `make auth`). See the [Agent & Tool Platform guide](docs/agent.md). |

If Gemini Desktop can access a folder without MCP, you can also use the manual [Blender helper](docs/blender.md) to inspect a scene or render one frame with your approval. Run `node integrations/gemini-web.mjs tools check` (or open [Agent & Tools](http://127.0.0.1:18008/#agent)) to inspect detected local tools.

If an expected model is missing, run `node integrations/serve.mjs --doctor` while the gateway is running. It compares the backend catalog, saved configuration, and active gateway list without sending a completion request.

With the persistent gateway running, use `node integrations/gemini-web.mjs codex-profile --model gemini-auto` once, then `codex -p gemini-web`. This creates a [separate profile](integrations/README.md#codex-profile) without editing your normal Codex configuration.

DSH can wait up to two hours for a known rate limit reset before retrying once. Use `--doctor` to see pending requests and the last issue.

If you installed the old three-file gateway, follow the [migration steps](docs/lifecycle.md) before your first update.

Run `make check-update` to check for updates. Once all tasks finish, run [`make update`](integrations/README.md#updating-the-service) to update the checkout and managed macOS/Linux services without changing your settings. On Windows, run `node integrations/update.mjs` to update the checkout, then restart the gateway.

Updating the bundled backend preserves imported accounts. Managed macOS and Linux installs also refresh the browser session services; if Google signs out the dedicated Chrome profile, sign in there again.

The gateway forwards SSE keepalives and token usage to your client, which handles context compaction and recovery. See [Long sessions](integrations/README.md#long-sessions) for output limits and context window tuning.

For long coding sessions on `-task` models, start with `medium` thinking where supported. The default output budget is up to 65,536 tokens when the backend omits a limit. The gateway stops excessive reasoning before an answer or tool call with `thinking_runaway`. Pi can move older results to private temporary files. See [Task safeguards and opt-out settings](integrations/README.md#task-safeguards).

## Operating the gateway

Run `make dashboard` to inspect active requests, latency, token usage and errors. The [dashboard guide](docs/monitor.md) explains which fields come from the backend and how to opt into local recording and offline replay. Use [`make refresh`](docs/catalog.md) to reload the running catalog. Clients with saved model lists may need a separate configuration refresh.

- Build the macOS menu bar app with `make menubar` or set up [Windows background startup](docs/platforms.md).
- Review [recovery and optional fallback](docs/resilience.md) before enabling a second provider. Requests may contain private code and incur charges.
- See [tool validation](docs/schema.md), [upgrade and removal](docs/lifecycle.md) (`make uninstall` on macOS/Linux), and [benchmarks](lab/README.md) (`make bench` for a local gateway benchmark).

## Benchmark: Neon Task

On December 21, 2026, `gemini-neon-task` generated a self-contained HTML file with a 2D SVG animation of a pelican riding a bicycle at `low` and `high` thinking levels from the same prompt with no output token limit.

| Neon Task · `low` | Neon Task · `high` |
| :---: | :---: |
| ![Pelican cycling by the sea with fish in the front basket](docs/neon/neon-low.gif) | ![Pelican in a polka-dot scarf cycling past palm trees](docs/neon/neon-high.gif) |
| 145 s · 19,326 tokens · [PNG](docs/neon/neon-low.png) | 123 s · 15,903 tokens · [PNG](docs/neon/neon-high.png) |

`low` and `high` are the thinking levels requested by the client. Neither run captured an upstream model label. The debug log below, recorded from a separate request, shows the upstream response label `model_name` alongside the requested level `思考强度`; neither field measures server compute.

```text
13:02:14  上游模型标识  model_name=Neon High
13:02:17  请求完成  200  gemini-neon-task  思考强度=high
```

[Benchmark metadata](docs/neon/results.json) · [Log excerpts](docs/neon/response.txt) · [Verifying thinking levels](integrations/README.md#checking-the-reported-thinking-level)

## Documentation

- [Local Agent & Tool Platform](docs/agent.md) — Built-in Agent loop, Headless Blender 3D creation/rendering, local & remote MCP, Browser Use (CDP), Computer Use, declarative custom CLI manifests, and permission policies
- [Client integrations](integrations/README.md) — [Persistent install](integrations/README.md#persistent-install), [one-shot sessions](integrations/README.md#run-once), [long sessions](integrations/README.md#long-sessions), [optional backend](integrations/README.md#optional-backend), and [removal](integrations/README.md#removal)
- [Client comparison lab](lab/README.md) — Reproducible bug-fix fixture and independent grader for Pi, DSH, and Hermes
- [Contributing](CONTRIBUTING.md) — [Local checks](CONTRIBUTING.md#local-checks) and pull request guidelines
- [Security and privacy](SECURITY.md) — Trust boundaries, local token storage, and vulnerability reporting

## Security and license

A local backend still forwards prompts, source code, and tool outputs to external servers. Unofficial web integrations can break when upstream protocols change and can trigger account restrictions. Review [SECURITY.md](SECURITY.md) before connecting an account.

[MIT License](LICENSE) · [Gemini-Web2API v0.2.4 License](https://github.com/Mag1cFall/Gemini-Web2API/blob/v0.2.4/LICENSE)
