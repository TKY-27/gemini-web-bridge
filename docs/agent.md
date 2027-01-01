# Local Agent & Tool Platform

Gemini Web Bridge includes a zero-dependency local Agent runtime and MCP server that allow Gemini Web models (and external MCP-capable clients) to use local tools, inspect multimodal images and files returned by those tools, and execute iterative multi-tool workflows.

## Architecture and operating modes

The platform preserves full backward compatibility with the loopback inference gateway while separating inference credentials from local tool execution:

1. **Built-in Agent CLI (`node integrations/gemini-web.mjs agent` / `make agent`)** — Runs an iterative multi-turn Agent loop against Gemini Web models through an ephemeral loopback gateway. Supports interactive REPL sessions and single-shot headless runs (`-p` / `--prompt` / `--json`).
2. **Bridge as an MCP Server (`node integrations/gemini-web.mjs mcp-serve`)** — Exposes Bridge's local tool suites (Workspace & CLI, Custom Tool Manifests, Blender Headless, Browser Use, Computer Use) over standard `stdio` MCP (`2025-11-25`) so **Gemini Desktop, Pi, Claude, Codex CLI, OpenCode, DSH, and Hermes** can mount them directly.
3. **Existing OpenAI-compatible Clients (`/v1/chat/completions` & `/v1/responses`)** — Normal gateway routes remain pure pass-through proxies and never execute local tools on the server. `/v1/responses` additionally validates native client tool calls (`local_shell_call`, `shell_call`, `apply_patch_call`, `computer_call`, and upstream `mcp_call`).
4. **Dedicated Programmatic Agent Endpoint (`POST /v1/agent/completions`)** — Opt-in programmatic endpoint in `openProvider(..., { agent })` protected by a separate `agent.token` (distinct from the inference bearer token), with automatic fallback and recording disabled by default.

## Quick start

Inspect detected local capabilities (Blender, Chrome/Chromium, Computer Use permissions, custom manifests, and configured MCP servers):

```sh
node integrations/gemini-web.mjs tools check
node integrations/gemini-web.mjs tools list
```

Start an interactive Agent session:

```sh
node integrations/gemini-web.mjs agent --model gemini-auto
```

Run a single multi-tool task non-interactively:

```sh
node integrations/gemini-web.mjs agent \
  --model gemini-auto \
  --policy workspace-write \
  -p "Create a 3D metallic torus in scene.blend, render a multi-angle preview, visually verify it, and export scene.glb"
```

## Tool suites

Select active suites with `--tools` (`default`, `all`, `none`, or a comma-separated list). `default` enables `workspace,plugins,blender,mcp,browser`; `all` adds `computer`.

| Suite | Tools | Capabilities |
| --- | --- | --- |
| `workspace` | `fs_list_dir`, `fs_read_file`, `fs_write_file`, `fs_edit_file`, `fs_search`, `cli_exec`, `cli_status`, `cli_input`, `python_exec`, `app_launch` | Confined workspace file operations (including multimodal image and document readback), foreground and background CLI processes without shell injection, Python 3 execution with `return_files` attachment, and cross-platform app launching. |
| `plugins` | User & workspace JSON manifests | Declarative CLI tool extension without writing adapter code (`~/.gemini-web-bridge/tools/*.json` and hash-trusted `<workspace>/.gwb/tools/*.json`). |
| `blender` | `blender_inspect`, `blender_edit_scene`, `blender_execute_python`, `blender_render`, `blender_export` | Headless Blender 3.6 / 4.x / 5.x scene inspection, declarative 3D primitive/material/modifier/camera/lighting authoring, gated `bpy` procedural scripting, single-view and 2×2 multi-angle contact-sheet rendering (returned directly as an image to the model), and `.glb`/`.gltf`/`.obj`/`.fbx`/`.stl`/`.ply`/`.usd` export. |
| `mcp` | `mcp__<server>__<tool>`, `mcp_list_resources`, `mcp_read_resource`, optional `mcp_connect` | Connects to local `stdio` MCP servers and remote `Streamable HTTP` / legacy `HTTP+SSE` MCP servers, forwarding text, structured JSON, images, audio, and binary resources back to the model. |
| `browser` | `browser_list_pages`, `browser_new_page`, `browser_select_page`, `browser_close_page`, `browser_navigate`, `browser_snapshot`, `browser_find`, `browser_click`, `browser_fill`, `browser_fill_form`, `browser_scroll`, `browser_wait_for`, `browser_handle_dialog`, `browser_screenshot`, `browser_evaluate_script` | Zero-dependency Chrome DevTools Protocol (CDP) automation using generation-tagged accessibility `uid` snapshots, ReDoS-safe pattern search, non-blocking JS dialog handling, PNG screenshot feedback, and gated script evaluation. |
| `computer` | `computer_take_screenshot`, `computer_read_screen`, `computer_open_app`, `computer_click`, `computer_move`, `computer_drag`, `computer_scroll`, `computer_type`, `computer_press_key`, `computer_hotkey`, `computer_wait`, `computer_clipboard`, `computer_applescript`, `computer_request_user` | Cross-platform desktop automation (macOS CoreGraphics/Accessibility, Windows DPI-aware PowerShell/UIAutomation, Linux Wayland/X11) using normalized `0..999` screen coordinates, non-intrusive macOS TCC preflight checks, and human takeover handoff for logins/2FA/CAPTCHAs. |

