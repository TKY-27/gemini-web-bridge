# Install, update and remove the gateway

Use the checkout as the same macOS or Linux user who runs the gateway. Keep the checkout if Pi loads its extension from there. See [Windows setup](../integrations/README.md#windows) for foreground mode and Task Scheduler.

## First install

Run `make install` to provision the local backend if needed and connect supported clients. With a running loopback backend, use `make connect` to skip backend provisioning. Both commands preserve the saved gateway token and refresh client registrations. On macOS and Linux, `make install` also installs the dedicated Chrome and keepalive session services when a Chrome-family browser is available; set `GEMINI_WEB_NO_SESSION=1` to skip them. Check [persistent setup](../integrations/README.md#persistent-install) and [browser session services](../integrations/README.md#browser-session-services) for model selection, context limits, sign-in and backups.

## Upgrade from the three-file gateway

If `~/.gemini-web-bridge/` has `serve.mjs`, `catalog.mjs` and `provider.mjs` but no `gateway-files.json`, **upgrade the checkout first**. The old updater copies only those three files. A newer gateway needs additional modules and can fail to start if the old updater installs it.

1. Finish client tasks and check `git status --short`. Save any local changes, including edits to the three installed modules. Stop any manually started gateway first. Leave a managed service running so its activity can be checked.
2. On a clean `main`, run `git pull --ff-only origin main`. For a detached release, fetch the desired new release tag and switch to it with `git switch --detach <tag>`.
3. From the new checkout, run `make update`. This installs the complete runtime without reconfiguring clients. If you use a prebuilt backend, use `make update PREBUILT=1`.
4. Run `node integrations/serve.mjs --doctor`. If you also want to refresh saved model lists, run `make connect` and restart your clients.

On Linux without a user service, an existing three-file installation can also use `make update` once the foreground process is stopped. Start it again with `node ~/.gemini-web-bridge/serve.mjs`. A checkout-only setup continues to run from `node integrations/serve.mjs`.

The migration backs up differing legacy modules under `~/.gemini-web-bridge/previous-runtime-*` before replacing them. Reconnecting after removal also saves unverified runtime files it needs to replace. The command prints the private directory so you can recover local edits.

If the old updater already failed, check that the previous gateway is running again before retrying from the new checkout. For a stopped or customized service, inspect the service definition and logs first. Keep the saved config and backend in place.

If service activation fails, the installer attempts to restore the previous gateway and client settings. It removes settings files created by that attempt and leaves later edits in place. Check the reported backup directory if a file could not be restored.

## Later updates

Run `make check-update` to compare the checkout with its remote and installed services with the current checkout. Run `make update` to update the checkout, the managed gateway, the browser session services on macOS and Linux, and, when needed, its managed local backend. The updater reads the module list from the target commit. After the first migration it checks installed file hashes and stops on local edits. Move those edits aside before retrying.

Installation, update and removal share a lock under `~/.gemini-web-bridge/.update`. During a service switch, the gateway rejects new completions and the command checks for active or waiting requests. Finish work between requests and direct backend calls yourself. Use `ASSUME_IDLE=1` only after checking that a legacy gateway without activity counts is idle. This flag cannot override reported work or a failed connection.

A managed backend update replaces the executable and keeps `~/.gemini-web2api/auth` in place. When `/readyz` reports account counts before the update, the updater checks both registered and available accounts after restart. If either count stays below its previous value, the updater restores the previous executable. Counts cannot verify individual sessions. Expired or revoked sessions may still require sign-in.

If an update fails, the updater attempts to restore replaced files, remove newly added modules and restart the previous gateway. A managed backend update has its own [binary rollback](../integrations/README.md#updating-the-service). Forced termination and database changes are outside this recovery. After an interruption, check for another running installer or updater and inspect any remaining lock before manual recovery.

## Remove the user service

With the gateway still running and idle, run `make uninstall`. It verifies the generated user service and its loaded path before stopping it. It also stops and removes the dedicated Chrome and keepalive services when their files match the recorded session receipt. It removes the gateway service definition and unchanged runtime files. Modified modules and customized session units are kept and reported. For legacy installations without hashes, only copies matching the checkout can be removed automatically.

The command keeps the backend running and preserves accounts, gateway configuration, client settings, recordings, logs and backups. To reconnect, run `make connect`. For manual client cleanup or an unmanaged service, see [removal](../integrations/README.md#removal).
