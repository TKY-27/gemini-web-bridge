# Security and privacy

## Reporting a vulnerability

Do not post sensitive details, session cookies, or exploit material in public issues or pull requests.

- If **Security → Report a vulnerability** is enabled on the repository, submit a private advisory there.
- Otherwise, open a minimal contact request asking a maintainer for a private reporting channel without disclosing technical details.
- Include the affected commit, OS, client version, impact, and a minimal reproduction using synthetic data. Never send account cookies, browser storage exports, or private keys.

## Trust boundaries

### Upstream data exposure

Connecting to a loopback address on `127.0.0.1`, `localhost`, or `[::1]` does not mean inference runs locally. A local backend receives your prompts, source files, and tool outputs and forwards them to external servers. Verify who operates the backend and how it handles data before connecting a workspace.

The [fallback route](docs/resilience.md) is off by default. Enabling it authorizes a second endpoint to receive the request, including conversation history, tool definitions, file contents and tool results. A remote API may bill you even if the original backend already processed the request. Use a dedicated key and check both providers' retention policies.

[Recording](docs/monitor.md) is a separate opt-in. Treat recordings as sensitive workspace data. Keep them outside repositories, synced directories and bug reports. Replay only trusted recordings and check retention on the backend separately.

### Tool validation and execution

On the standard `/v1/chat/completions` and `/v1/responses` endpoints, the gateway validates model IDs, `reasoning_effort`, tool names, and tool call JSON objects, holding streamed tool calls until both `finish_reason` and `[DONE]` arrive so truncated or malformed calls are discarded. For Responses, the gateway releases function, custom, and declared native client tool calls (`local_shell_call`, `shell_call`, `apply_patch_call`, `computer_call`, and upstream `mcp_call`) only from validated `response.completed` output. Custom tool input is a string whose format the client must check. Standard inference routes never execute tools on the gateway; your client validates arguments, prompts for permission, and enforces sandboxing. Review your client's approval settings before running tasks on live repositories.

Function arguments are checked against the [supported JSON Schema keywords](docs/schema.md). Clients must still validate the complete tool contract and authorize each action.

When you explicitly launch the [Agent CLI or MCP server](docs/agent.md) (`gemini-web.mjs agent` or `gemini-web.mjs mcp-serve`), or enable `POST /v1/agent/completions` programmatically with a dedicated `agent.token` separate from the inference token, tool execution runs under your local user account subject to `--policy` (`read-only`, `interactive`, `workspace-write`, or `full-auto`), workspace `realpath` confinement, URL scheme/metadata filtering, and child-process environment sanitization. Passing `--sandbox auto` or `--sandbox strict` adds OS-level kernel confinement for CLI, Python, and plugin subprocesses via macOS Seatbelt (`/usr/bin/sandbox-exec`) or Linux Bubblewrap (`bwrap`), restricting filesystem writes to workspace roots, masking host credential directories (`~/.gemini-web2api`, `~/.gemini-web-bridge`, `~/.ssh`), and optionally isolating outbound network access (`--sandbox-network loopback|deny`). Workspace custom tool manifests (`.gwb/tools/*.json`) remain disabled until explicitly hash-approved via `gemini-web.mjs tools trust`. On `/v1/agent/completions`, automatic provider fallback and session recording are disabled by default so local tool outputs are not forwarded to secondary endpoints.

The standalone [Blender helper](docs/blender.md) remains available as a separate, manually confirmed command. GUI applications, browsers, and Blender still operate with local user permissions where OS sandboxing is disabled (`--sandbox off`) or unavailable; only open scenes, repositories, and MCP servers you trust.

### Lab grading isolation

`node lab/lab.mjs check` runs candidate `windows.mjs` code in a temporary directory under Node.js `--permission` with `--allow-fs-read` restricted to that directory. Node's permission model is not an OS sandbox; grade only trusted workspaces.

## Credentials and local tokens

### Google account sessions

Never commit or attach session cookies, authentication directories, or browser exports, and never place session cookies in `GEMINI_WEB_API_KEY` or client configuration files. If a Google session is exposed, revoke it immediately in [Google Account device management](https://support.google.com/accounts/answer/3067630) even after deleting local copies.

### Local setup page

The persistent gateway serves a read-only setup page on its loopback port. Local applications can see model names, thinking levels, connection and account readiness, backend address and request counts without the API token. Keep this port private. The page does not receive account identifiers, prompts, cookies or tokens.

### Persistent gateway tokens

Persistent installation routes only the Gemini Web provider through the loopback gateway and writes a generated bearer token with file mode `0600` to:

- `~/.gemini-web-bridge/config.json` and timestamped backups under `~/.gemini-web-bridge/backups`
- `GEMINI_WEB_BRIDGE_TOKEN` in `$DSH_HOME/.env`, defaulting to `~/.dsh/.env`
- `providers.gemini-web.api_key` in `$HERMES_HOME/config.yaml`, defaulting to `~/.hermes/config.yaml`

Keep these files private. Any process running under your OS user account can read them or connect directly to a keyless local backend. Use persistent mode only on a trusted single-user machine.

### One-shot launcher tokens

`node integrations/gemini-web.mjs` keeps `GEMINI_WEB_API_KEY` inside the gateway process, strips it from the child environment, and issues a single-run token via `GWB_RUN_TOKEN` for Pi, DSH, and Codex, via `OPENCODE_CONFIG_CONTENT` for OpenCode, via `OPENAI_API_KEY` for `exec`, or via `OPENAI_BASE_URL`, `OPENAI_API_KEY`, and `--api-key` for Hermes. On multi-user systems, `--api-key` passed on the `hermes` command line can be visible to local users permitted to inspect process arguments while Hermes runs.

Mistral Vibe receives the temporary token through `GWB_RUN_TOKEN` and Aider through `OPENAI_API_KEY`. The launcher also removes `GEMINI_WEB_FALLBACK_API_KEY` from the client environment.

The optional Codex profile reads the persistent token from `~/.gemini-web-bridge/config.json` at launch. The authenticated `/v1/diagnostics` endpoint reports pending request counts and the most recent in-memory issue. The authenticated `/v1/metrics` endpoint includes recent model labels, usage and timing. Gateway stderr logs timestamps, model IDs, error categories, and retry times. Keep logs private.
