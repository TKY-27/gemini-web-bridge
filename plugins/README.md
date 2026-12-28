# Optional backend packages

The checkout contains this guide. Optional packages are separate downloads on [GitHub Releases](https://github.com/TKY-27/gemini-web-bridge/releases). Extracting a package here does not run code. Git ignores the extracted directories.

## Helium Task Unlimited

This unofficial variant lets the local balancer select Helium Task when the regular quota is exhausted and the model is still available upstream. Provider limits and account permissions still apply. It replaces the managed backend executable for all clients using that service. Use it only with a service you are authorized to use.

1. Install the standard bridge first. Open the release matching your checkout and download `SHA256SUMS` and the ZIP for your machine.
2. Verify the ZIP against its line in `SHA256SUMS` using `shasum -a 256` on macOS or `sha256sum` on Linux. Extract it **inside this directory**. Keep any local changes from an earlier installation separately.
3. Finish active and waiting requests. From the repository root, run `./plugins/helium-task-unlimited/install.sh`. Select `gemini-helium-task` in your client.

| System | ZIP suffix |
| --- | --- |
| Apple silicon | `darwin-arm64.zip` |
| Intel Mac | `darwin-amd64.zip` |
| Linux x86-64 | `linux-amd64.zip` |
| Linux ARM64 | `linux-arm64.zip` |

The installer requires the bridge's managed launchd or systemd user service. It checks the binary and backend patch, then uses the normal service health, account and rollback checks. The ZIP includes the source patches, licenses and build instructions.

A gateway-only `make update` preserves a matching variant. A change to the backend build inputs can replace it with the standard build. Install the corresponding package again after such an update. To restore the previous binary, run `make backend-rollback`. To return to the standard release explicitly, run `make backend-update PREBUILT=1`. Removing the extracted folder alone leaves the installed service unchanged.
