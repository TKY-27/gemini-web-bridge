# Client comparison lab

[![GitHub release](https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases)](https://github.com/TKY-27/gemini-web-bridge/releases)

Use Node.js 24+ and run the commands from the repository root. The gateway benchmark is offline. The coding task requires Git, installed clients and a running [local backend](../integrations/README.md). Each live run sends the task to the selected model and can consume quota.

## Measure the gateway offline

See the [seven-run comparison with 46b0843](../docs/gateway-benchmark.md) for measurements and run-to-run variation.

```sh
make bench
node lab/gateway.mjs /path/to/another/checkout/integrations/provider.mjs
```

The optional path loads executable code. Use a trusted checkout with its sibling modules. Run each version in a fresh process on the same idle machine with the same Node version. Repeat several times and keep the individual results.

[The benchmark](gateway.mjs) starts an authenticated gateway and a scripted Chat Completions server on ephemeral loopback ports. Recording and fallback are disabled. Each response contains an empty assistant role, 200 numbered content deltas, a stop event and `[DONE]`. The first write includes the role and first content delta. The remainder follows on the next event-loop turn. Every response must match the entire fixture byte for byte.

After 20 sequential warmups, the benchmark measures 100 sequential requests, then four waves of 32 concurrent requests. Each wave finishes before the next begins. JSON results include the following measurements for each phase.

| Field | Meaning |
| --- | --- |
| `ttftMs` | From immediately before fetch until the client receives the complete first nonempty content event. Headers or the empty role alone do not qualify. |
| `durationMs` | From the same start through end of the response body. Both latency fields report nearest-rank p50 and p95 across individual requests. |
| `elapsedMs`, `requestsPerSecond` | Wall time for the phase including output checks, and completed requests divided by elapsed seconds. |
| `cpuMs` | User plus system CPU time during the phase. |
| `rssBytes`, `peakRssKiB` | Resident memory at phase end in bytes, and the process lifetime high-water mark in KiB through that point. |

CPU and memory cover the client, gateway and fixture together in one Node process. The benchmark excludes model inference and internet latency.

## Compare clients and models

Run `make setup` to check model IDs and supported thinking levels. Choose a level shared by all selected models or omit `--thinking`. This example launches four live tasks in sequence.

```sh
mkdir -p lab/runs
node lab/lab.mjs compare lab/runs/round-1 \
  --clients pi,codex --models gemini-helium-task,gemini-neon-task --thinking high
```

The [runner](lab.mjs) creates a fresh Git repository per client and model using the same [schedule-merge task](fixture/TASK.md). One of the two baseline tests fails before edits. Numbered directories follow the order of `--models`. For example, `round-1/2/pi` contains Pi's work on the second model and `round-1/2/pi.json` contains its result. Existing rounds are never overwritten. A failed grade allows the comparison to continue. A failed launch or nonzero client exit stops it. Either outcome gives the comparison a nonzero exit status.

| Client | Non-interactive invocation |
| --- | --- |
| `pi` | `--no-session --print` |
| `dsh` | Headless profile |
| `hermes` | `chat --cli -Q -q` |
| `codex` | `exec --ephemeral` |
| `opencode` | `--standalone run --title "Schedule merge"` |
| `vibe` | `-p` |
| `aider` | `--no-auto-commits windows.mjs windows.test.mjs --message` |

The bridge supplies the local provider for each invocation. Vibe uses process-local provider and model settings. Vibe 3.2.2 requires the backend to return token usage when it requests `stream_options.include_usage`. Aider uses the same OpenAI-compatible model for primary, weak and editor requests. The lab adds no approval overrides. Clients run under their own permissions and may stop for approval or contact services at startup.

### Run one task

```sh
node lab/lab.mjs prepare lab/runs/round-2
node lab/lab.mjs run lab/runs/round-2/vibe --model gemini-helium-task --thinking high
```

For a first run with no existing `lab/runs`, `make lab` prepares all seven clients there. Then `node lab/lab.mjs run pi` uses `lab/runs/pi` with the launcher's default model. Prepare a fresh directory for each repeat.

### Interpret the results

Each run prints a final JSON line. The comparison also saves it beside the workspace. Record the CLI versions, relevant settings and repeated attempts with your results.

- `client`, `model` and `thinking` describe the requested configuration. A null thinking level leaves selection to the client. Both `run` and `compare` restrict the temporary gateway to the selected model and disable bridge fallback for that invocation.
- `elapsedMs` measures wall time from launcher startup through exit, including catalog discovery, client startup, requests, tools, retries and metrics collection. It excludes repository setup and grading.
- `success`, `errors`, `cancelled` and `active` count gateway requests by status at client exit. These can include helper calls. Internal upstream retries share the same client request.
- `inputTokens` and `outputTokens` sum reported usage. `estimatedInput` and `estimatedOutput` separately sum estimates where usage is missing. Zero reported tokens can mean no usage was supplied. Metrics may be absent if launch fails.
- `exitCode` and `signal` describe the launcher. `grade` is `passed`, `failed` or `skipped`. Grading requires a clean exit and at least one successful request through the gateway for the selected model. Otherwise the lab records `skipped`, exits with an error and stops the comparison, even if the edited files would pass a standalone `check`.

```sh
node lab/lab.mjs check lab/runs/round-2/vibe
git -C lab/runs/round-2/vibe status --short
git -C lab/runs/round-2/vibe diff
```

The runner copies only the candidate's `windows.mjs` and the independent [grader](grade.mjs) to a temporary directory. It checks empty, single, nested, overlapping and touching intervals, input immutability and absence of shared window references. Grade only trusted code. Node's permission model is not an OS sandbox. Inspect the diff and untracked files separately for regression tests and unrelated edits.

For scripted CLI checks with a local fixture, see [Contributing](../CONTRIBUTING.md#local-checks). Set `RUN_VIBE=1` or `RUN_AIDER=1` when running `node --test integrations/harness.test.mjs` to test the corresponding installed CLI.