## Adding custom CLI tools (declarative manifests)

Any external CLI or local application (such as `ffmpeg`, `magick`, `graphviz`, `openscad`, `sqlite3`, or `pandoc`) can be exposed as a typed tool by placing a JSON manifest in `~/.gemini-web-bridge/tools/<name>.json` (or scaffolding one with `tools add`):

```sh
node integrations/gemini-web.mjs tools add \
  --name svg_to_png \
  --command sips \
  --description "Convert an SVG or image file to PNG inside the workspace" \
  --arg "-s" --arg "format" --arg "png" --arg "{{input}}" --arg "--out" --arg "{{output}}"
```

Full manifest example with path confinement and automatic multimodal image return:

```json
{
  "name": "ffmpeg_frame",
  "description": "Extract a single video frame as a PNG image and return it for visual inspection.",
  "command": "ffmpeg",
  "args": [
    "-y",
    "-ss", "{{timestamp}}",
    "-i", "{{input}}",
    "-frames:v", "1",
    { "if": "width", "args": ["-vf", "scale={{width}}:-1"] },
    "{{output}}"
  ],
  "parameters": {
    "type": "object",
    "required": ["timestamp", "input", "output"],
    "additionalProperties": false,
    "properties": {
      "timestamp": { "type": "string", "description": "Timestamp such as 00:00:02.500" },
      "input": { "type": "string" },
      "output": { "type": "string" },
      "width": { "type": "integer", "minimum": 64, "maximum": 3840 }
    }
  },
  "paths": {
    "input": "read",
    "output": "write"
  },
  "returns": {
    "files": ["{{output}}"],
    "image": true
  },
  "readOnly": false,
  "timeoutMs": 60000
}
```

### Manifest security rules

- Commands execute directly via `execFile` without a shell.
- Values substituted into whole-argument placeholders cannot begin with `-` unless the parameter is listed in `allowLeadingDash`, blocking option injection.
- Parameters declared in `paths` are resolved with `realpathSync` and confined to the authorized workspace roots.
- Project-local manifests under `<workspace>/.gwb/tools/*.json` are **untrusted by default**. Review them first, then run `node integrations/gemini-web.mjs tools trust` to record their SHA-256 hashes (and the hash of any workspace-local executable) in `~/.gemini-web-bridge/trust.json`. Any modification invalidates trust until re-approved.

## Connecting MCP servers and exposing Bridge via MCP

### Consuming local and remote MCP servers

Pass `--mcp` one or more times to `agent`, or list persistent servers in `~/.gemini-web-bridge/agent.json` (mode `0600`):

```sh
# Local stdio MCP server
node integrations/gemini-web.mjs agent \
  --mcp 'git=npx -y @modelcontextprotocol/server-git'

# Remote Streamable HTTP (or HTTP+SSE) MCP server
node integrations/gemini-web.mjs agent \
  --mcp 'docs=https://example.com/mcp'
```

`~/.gemini-web-bridge/agent.json` example:

```json
{
  "blockedHosts": ["internal.corp.example"],
  "mcpServers": [
    {
      "name": "filesystem",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"]
    }
  ]
}
```

### Exposing Bridge tools to Gemini Desktop, Pi, Claude, or Codex CLI

Add `mcp-serve` as a `stdio` MCP server in your client's MCP configuration:

```json
{
  "mcpServers": {
    "gemini-web-bridge": {
      "command": "node",
      "args": [
        "/absolute/path/to/gemini-web-bridge/integrations/gemini-web.mjs",
        "mcp-serve",
        "--tools",
        "workspace,plugins,blender,browser",
        "--policy",
        "full-auto"
      ]
    }
  }
}
```

## Multimodal tool results and iterative compaction

