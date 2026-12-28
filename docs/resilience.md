# Recovery and optional fallback

The gateway sends requests to the configured primary by default. If a client disconnects, the gateway cancels the active upstream request or cooldown. Cancellation cannot undo work already performed by a provider.

## Recovery on the primary

- The default idle timeout is ten minutes per attempt. Set `GEMINI_WEB_IDLE_TIMEOUT_MS` to a positive integer up to 2147483647 in the gateway environment. Incoming bytes, including SSE keepalives, refresh the timer. A timeout before headers returns HTTP 504.
- The gateway accepts up to 32 MiB per request and per upstream response. SSE uses single-line JSON events. The gateway waits for a slow client to drain its output buffer and discards unfinished tool calls. A stream interrupted after output can end in an error or a closed connection. The client should inspect any tool results before retrying.
- A streaming Chat client can set `X-GWB-Wait` in seconds, capped at 7200. An explicit rate limit with a known delay inside that budget allows one retry on the primary before output. The gateway sends pings during the wait. Rate limits alone never trigger fallback.
- Three consecutive availability failures for a catalog entry open its circuit for 30 seconds. Connection failures, idle timeouts and transient HTTP 502, 503 and 504 responses count. During that interval the gateway returns 503 with `Retry-After` unless the request qualifies for fallback. Afterward one request probes the primary. A reachable primary closes the circuit, another availability failure starts a new interval, and cancellation frees the probe slot. Other models remain available.
- For Responses, a missing `previous_response_id` reported as HTTP 404 with `not_found` becomes HTTP 400 with code `previous_response_not_found`. Resend the full history without the stale ID. The gateway cannot reconstruct lost messages.

## Task reasoning limits

For tool-enabled Task requests, `thinking_runaway` returns HTTP 502 before headers or a Chat error frame or Responses `response.failed` event after streaming begins. It includes `retryable`, `thoughtSteps`, `thoughtChars` and `elapsedMs`. The bridge cancels the upstream attempt without replay or fallback. An earlier tool call may already have changed files. Inspect results and compact the conversation before retrying.

Set these environment variables on the gateway before startup. Values must be integers from 0 to 2147483647. Zero disables that individual limit.

| Variable | Default | Measures |
| --- | ---: | --- |
| `GEMINI_WEB_TASK_MAX_THOUGHT_STEPS` | 22 | Nonblank lines across reasoning deltas |
| `GEMINI_WEB_TASK_MAX_THOUGHT_CHARS` | 2400 | Visible reasoning characters |
| `GEMINI_WEB_TASK_MAX_THOUGHT_MS` | 0 | Time from attempt start, enforced once streaming reasoning appears |

These are heuristics for [long Task sessions](../integrations/README.md#task-safeguards). The separate `unverified_delivery` check uses client tool results to verify recognized file creation claims.

## Long edits and updates

When Pi supplies its `edit` schema, the adapter accepts a single replacement, a JSON-encoded edits array or separate `oldText` and `newText` arguments. Literal line breaks and tabs in JSON strings are escaped before validation. Incomplete edits still fail. Check the file before retrying a failed turn.

The bundled backend reports `active_requests` at `/readyz`. Managed backend updates and rollbacks stop before replacing a busy backend. Older backends may omit this field. Finish active work before updating, especially when upgrading from an earlier release.

## Thinking settings

Chat accepts `reasoning_effort`, `reasoning.effort`, a string `reasoning`, or `extra_body.google.thinking_config.thinking_level`. Responses accepts `reasoning.effort` or a string `reasoning`. When only `reasoning_effort` supplies the Responses level, the gateway also sets `reasoning.effort` for Web2API. The last nonempty `configuration_update.reasoning.effort` in Responses input counts too.

A session pin replaces the client's ordinary protocol default. Alternate and nested settings must agree with the effective level. Conflicts and levels outside the model catalog return HTTP 400 before forwarding. A Chat `thinking_budget` in the Google configuration cannot accompany an explicit or pinned level, including when the budget is zero. A budget alone passes through with no requested thinking level in metrics. The gateway never converts a token count into a level.

## Authorize a second destination

**Enabling fallback allows another service to receive the full request**, including prompts, code, images, history and tool results. A local endpoint can forward data elsewhere. Both providers may charge for a request if the primary processed it before timing out. Check retention policies, pricing and model compatibility first.

Set these variables on the gateway process before startup. Restart that process after changing them. Client request headers cannot enable fallback or select the destination.

| Variable | Meaning |
| --- | --- |
| `GEMINI_WEB_FALLBACK` | Only the exact value `1` enables fallback. Unset it to disable. |
| `GEMINI_WEB_FALLBACK_BASE_URL` | OpenAI-compatible base URL including the API prefix. HTTP is allowed only on loopback. No URL credentials, query, fragment or redirects. |
| `GEMINI_WEB_FALLBACK_MODEL` | Exact model ID at the second endpoint. Use a pinned ID when a service reports a versioned name. |
| `GEMINI_WEB_FALLBACK_API_KEY` | Dedicated bearer key, required for any non-loopback HTTPS endpoint. Omit for a keyless local service. Never reuse the primary key or gateway token. |

For example, to use an already running loopback model with the one-shot launcher, replace `local-model` with its actual ID.

```sh
GEMINI_WEB_FALLBACK=1 \
GEMINI_WEB_FALLBACK_BASE_URL=http://127.0.0.1:11434/v1 \
GEMINI_WEB_FALLBACK_MODEL=local-model \
node integrations/gemini-web.mjs pi --model gemini-auto
```

For an official API such as `https://api.openai.com/v1`, set the exact destination model and supply its dedicated key through your environment or secret manager. Keep secrets out of shell history, command arguments and project files.

The gateway makes at most one fallback attempt. It can switch on connection failure, timeout before upstream headers, transient HTTP 502/503/504, or an open circuit. Receiving a successful upstream response header or sending downstream headers rules out switching, even if only part of a frame arrived. The gateway also excludes stateful continuations, stored requests, Responses item references, hosted tools, authentication errors, request and context errors, invalid completions, metadata mismatches and schema failures.

The second endpoint must support the same path (`/chat/completions` or `/responses`), tools, input types and thinking settings. Only the request model changes. The gateway checks reported model and effort against the active attempt and preserves returned metadata. The dashboard distinguishes requested, reported and provider model names. Missing metadata stays unverified. A matching label cannot prove which model ran or how much reasoning it performed.
