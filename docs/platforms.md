# Optional desktop tools

## macOS menu bar

Start the gateway with `make install` or `make connect`. From the checkout, build with the Swift 6 compiler from Xcode or Command Line Tools.

```sh
make menubar
open "build/Gemini Web Bridge.app"
```

Click the waveform icon to see active requests, successes and failures. Totals reset when the gateway restarts. Cancellations are counted separately in the gateway and excluded from failures. For session details, run `make dashboard`.

**Quota** is shared by clients using the same Gemini accounts. The gateway does not report a separate allowance for each harness. The menu shows the remaining share of each account’s five-hour and weekly limits, plus the age of the reading. Account numbers follow the backend’s list order. A dash means no reliable value is available. **Exhausted** means the backend reported the entire window used. A failed request or HTTP 429 alone cannot establish that.

Readings become **stale** after 15 minutes or when the corresponding window resets. Check the backend’s **Accounts** page to refresh usage. A missing or invalid window leaves the other window and other accounts visible.

While the menu is open, the monitor reads `~/.gemini-web-bridge/config.json` and polls two local endpoints independently. It waits two seconds after each response. Closing the menu cancels both polls.

- The gateway receives `GET /v1/metrics` on `127.0.0.1` with bearer authentication. If metrics are unavailable, check `node integrations/serve.mjs --doctor` and update the gateway if needed.
- For a loopback backend configured at `/v1`, the monitor reads the [cached account usage](https://github.com/Mag1cFall/Gemini-Web2API/blob/v0.2.4/internal/admin/admin.go#L98-L101) at `GET /api/accounts/usage` without credentials or a forced refresh. If the admin console requires sign-in, the menu shows **access denied**. Backends without this endpoint can still supply request counts.

**Quit Monitor** leaves the gateway running. The build is locally ad hoc signed and has no login item. Quit before rebuilding after an update. To uninstall the monitor, move the app from the checkout’s `build` folder to the Trash.

## Browser session services

On macOS and Linux, managed installations register a dedicated Chrome window (`com.gemini-web.chrome`) and a periodic keepalive job (`com.gemini-web.keepalive`) alongside the gateway when a Chrome-family browser is installed. On Linux the keepalive runs from a user systemd timer. These services keep Gemini signed in through the dedicated profile and require no manual cookie copy after sign-in. See [Browser session services](../integrations/README.md#browser-session-services) for commands, logs and opt-out settings.

Windows setup does not install these services; use the backend console's **Import from Chrome** option described in [Windows](../integrations/README.md#windows).

## Windows background gateway

First complete [Windows setup](../integrations/README.md#windows), confirm the foreground gateway works, then press Ctrl+C. Keep the backend running separately. From the same checkout, in a regular PowerShell window, run the following commands.

```powershell
node integrations/windows.mjs service install
node integrations/windows.mjs service start
node integrations/serve.mjs --doctor
```

`install` registers a Task Scheduler task for your next sign-in. `start` runs it immediately and checks the gateway. You can close the setup terminal. The task uses your interactive account with limited privileges. It stores no password or gateway token. Windows may display a console for the Node process. The task runs only while you are signed in and does not start the backend or run as a system service.

| Command | Effect |
| --- | --- |
| `node integrations/windows.mjs service stop` | Stop the running task, keeping startup at sign-in. |
| `node integrations/windows.mjs service start` | Start it again after a stop or a failure. |
| `node integrations/windows.mjs service remove` | Stop and unregister the task. Keep client settings, backups and gateway configuration. |

Finish active requests before stopping or removing the task. To update, stop it, run `node integrations/update.mjs`, then start it. Remove it before moving the checkout or changing the Node installation and reinstall it afterward. Use a trusted checkout only you can modify.

If Windows policy blocks scripts or task registration, keep using the foreground gateway. In **Task Scheduler → Task Scheduler Library**, look for **Gemini Web Bridge** followed by your account SID to check the last run result. If the checkout has moved, verify the task’s action and working directory before removing it manually.