- **Images and files**: Rendered Blender frames, browser screenshots, desktop screenshots, `fs_read_file` images/documents, `python_exec` `return_files`, custom plugin outputs, and MCP `image`/`audio`/`resource` blocks are encoded directly into multimodal tool messages (`image_url` / `file` on Chat Completions; `input_image` / `input_file` on Responses) when the selected model advertises `image` input. If the active Gemini Web session is a signed-out guest account (which rejects binary attachment uploads), the Agent loop automatically downgrades inline media to descriptive text metadata and saved file paths so the workflow completes uninterrupted.
- **Size and capability guards**: Individual images default to a 4 MiB cap, files to 8 MiB (for Gemini-supported document/media MIME types), and text outputs to 256 KiB. Oversized payloads or non-vision models fall back cleanly to structured metadata and saved file paths without truncating binary data mid-stream.
- **History preservation & compaction**: The Agent loop keeps conversation history append-only so `Gemini-Web2API` can resume upstream sessions without re-uploading earlier attachments. Whenever inline media exceeds `maxImagesInHistory` (default 6), serialized history approaches the byte budget, or the model reports `context_length_exceeded`, older inline attachments and verbose tool logs are compacted while keeping system instructions, the initial task, and recent turns within the gateway's frame limit.

## Permission policies (`--policy`) and OS kernel sandboxing (`--sandbox`)

| Policy | Auto-allowed | Requires interactive approval (or explicit gate allowlist) |
| --- | --- | --- |
| `read-only` | Read-only tools within authorized workspace roots | None — all mutating, process, and GUI actions are denied |
| `interactive` *(default in TTY)* | Read-only tools | File writes, CLI/Python execution, Blender edits/scripts/renders, MCP calls, Browser actions, Computer Use |
| `workspace-write` | Read-only tools, workspace file writes, declarative Blender scene edits and renders | Arbitrary CLI/Python execution, `blender_execute_python`, MCP calls, Browser actions, Computer Use |
| `full-auto` (`--yes`) | Standard enabled tool suites within workspace and URL rules | High-risk script gates (`browser_evaluate_script` requires `--allow-script`; `computer_applescript` requires `--allow-applescript`) |

### OS-level kernel sandboxing (`--sandbox` & `--sandbox-network`)

For defense in depth when running `cli_exec`, `python_exec`, or custom CLI plugins (especially under `--policy full-auto` or `mcp-serve`), pass `--sandbox auto` or `--sandbox strict`:

- **macOS (`seatbelt`)**: Wraps child processes in `/usr/bin/sandbox-exec` with a dynamically generated Seatbelt profile that denies `file-write*` outside the canonical workspace roots (`--workspace` and `--extra-root`) plus an isolated per-session `TMPDIR`, and blocks `file-read*` on sensitive host credential directories (`~/.gemini-web2api`, `~/.gemini-web-bridge`, `~/.ssh`, `~/.aws`, `~/.gnupg`).
- **Linux (`bubblewrap`)**: Wraps child processes in `bwrap --ro-bind / /` with an ephemeral `--tmpfs /tmp`, `--tmpfs` masks over host credential directories, and read-write `--bind` mounts restricted strictly to the authorized workspace roots.
- **Network isolation (`--sandbox-network`)**: Supports `allow` (default), `loopback` (blocks external internet while permitting `localhost`), and `deny` (blocks outbound IP sockets / `--unshare-net`).
- **`auto` vs `strict`**: `auto` enables kernel sandboxing whenever Seatbelt or Bubblewrap is detected; `strict` fails closed (`SANDBOX_UNAVAILABLE`) if no kernel sandbox backend is available on the host.

### Account session & Vision upload diagnostics (`gemini-web.mjs auth`)

When `auth status --json` reports `sessionMode: "unknown"`, the bridge could not determine account availability. Check `online` and `adminLocked` before trying to sign in again. An empty model list alone does not imply an offline backend.

Signed-out guest sessions on `Gemini-Web2API` support tool calling and text workflows (with automatic media-to-metadata fallback), while signed-in Google sessions unlock plan models and native inline Base64 image/PDF inspection:

```bash
# Check backend session state, active models, and multimodal Vision upload readiness
node integrations/gemini-web.mjs auth status

# Open the local backend sign-in console and auto-refresh Bridge models once signed in
node integrations/gemini-web.mjs auth login

# Refresh or import cookies safely from a 0600 file or stdin (never pass cookies on argv)
node integrations/gemini-web.mjs auth cookie --file /path/to/cookies.txt

# Re-import configured accounts from a signed-in Chrome CDP session when none are available
node integrations/gemini-web.mjs auth keepalive --cdp 127.0.0.1:9222
```

`auth keepalive` prints nothing when an account is already available; otherwise it imports the configured accounts found in the browser through the running backend and hot-refreshes the installed Bridge gateway.

Child processes always receive an allowlisted environment stripped of `GEMINI_WEB_*`, `GWB_*`, `OPENAI_API_KEY`, `DYLD_*`, `LD_*`, `NODE_OPTIONS`, and `PYTHONPATH`. Never bypass authentication, 2FA, CAPTCHAs, or payment confirmations; `computer_request_user` and browser consent rules pause automation so the user stays in control.
