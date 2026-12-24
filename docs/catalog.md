# Refresh the model catalog

After importing an account, open `/model` in Pi or retry your selected Gemini model. To check the live list manually, run `make refresh` or `node integrations/serve.mjs --refresh`. The command prints the IDs now available on the running gateway. It uses the saved loopback port and token to call `POST /v1/models/refresh`. An older gateway that returns HTTP 404 needs an update first.

## When the catalog changes

The gateway starts from the saved list. Its first authenticated model listing or completion triggers discovery. Routine background checks are spaced at least 60 seconds apart. An idle gateway does no polling.

- `GET /v1/models` waits for any pending discovery. Completions can proceed using the current list while discovery runs. When a Gemini ID or thinking level is missing, the gateway first checks the backend again. It validates the same request before sending any completion.
- Manual refresh, Pi discovery (`Cache-Control: no-cache`) and the visible [setup page](http://127.0.0.1:18008/) bypass the 60-second interval. The page checks every five seconds while visible. Concurrent requests share one backend lookup.
- A successful lookup replaces the whole list, including changed thinking levels and token limits. Removed IDs disappear. A failed request, malformed response, duplicate ID or empty selection leaves the previous list available. Manual refresh reports failure in these cases.

Refresh changes only the running gateway. Restarting it loads the saved list again. Run `node integrations/serve.mjs --doctor` to compare the live, saved and backend lists without changing them. A difference can remain after a successful refresh.

## Saved client settings

Pi checks the live catalog on startup and when you open the model picker. If the gateway does not respond within two seconds, Pi uses the last known list or the saved catalog. DSH and Hermes can have saved model lists. To update these registrations, run `make connect` on macOS or Linux, or rerun the [Windows installer](../integrations/README.md) on Windows, then restart your client. A pinned profile keeps its selected ID.

The gateway applies the saved `GEMINI_WEB_CONTEXT_LIMIT` to every lookup. A cap lowers a larger window or supplies a missing one. It leaves smaller windows and explicit output budgets alone. Models with no input space remaining under a lowered cap are skipped.

`make install`, `make connect` and the Windows installer retain the previous cap when the variable is unset. Set it to a positive token count during installation to change it. On macOS and Linux, running `integrations/install.sh --clients` with the variable unset clears the saved cap. Run `make connect` afterward to reload the gateway settings.

## How chat models are selected

The persistent gateway requires a Gemini ID, text input and an available account when the backend reports an account count. It excludes media tools, Canvas, Deep Research and local tool variants. It also checks the target of a reported alias.

New IDs need explicit text-only output or the [Gemini-Web2API v0.2.4 chat input list](https://github.com/Mag1cFall/Gemini-Web2API/blob/v0.2.4/internal/adapter/models.go) including text, image, audio, video and file. Text and image input alone is ambiguous because media generation tools accept both. Legacy Auto, Default, Carbon, Helium and Neon IDs and their supported Task variants remain usable with older catalogs that omit modality metadata. The gateway advertises only text and image inputs to clients.

Use `node integrations/gemini-web.mjs setup` to inspect the one-shot launcher's broader list of text models. No completion is sent.
