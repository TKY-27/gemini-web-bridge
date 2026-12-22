# Contributing

## Prerequisites

On macOS or Linux, install Node.js 24+ with npm, Git, `make`, and a POSIX shell. The installer test suite also uses `script` to test interactive PTY prompts; macOS includes `script` by default, and Linux provides it in `util-linux`.

All offline unit and smoke tests bind to `127.0.0.1` on ephemeral ports and use scripted model responses. No Google account or running Gemini backend is required.

## Local checks

| Command | What it verifies |
| --- | --- |
| `make check` | Interactive and non-interactive installation, catalog discovery, gateway stream validation, DSH and Hermes config merging, and lab grading isolation |
| `make smoke` | `make check` plus scripted SSE sessions in installed `pi` and `dsh` CLIs |
| `RUN_CODING_CLIS=1 make check` | Adds temporary-provider SSE runs with Codex CLI and OpenCode 2.x |
| `make smoke-hermes` | Launcher tests plus a scripted SSE session in an installed `hermes` CLI |
| `make smoke-long` | `pi`, `dsh`, and `hermes` reading 48 extra files, recovering from HTTP and mid-stream SSE context overflows, and finishing the graded fix |
| `make smoke-installed` | The same long-session test using persistent client settings and `serve.mjs` in temporary home directories |
| `shellcheck integrations/*.sh integrations/backend/*.sh` | POSIX shell script checks run in CI |
| `actionlint` | GitHub Actions workflow syntax |

- **Without Make**: Run `npm ci --prefix integrations/installer --ignore-scripts` followed by `node --test integrations/*.test.mjs`.
- **Windows**: CI runs `npm ci --prefix integrations/installer --ignore-scripts` and `node --test integrations/windows.test.mjs integrations/provider.test.mjs`.
- **Smoke tests**: Require the corresponding `pi`, `dsh`, or `hermes` CLIs to be installed. Each test isolates configuration in a temporary home directory; for Hermes, `harness.test.mjs` reuses `~/.hermes/hermes-agent/venv/bin/hermes` when present. Client CLIs can still contact external endpoints on startup even though model completions are mocked locally.
- **Optional backend build**: CI also runs `make backend && ./bin/gemini-web2api version`, which requires network access, Git, Go 1.27+, Node.js 24+, and pnpm.

### Optional live test

With a running backend, `node integrations/gemini-web.mjs exec --model gemini-auto -- node integrations/live.mjs 12` makes 24 real inference requests. Each round requests a tool call and checks the streamed answer against the first and current synthetic tool results. Select 2–40 rounds. This consumes model quota and sends synthetic data to the provider. It never runs as part of CI or `make check`.

## Pull requests and bug reports

- **Bug reports**: Include expected and actual behavior, OS, Node.js and client versions, and a minimal reproduction with synthetic data. Report security vulnerabilities privately according to [SECURITY.md](SECURITY.md).
- **Focused changes**: Keep pull requests scoped to a single concern, include a regression test for bug fixes, and list the checks you ran.
- **README synchronization**: Update [`README.md`](README.md), [`README.ja.md`](README.ja.md), and [`README.zh-CN.md`](README.zh-CN.md) together whenever commands, flags, defaults, or authentication steps change.
- **Lab fixture invariant**: [`lab/fixture`](lab/fixture/TASK.md) contains an intentional schedule-merge bug checked by `harness.test.mjs`. Preserve its baseline failure when modifying [`lab/lab.mjs`](lab/lab.mjs) or [`lab/grade.mjs`](lab/grade.mjs).
- **Repository hygiene and license**: Never commit credentials, session cookies, local state, raw logs, or build outputs. Sanitize any benchmark artifacts added under `docs/`. Contributions are licensed under the [MIT License](LICENSE).
