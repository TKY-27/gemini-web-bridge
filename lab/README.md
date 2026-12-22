# Client comparison lab

[![GitHub release](https://img.shields.io/github/v/release/TKY-27/gemini-web-bridge?include_prereleases)](https://github.com/TKY-27/gemini-web-bridge/releases)

Compare Pi, DeepSeek Harness, and Hermes on the same [schedule-merge bug fix](fixture/TASK.md) with a live model. Each client runs in an isolated Git repository initialized from `lab/fixture`, where one of the two baseline tests fails before edits.

The lab runs these three clients only. For Codex CLI, OpenCode 2.x, and other OpenAI-compatible CLIs, see [Run once](../integrations/README.md#run-once).

## 1. Prepare workspaces

Requires Git and Node.js 24+. From the repository root:

```sh
make lab
```

This creates `lab/runs/pi`, `lab/runs/dsh`, and `lab/runs/hermes`. `prepare` refuses to overwrite existing directories so previous runs stay intact. To prepare another round in a new directory:

```sh
node lab/lab.mjs prepare lab/runs/round-2
```

## 2. Run each client

List available models from your [local backend](../integrations/README.md) with `make setup`, then run each client one at a time with the same model and thinking level:

```sh
MODEL=gemini-helium-task
node lab/lab.mjs run pi --model "$MODEL" --thinking high
node lab/lab.mjs run dsh --model "$MODEL" --thinking high
node lab/lab.mjs run hermes --model "$MODEL" --thinking high
```

For a custom round directory, pass the client workspace path directly:

```sh
node lab/lab.mjs run lab/runs/round-2/pi --model "$MODEL" --thinking high
```

`lab.mjs run` invokes each client non-interactively using `pi --no-session --print`, `dsh` headless, and `hermes -Q -q` under your normal client permissions. An interactive approval prompt can stop a run. After a clean exit, `lab.mjs` runs the independent grader automatically. To test interactive mode instead, launch the client inside its prepared workspace and pass the exact text of `TASK.md`.

## 3. Grade and inspect results

Re-run the grader or inspect edits in any workspace:

```sh
node lab/lab.mjs check lab/runs/hermes
git -C lab/runs/hermes status --short
git -C lab/runs/hermes diff
```

[`lab/lab.mjs`](lab.mjs) copies the candidate's `windows.mjs` and the independent grader into a temporary directory. [`lab/grade.mjs`](grade.mjs) checks empty, single, nested, overlapping, and touching intervals, input array immutability, and absence of shared window references between input and output. Grade only trusted code; Node.js `--permission` is not an OS sandbox.

Inspect `git status` and `git diff` for regression tests, untracked files, and unrelated edits, and record the model, thinking level, elapsed time, and retries. Unlike `lab`, the `make smoke*` targets in [`CONTRIBUTING.md`](../CONTRIBUTING.md#local-checks) replay scripted edits to test bridge plumbing and do not measure model capability.
