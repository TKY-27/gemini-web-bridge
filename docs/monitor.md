# Gateway monitor and offline replay

## Watch the installed gateway

Run `make dashboard` or `node integrations/dashboard.mjs` from the checkout. Press **p** to freeze or resume the display, **e** to toggle recent errors and **q** to quit. Use `node integrations/dashboard.mjs --once` for a snapshot of all available rows. Piping output also selects snapshot mode.

The terminal reads the port and token from `~/.gemini-web-bridge/config.json` and connects directly to the loopback gateway. No browser, additional listener or token on the command line is required. Restart the dashboard after restarting the gateway. A temporary gateway launched by a client has its own counters and credentials.

### Reading a request

- **Requested** shows the model ID and thinking level after gateway overrides. **Reported** shows the model and effort returned by the API. Chat prefers `reasoning_effort` and Responses prefers `reasoning.effort`. Each also accepts the other field and then `thinking_level`. Some backends echo these values. **Provider** shows a separate upstream label from `provider_model` or `X-Provider-Model`. A label can differ from the public ID. None of these fields measures reasoning compute. A dash means unavailable.
- **TTFT** starts when the gateway accepts a parsed request. It includes retries and waiting for the first output. For a non-streaming response this is the wait for the complete reply. **tok/s** measures streaming output after the first token, excluding TTFT. It requires at least two tokens and a millisecond of observation. A burst of buffered output can appear much faster than generation.
- **Context** compares input tokens with the catalog window, when known. Fallback requests omit the original model's window. Reported token counts come from upstream usage. A tilde marks a local estimate, using four request bytes or four UTF-16 output code units per token, rounded up. Images, tools, cached history and non-English text can skew estimates substantially. Use reported usage for accounting.
- **Active** counts accepted requests still open, including those waiting for a retry. Each row has a local sequence number. **Success rate** divides successful requests by successes plus errors. Cancellations are counted separately. Totals cover finished requests since this gateway started. Estimates only cover missing usage and are kept separate from reported totals.

### Metrics API

Use the same bearer authorization as for completions on `GET /v1/metrics`. JSON includes `active`, `success`, `errors`, `cancelled`, `inputTokens`, `outputTokens`, `estimatedInput`, `estimatedOutput`, `recording`, up to 64 active `sessions` and the last 32 finished requests in `recent`, newest first. The active count includes requests beyond the display limit. Rows contain timing, token, model and status fields. They exclude messages, tool payloads, conversation IDs, credentials and raw errors.

Send `Accept: text/event-stream` for an initial snapshot followed by updates when data changes. Up to eight readers can subscribe. Updates are grouped over 250 ms and a slow reader can skip intermediate snapshots. The gateway keeps no dashboard polling timer.

## Record a short session

**Recording is off by default.** Files contain the final attempt’s effective request body and parsed upstream replies in plaintext, including prompts, code, tool arguments, model output and any secrets embedded in those bodies. HTTP authentication headers are excluded. Use synthetic inputs where possible. Keep recordings out of repositories, cloud sync and support tickets.

To capture a single client run on macOS or Linux, set the variable on the process that launches its temporary gateway.

```sh
GEMINI_WEB_RECORD=1 node integrations/gemini-web.mjs codex
```

For the installed configuration, stop the existing gateway before running `GEMINI_WEB_RECORD=1 node integrations/serve.mjs` in the foreground. On Windows, set `$env:GEMINI_WEB_RECORD = '1'` in a dedicated PowerShell window before starting the foreground process. Stop it and close that window when done. Setting the variable on the dashboard has no effect.

Files are created exclusively as `~/.gemini-web-bridge/recordings/1.json` through `32.json`. The gateway never overwrites them. Unix directories for recordings require owner-only access and files are created with mode 0600. On Windows keep the user profile private using its filesystem permissions. Capture skips a request if storage is unsafe or full, a record would exceed 1 MiB or 8,192 frames, or eight captures are already in progress. Writes are asynchronous. Check the dashboard's saved and skipped counts before stopping the gateway. Move or delete files yourself when finished. Backend logging has its own retention policy.

## Replay offline

```sh
node integrations/replay.mjs ~/.gemini-web-bridge/recordings/1.json
```

Replay reads a local file and writes the final attempt's upstream JSON or reconstructed SSE to standard output. It makes no network requests and executes no tools. Use trusted files and treat the output as sensitive, unvalidated model data. Replay preserves frame order, without original timing, heartbeats, synthetic header metadata or gateway rewriting. Failed and cancelled requests can have partial or empty output. They exit nonzero and receive no synthetic chat `[DONE]` marker.
