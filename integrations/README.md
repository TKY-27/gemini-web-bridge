# Client integrations

[![GitHub release](https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases)](https://github.com/TKY-27/gemini-web-bridge/releases)

Gemini Web Bridge runs in two modes:

- **[Persistent install](#persistent-install)** runs a local gateway and registers Gemini Web in Pi, DeepSeek Harness (DSH), and Hermes. Codex CLI can use the gateway with a [separate profile](#codex-profile).
- **[Run once](#run-once)** launches Pi, DSH, Hermes, Codex CLI, OpenCode 2.x, Mistral Vibe or Aider through a temporary gateway without changing saved settings. Use `exec` for other OpenAI-compatible CLIs.

In both modes, clients manage conversation history, tool execution, and permissions. The local gateway authenticates client requests, validates model and thinking-level selections, holds streamed tool calls until the final event, and normalizes context overflow errors.

With the bundled backend, Task models must wait for client results before reporting local files. For recognized file creation requests with automatic tool selection, the backend buffers the answer and checks delivery claims against tool results from the current user turn. It can ask the model to correct an unsupported claim once. A repeated claim fails with `unverified_delivery`. Check the output paths before repeating any operation.

This check uses the conversation supplied by the client. It cannot inspect a remote workspace or verify file contents, sizes, or hashes. Custom tools should return the paths they wrote and explicit failure information.

## Gateway operations

| Task | Command or guide |
| --- | --- |
| Run the built-in Local Agent or expose tools over MCP | [`make agent`](../docs/agent.md), `node integrations/gemini-web.mjs mcp-serve`, or `make tools` |
| Check Google session & Vision upload readiness | [`make auth`](../docs/agent.md) or `node integrations/gemini-web.mjs auth status` |
| Inspect latency, active requests, errors and usage | [`make dashboard`](../docs/monitor.md) or `node integrations/dashboard.mjs` |
| Reload models without stopping the service | [`make refresh`](../docs/catalog.md) or `node integrations/serve.mjs --refresh` |
| Check saved registrations against live models | `node integrations/serve.mjs --doctor` |
| Build the menu bar app or run in the background on Windows | [Platform setup](../docs/platforms.md) |
| Configure failover and timeouts | [Recovery and fallback](../docs/resilience.md) |
| Check which tool arguments the gateway validates | [JSON Schema support](../docs/schema.md) |
| Record and replay a request offline | [Recording and replay](../docs/monitor.md) |

## Persistent install

These instructions cover macOS and Linux. For native Windows, see [Windows](#windows).

### Setup

1. Install Node.js 24+, npm, `make`, and `curl`. DeepSeek Harness requires Node.js 24.9+. Building the [optional backend](#optional-backend) for the first time also requires Git, Go 1.27+, and pnpm.
2. Run `make install` from the repository root:
   - The installer detects all seven supported clients on `PATH`. If none is found, interactive setup offers the choices below. Non-interactive runs require an installed client and an available chat model.
   - When `~/.gemini-web-bridge/config.json` does not exist and `GEMINI_WEB_BASE_URL` is unset, the installer checks `http://127.0.0.1:18007/v1` and builds and starts the bundled backend if the port is free. Set `GEMINI_WEB_BASE_URL` first to use a different loopback backend.
   - If no chat models are available yet, an interactive install polls every 3 seconds for up to 5 minutes. Press `Ctrl+C` to stop before provider registration.
3. On macOS and Linux, managed installs use a dedicated Chrome profile and five-minute keepalive so fresh cookies are imported automatically; sign in to Gemini in the dedicated window when it opens. To import manually instead, sign in to `https://gemini.google.com/app`, open Developer Tools → **Network**, reload, click the top `app` request, and copy the `cookie` value from **Request Headers**. Open `http://127.0.0.1:18007/`, select **Import account**, paste the value into **Import from cookie**, and import your account. Open [Setup and status](http://127.0.0.1:18008/) to check the result. Pi reloads models when you open `/model`. For stale DSH or Hermes lists, run `make connect` after your tasks finish.
4. Restart Pi, DSH, or Hermes to select **Gemini Web**. For Codex CLI, OpenCode, Mistral Vibe, or Aider, use the [launch commands](#run-once). See [Client setup](http://127.0.0.1:18008/#setup) for both options.

| Choice | Installed package | Notes |
| --- | --- | --- |
| `1` Pi | `@earendil-works/pi-coding-agent` | Installed globally via npm |
| `2` DSH | `@deepseek-ai/dsh` | Installed globally via npm; requires Node.js 24.9+ |
| `3` Hermes | Upstream Hermes CLI | Checksum-verified installer; skips browser, computer-use, and gateway service setup |
| `q` or empty | None | Cancels before making changes |

For macOS and Linux on arm64 or x64, `make install PREBUILT=1` downloads the patched backend from [Releases](https://github.com/TKY-27/gemini-web-bridge/releases) when needed and checks its SHA-256 before extraction. This requires tar and skips Go and pnpm. The same option works with `make backend`, `make backend-update`, and `make update`. Omit it to build from source.

### Managing the installation

- `make setup` — Queries the backend and prints available models, thinking levels, and token limits without modifying files.
- `make connect` — Refreshes `~/.gemini-web-bridge/config.json`, client configurations, and the gateway service against a running backend without building the backend or polling interactively.
- `integrations/install.sh --clients` — Updates saved client configurations without installing or restarting user services. Start the gateway manually from the checkout with `node integrations/serve.mjs`.

On Linux systems without `systemd --user`, `make install` prints the command to start the backend manually; rerun `make install` once the backend is listening, then start the gateway with `node ~/.gemini-web-bridge/serve.mjs`.

### Browser session services

- On macOS and Linux, `make install` and `make update` also install or refresh a dedicated Chrome window (`com.gemini-web.chrome`, profile `~/.gemini-web-bridge/chrome-cdp`) and a five-minute keepalive job (`com.gemini-web.keepalive`) when Chrome, Chromium, Brave, or Edge is installed. You sign in once in that dedicated window; the job uses its cookies through the backend browser-import API, never your normal browser profile.
- The services share the gateway's install, update and removal lifecycle and are recorded in `~/.gemini-web-bridge/session-services.json`. Logs are `chrome-cdp.log`, `chrome-cdp.err.log`, `keepalive.log`, and `keepalive.err.log` under `~/.gemini-web-bridge`.
- Use `make keepalive` to retry immediately and `make keepalive-install` to install or repair the services and reopen the dedicated Chrome window if it is not running. For another loopback port or longer sign-in wait, run `node integrations/keepalive.mjs install --cdp 127.0.0.1:9333 --timeout 600` (or pass `--json`, `--wait`, `--no-wait`). `make keepalive-uninstall` stops and removes only the session services; `make uninstall` removes them with the gateway. Customized or unrecognized service units are reported and left untouched.
- Set `GEMINI_WEB_NO_SESSION=1` to skip session services during `make install` and `make update`. `GEMINI_WEB_CDP` selects the CDP port for session-service installs (default `127.0.0.1:9222`), and `GEMINI_WEB_CHROME_PATH` selects the browser binary. Automatic re-import requires a backend with Gemini-Web2API's loopback admin endpoints (`/api/accounts/import/browser`); disable the session services if a custom backend does not expose them.
- If an older manual LaunchAgent for the same labels exists, session-service install recognizes and migrates matching units while preserving a running dedicated Chrome and its profile. Manage unrelated custom units manually.

### Client configuration

- **Pi**: Registers `integrations/pi-extension` by path under provider ID `gemini-web-local` and display name **Gemini Web**. Select models via `/model` or run `pi --model gemini-web-local/gemini-helium-task`. Keep the repository checkout in place; if you move it, run `make connect` from the new location and check `pi list` for stale paths.
- **DSH**: Merges `gemini-web-local` into `profiles/web/cordis.patch.yml`, `profiles/headless/cordis.patch.yml`, and any existing `profiles/desktop/cordis.patch.yml` under `$DSH_HOME`, which defaults to `~/.dsh`. Existing `agent-default-model` entries are preserved. Stores `GEMINI_WEB_BRIDGE_TOKEN` in `$DSH_HOME/.env` and writes per-model headless patches under `~/.gemini-web-bridge/dsh/<model-id>.yml`:
  ```sh
  dsh headless --patch "$HOME/.gemini-web-bridge/dsh/gemini-helium-task.yml" "Summarize the README"
  ```
- **Hermes**: Writes `providers.gemini-web` in `$HERMES_HOME/config.yaml`, which defaults to `~/.hermes/config.yaml`. Select via `/model` or run:
  ```sh
  hermes chat --provider gemini-web -m gemini-helium-task
  ```

### Gateway routing and backups

Persistent installs listen on `http://127.0.0.1:18008/v1` by default. The gateway [checks for new models](../docs/catalog.md) on demand and retries discovery immediately for an unknown Gemini model or thinking level. Automatic discovery changes the running catalog only.

- **Gateway port**: Set `GEMINI_WEB_BRIDGE_PORT` before running `make install`, `make connect`, or `node integrations/windows.mjs`.
- **Context limit**: Set `GEMINI_WEB_CONTEXT_LIMIT` during installation to cap advertised context windows. `make install` and `make connect` retain the saved cap. To clear it, unset the variable, run `integrations/install.sh --clients`, then `make connect`.
- **Keyless backend**: Persistent mode requires a loopback backend without an API key. For backends requiring `GEMINI_WEB_API_KEY`, use [Run once](#run-once).
- **Backups and overrides**: Modified files are backed up under `~/.gemini-web-bridge/backups/<timestamp>` with mode `0600`. Reconnecting updates catalog fields and removes disappeared models while keeping manual edits on surviving model entries. Conflicting provider URLs or symlinks abort before writing changes.
- **Service files**: Existing `com.gemini-web.bridge` service definitions are kept on reconnect. Update the `node` path in the service file if you relocate your Node.js installation.

## Windows

Windows support is experimental and runs on native Node.js without Make or WSL.

Start an OpenAI-compatible local backend first. The [Gemini-Web2API v0.2.4 Windows x64 release](https://github.com/Mag1cFall/Gemini-Web2API/releases/tag/v0.2.4) listens on `http://127.0.0.1:8007/v1` by default and supports direct Chrome profile import at `http://127.0.0.1:8007/` under **Import account** → **Import from Chrome**. Because it is an unpatched upstream build, its Task thinking levels can differ from the patched backend built on macOS and Linux.

1. Install Node.js 24+ and npm. DeepSeek Harness requires Node.js 24.9+. Open PowerShell in the repository root. If your backend listens on another port, set `$env:GEMINI_WEB_BASE_URL` to its loopback `/v1` URL. Run `node integrations/windows.mjs`. The installer detects executables for all seven clients on `PATH` and global npm installs of Pi, DSH, Codex CLI, and OpenCode. It offers to install Pi or DSH if none is found.
2. Keep the terminal open while working because `windows.mjs` runs the gateway in the foreground after saving settings. In a second terminal, run `node integrations/serve.mjs --doctor` to confirm catalog sync, then restart your client.
3. Press `Ctrl+C` to stop the gateway. On later sessions, start your backend and run `node integrations/serve.mjs` or opt into [background startup](../docs/platforms.md). Use `node integrations/serve.mjs --refresh` to refresh the live catalog. To update saved client lists, stop the gateway and rerun `node integrations/windows.mjs`.

## Codex profile

Install Codex CLI separately. Existing installations should refresh the gateway with `make connect` on macOS or Linux, or rerun `node integrations/windows.mjs` on Windows. With the gateway running, choose a registered model:

```sh
node integrations/gemini-web.mjs codex-profile --model gemini-auto
codex -p gemini-web
```

This creates `gemini-web.config.toml` in `CODEX_HOME`, which defaults to `~/.codex`, without overwriting existing files. Plain `codex` keeps using your usual settings. The profile reads the current gateway token and port at launch; if the gateway port or Node.js path changes, move the old file aside and generate it again. Tested with Codex CLI 0.179.0; mobile profile selection is unverified.

## Check registration

While the gateway is running, check synchronization across the backend, `~/.gemini-web-bridge/config.json`, and the live gateway:

```sh
node integrations/serve.mjs --doctor
```

`--doctor` compares model IDs, display names, input modalities, context and output limits, and thinking levels without sending completion requests. It reports the number of requests waiting for a cooldown and the last issue since startup, including a retry time when known. A previous issue can remain visible after recovery. Check `connection_refused` against the backend service, `truncated_stream` against connection interruptions, and `output_limit` against the size of the requested edit. It does not inspect client preferences, check Google account quotas, or verify server-side compute.

If the gateway differs from the backend, run `make refresh`. If only saved registrations differ, check account availability first. For a persistent catalog change, run `make connect` on macOS or Linux, or stop the gateway and rerun `node integrations/windows.mjs` on Windows, then restart your client.

## Run once

Start a local backend first. Use `setup` to inspect capacities and launch commands, or `models` for a compact tab-separated list:

```sh
node integrations/gemini-web.mjs setup
node integrations/gemini-web.mjs models
```

The default backend URL is `http://127.0.0.1:18007/v1` on macOS and Linux, and `http://127.0.0.1:8007/v1` on Windows.

| Option / Variable | Description |
| --- | --- |
| `GEMINI_WEB_BASE_URL` | Loopback `http:` or `https:` base URL on `127.0.0.1`, `localhost`, or `[::1]`, including `/v1`. |
| `GEMINI_WEB_API_KEY` | Optional upstream bearer key. Requires `GEMINI_WEB_BASE_URL` to be set explicitly. Never pass browser cookies here. |
| `GEMINI_WEB_CONTEXT_LIMIT` | Optional positive integer token cap on the context window advertised to the client. |
| `--model ID` | Model ID from `setup`. Defaults to `gemini-auto` when available. |
| `--thinking LEVEL` | Thinking level supported by the model: `off`, `minimal`, `low`, `medium`, `high`, or `max`. |
| `--profile headless\|web` | DSH profile for the `dsh` subcommand. Defaults to `headless`. |
| `--` | Passes all remaining arguments directly to the client CLI. |

Install the CLI separately and start a local backend before launching it. The bridge does not change your saved provider, sandbox, or approval settings.

- **Codex CLI** uses the backend's native Responses API over HTTP through a temporary `-c` provider override. Plain `codex` keeps using your usual provider, and the temporary route is not registered in the desktop or mobile app. Codex may warn about missing model metadata, and `--thinking` pins the requested level for the session.
- **OpenCode 2.x** runs with `--standalone` and a process-local `OPENCODE_CONFIG_CONTENT` provider, passing reported context and output limits and pinning `--thinking` for the session. Any existing `OPENCODE_CONFIG_CONTENT` value must be valid JSON.
- **Mistral Vibe** uses process-local provider settings. Run `node integrations/gemini-web.mjs vibe`. Vibe 3.2.2 requires token usage in the stream.
- **Aider** uses the selected model for the main, weak and editor roles. Run `node integrations/gemini-web.mjs aider`.
- **Other CLIs** can use `node integrations/gemini-web.mjs exec --model ID -- COMMAND [ARGS...]`. This sets `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `OPENAI_MODEL` for the child. Use a trusted command that honors the base URL and pass its own model flag if it ignores `OPENAI_MODEL`. Commands run directly without shell expansion.

Interactive session examples:

```sh
node integrations/gemini-web.mjs codex --model gemini-neon-task --thinking medium
node integrations/gemini-web.mjs opencode --model gemini-neon-task --thinking medium
node integrations/gemini-web.mjs pi --model gemini-neon-task --thinking medium
node integrations/gemini-web.mjs dsh --model gemini-neon-task --thinking medium --profile web
node integrations/gemini-web.mjs hermes --model gemini-neon-task --thinking medium
```

Single-prompt non-interactive examples:

```sh
MODEL=gemini-helium-task
node integrations/gemini-web.mjs codex --model "$MODEL" -- exec "Summarize the README"
node integrations/gemini-web.mjs opencode --model "$MODEL" -- run "Summarize the README"
node integrations/gemini-web.mjs pi --model "$MODEL" -- --no-session --print "Summarize the README"
node integrations/gemini-web.mjs dsh --model "$MODEL" -- "Summarize the README"
node integrations/gemini-web.mjs hermes --model "$MODEL" -- -Q -q "Summarize the README"
```

Client notes:
- **Pi** loads a temporary extension written to the system temporary directory.
- **DSH** loads a temporary `--patch` file and can send a separate `low` request to generate a session title.
- **Hermes** runs `hermes chat --cli --provider custom` and maps `--thinking off` to `--reasoning none`. Hermes Agent 1.0.8 requires a context window of at least 64,000 tokens.

## Long sessions

### Rate limits and restarts

Resume from the client's saved chat after a disconnect. Check the workspace and tool results first, especially for commands that may have completed before the connection closed. When a Responses continuation returns `previous_response_not_found`, send the full history without `previous_response_id`. Silently dropping that ID would lose the earlier turns.

For streaming Chat Completions, the DSH route sends `X-GWB-Wait: 7200`. When a 429 includes a numeric `Retry-After` or Gemini-Web2API reports a stream cooldown within that budget, the gateway keeps the connection open with SSE pings and retries the same model once. Cancel the request to stop waiting; the gateway cannot resume a disconnected session.

The gateway does not replay after content has been sent, after a second rate limit, or without a usable delay. The client may apply its own retry policy. Set `X-GWB-Wait` to `"0"` on the DSH provider to disable gateway waiting. DSH request and stream idle timeouts default to 130 minutes on this route, and shorter custom timeouts can interrupt recovery.

The DSH route starts retry backoff at 1.5 seconds. With DSH 0.2.2-rc.5 this gives five retries over about 30 seconds for transient failures. Reconnect existing installations to refresh the route. Explicit retry policies are preserved.

### Task safeguards

For long coding sessions on a `-task` model, try `medium` if the catalog offers it. Keep `high` for shorter histories, roughly below 60k input tokens. The bridge preserves your selected thinking level.

When the backend reports no output limit, Task models default to 65,536 tokens or half the context window, whichever is smaller. The gateway applies the advertised ceiling to Chat (`max_tokens` or `max_completion_tokens`) and Responses (`max_output_tokens`) before forwarding. A smaller requested limit is preserved.

With tools available and tool choice enabled, the gateway monitors visible reasoning until the first answer, refusal or tool call. More than 22 nonblank lines or 2,400 characters triggers `thinking_runaway`. The optional time limit is off by default because the backend buffers long tool arguments before sending them. Buffered replies can only be checked when they arrive. See [threshold settings](../docs/resilience.md#task-reasoning-limits). These checks can stop legitimate reasoning and cannot detect every unsupported claim. Review previous tool results and shorten the history before retrying.

With Pi's `read` tool available, both the installed extension and one-shot launcher try to keep large Task requests near 150,000 UTF-8 bytes, roughly 50k tokens depending on the content. Pi replaces older long text results, then older long assistant text, with a head and tail preview and a path to the full text. System and user instructions, tool IDs, the latest tool batch and the original Pi session remain intact. The gateway receives the previews and local paths. Files are private to the local user and removed on normal session shutdown. A crash may leave a `gwb-pi-*` directory in the system temporary folder. Set `GEMINI_WEB_PI_OFFLOAD=0` before starting Pi to keep everything inline.

### Truncated tool calls and output limits

In Gemini-Web2API, thinking tokens, assistant text, and tool call JSON arguments count toward the same output limit. Because the gateway buffers tool calls and discards any stream that stops before `[DONE]` or finishes with `length` instead of `tool_calls`, an oversized file write can stop with a length warning and no applied edit. Check the target file before continuing and split large writes into smaller edits.

### Lowering the advertised context window

Check reported capacities with `node integrations/gemini-web.mjs setup`. If the backend rejects long conversations before your client triggers compaction, cap the advertised context window with `GEMINI_WEB_CONTEXT_LIMIT` while leaving room for system prompts, tool schemas, and compaction summaries:

```sh
GEMINI_WEB_CONTEXT_LIMIT=131072 node integrations/gemini-web.mjs pi --model gemini-helium-task --thinking medium
GEMINI_WEB_CONTEXT_LIMIT=131072 node integrations/gemini-web.mjs dsh --model gemini-helium-task --thinking medium
GEMINI_WEB_CONTEXT_LIMIT=131072 node integrations/gemini-web.mjs hermes --model gemini-helium-task --thinking medium
```

In PowerShell, use a dedicated window so the variable applies only to that session:

```powershell
$env:GEMINI_WEB_CONTEXT_LIMIT = "131072"
node integrations/gemini-web.mjs pi --model gemini-neon-task --thinking medium
```

`GEMINI_WEB_CONTEXT_LIMIT` never raises a smaller reported context window or alters an explicit output limit, and it excludes any model whose `max_tokens` equals or exceeds the capped window. For models without a reported window, it sets the window to the specified value.

### Compaction and keepalives

- **History fidelity**: After any client-side compaction, the gateway preserves messages, `tool_call_id` values, and token usage. The gateway never drops messages or replays tool calls.
- **Overflow normalization**: Backend `context_length_exceeded` and `context_window_exceeded` errors over HTTP `400`, `413`, or `422` and mid-stream SSE are converted to a sanitized `context_length_exceeded` error so each client can compact and retry without exposing upstream error text.
- **Keepalives and timeouts**: Upstream SSE `: ping` comments are forwarded immediately while tool calls are buffered, and any stream chunk resets the gateway's 10-minute upstream idle timeout.

## Checking the reported thinking level

`node integrations/gemini-web.mjs setup` lists the thinking levels advertised by the backend, selectable via `/thinking` in Pi or `--thinking` in the launcher. Patched backend logs distinguish the requested level from the upstream response label, as shown in [`docs/neon/response.txt`](../docs/neon/response.txt):

- **`model_name`**: Decoded from the upstream HTTP stream in [`channel.go`](https://github.com/Mag1cFall/Gemini-Web2API/blob/6aff72e968ad8c3ca56d56286264b15eca31fdca/internal/gemini/channel.go#L288-L376) and [`decoder.go`](https://github.com/Mag1cFall/Gemini-Web2API/blob/6aff72e968ad8c3ca56d56286264b15eca31fdca/internal/gemini/decoder.go#L376-L389), and logged at debug level by [`backend/task-thinking.patch`](backend/task-thinking.patch) whenever the metadata changes.
- **`思考强度`**: The level requested before generation in [`client.go`](https://github.com/Mag1cFall/Gemini-Web2API/blob/6aff72e968ad8c3ca56d56286264b15eca31fdca/internal/gemini/client.go#L503), printed when the request finishes.

To count recognized `model_name` labels in a debug log:

```sh
grep '上游模型标识' "$HOME/.gemini-web2api/console.log" |
  grep -Eo 'model_name=(Carbon|Helium|Neon) (Low|Medium|High)' | sort | uniq -c
```

A single request can emit multiple metadata frames, and neither field measures server compute or separates concurrent requests. Keep raw backend logs private.

## Optional backend

`make backend` clones [Gemini-Web2API v0.2.4](https://github.com/Mag1cFall/Gemini-Web2API/tree/v0.2.4), applies [`backend/task-thinking.patch`](backend/task-thinking.patch) to expose full chat thinking levels on `-task` models and log upstream `model_name` metadata, builds the web admin UI, and compiles `bin/gemini-web2api`. Requires Git, Go 1.27+, Node.js 24+, and pnpm. Review [`backend/LICENSE.Gemini-Web2API`](backend/LICENSE.Gemini-Web2API) before redistributing binaries.

- `make backend` only builds `./bin/gemini-web2api`; `make install` runs it automatically when provisioning a fresh local backend.
- On fresh service creation, `make install` copies the binary to `~/.gemini-web2api/bin/gemini-web2api` and registers `com.gemini-web.backend` with `GEMINI_CONTINUE_SESSION=true`, allowing the backend to send incremental turns when conversation history matches. Existing backend services and binaries are left untouched.
- `integrations/backend/keepalive.sh` is a manual and legacy LaunchAgent wrapper around `node integrations/gemini-web.mjs auth keepalive`. It checks `/readyz` and stays silent when an account is available. Otherwise it re-imports enabled accounts from a signed-in Chrome CDP session through the running backend admin API and hot-refreshes the installed gateway. Optional positional arguments: `BASE_URL` and `CDP_ADDRESS` (default `127.0.0.1:9222`). A third `AUTH_DIR` argument is accepted for compatibility and ignored. Managed installs use the session services above instead.

### Updating the service

For an older three-file gateway, read the [migration instructions](../docs/lifecycle.md) before updating.

From a Git clone, run `make check-update` to compare the checkout with `origin` and installed services with the local checkout. Finish active tasks, including requests waiting for a rate limit reset, before running `make update`. The managed gateway blocks updates during active requests and rejects new requests during the switchover. If an older gateway cannot report activity, confirm it is idle before using `make update ASSUME_IDLE=1`. This cannot detect work between requests, standalone clients, or direct backend calls.

- A clean `main` advances by fast-forward only. A detached release tag follows the latest stable tag. Prerelease installs also consider alpha, beta, and RC tags.
- On macOS and Linux, the updater refreshes the managed gateway and browser session services, and rebuilds the managed local backend when needed. It preserves client settings and the saved model list. To update saved DSH and Hermes lists, rerun `make connect`.
- On Windows, use `node integrations/update.mjs --check` and `node integrations/update.mjs`. Only the checkout changes. Restart any foreground gateway from the updated checkout.

If a service check fails, the updater attempts to restore the previous files before advancing the checkout. This does not cover database migrations or forced termination.

On macOS and Linux, `make backend-update` updates only the backend. It builds the pinned revision, verifies the managed service, then replaces its executable and restarts it. Failed startup, failed model discovery or a drop in the number of registered or available accounts reported by `/readyz` triggers automatic restoration after retries. `make backend-rollback` restores the previous executable from `~/.gemini-web2api/bin/gemini-web2api.previous`. If the gateway is stopped and refuses connections, first confirm no tasks are running, then use `make backend-rollback ASSUME_IDLE=1`. Only the binary is rolled back; back up data separately before schema changes.

Run `make connect` to restart the gateway and refresh client routes, then verify with `node integrations/serve.mjs --doctor`.

## Removal

- **Codex**: Remove only the generated `gemini-web.config.toml` from `CODEX_HOME`.
- **Windows gateway**: Press `Ctrl+C` in the foreground gateway terminal or run `node integrations/windows.mjs service remove` for a registered background task.
- **Managed macOS or Linux gateway**: Run [`make uninstall`](../docs/lifecycle.md). It also stops and removes generated `com.gemini-web.chrome` and `com.gemini-web.keepalive` services when they match the recorded receipt. Client settings, backups and the backend are kept. The following manual commands are alternatives for older installations.
- **macOS gateway service**:
  ```sh
  launchctl unload -w ~/Library/LaunchAgents/com.gemini-web.bridge.plist
  rm -f ~/Library/LaunchAgents/com.gemini-web.bridge.plist
  ```
- **Linux gateway service**:
  ```sh
  systemctl --user disable --now com.gemini-web.bridge.service
  rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/com.gemini-web.bridge.service"
  systemctl --user daemon-reload
  ```
- **Pi**: Run `pi remove "$PWD/integrations/pi-extension"` from the repository root, or pass the path listed by `pi list`.
- **DSH**: Remove `gemini-web-local` under `providers` in `$DSH_HOME/profiles/*/cordis.patch.yml` and delete `GEMINI_WEB_BRIDGE_TOKEN` from `$DSH_HOME/.env`.
- **Hermes**: Remove `providers.gemini-web` from `$HERMES_HOME/config.yaml`.
- **Bridge state**: Verify your client settings against any backups in `~/.gemini-web-bridge/backups`, then delete `~/.gemini-web-bridge`.
- **Optional backend service**: Unload `~/Library/LaunchAgents/com.gemini-web.backend.plist` on macOS or disable `${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/com.gemini-web.backend.service` on Linux if no longer needed.

## Compatibility

Any loopback OpenAI-compatible backend works if it satisfies the gateway contract:

- **`GET /v1/models`**: Returns `{ "data": [...] }` with unique string `id` entries. Entries with `available_account_count: 0` or without `text` in `input_modalities` are skipped. Optional fields: `display_name`, `available_account_count`, `thinking_levels` from `off`, `minimal`, `low`, `medium`, `high`, and `max`, `input_modalities` from `text` and `image`, `context_window` or `context_length`, and `max_tokens` or `max_output_tokens`.
- **Capacity defaults**: Apart from the [Task output budget](#task-safeguards), missing capacities appear as `client default` in `setup` and are omitted from DSH and Hermes configs so each client uses its own default. Because Pi 1.10.0 requires numeric capacities for `--list-models`, the Pi extension falls back to `128000` for `contextWindow`, uses `contextWindow` as the `maxTokens` ceiling when omitted, and sets zero placeholder costs.
- **`POST /v1/chat/completions`**: Accepts OpenAI messages, `reasoning_effort`, and function `tools` up to 32 MiB. Streaming responses must send single-line JSON `data:` frames, sequential 0-based tool call `index` deltas with `id`, `type: "function"`, and `function.name` on the first fragment and valid JSON object strings across `function.arguments`, a `finish_reason` of `stop`, `length`, `content_filter`, or `tool_calls`, and `data: [DONE]`.
- **`POST /v1/responses`**: Requires a backend that implements foreground Responses with string or array input. SSE uses single-line JSON events ending in `response.completed` or `response.incomplete`. Function and custom tool calls come from the validated completed output. Background jobs, stored response retrieval, and remote compaction endpoints are not proxied.
- **Metadata verification**: If a reply includes `model` or `reasoning_effort`, the gateway rejects mismatches against the request with HTTP `502`. Omitted metadata leaves server-side settings unverified.

See [SECURITY.md](../SECURITY.md) for trust boundaries and credential handling.
