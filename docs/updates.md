# In-app updates

Desktop builds update themselves through `tauri-plugin-updater`. The web build
and the Android build have no updater: the web app is always the latest deploy,
and Android ships through a store (or a sideloaded APK).

## How it works

| Piece | Where |
| --- | --- |
| Manifest URL | `src-tauri/tauri.conf.json` → `plugins.updater.endpoints` |
| Public key | `src-tauri/tauri.conf.json` → `plugins.updater.pubkey` |
| Private key | GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` |
| Installer format (Windows) | `src-tauri/tauri.windows.conf.json` → NSIS only |
| Runtime logic | `src/app/core/services/update.service.ts` |
| UI | Settings → Updates, plus a dismissible banner on launch |

The app fetches a **static JSON manifest** — no update server:

```json
{
  "version": "0.3.0",
  "notes": "Release notes…",
  "pub_date": "2026-12-05T20:00:00Z",
  "platforms": {
    "windows-x86_64": { "signature": "…", "url": "https://…/dotta_0.3.0_x64-setup.exe" },
    "linux-x86_64": { "signature": "…", "url": "https://…/dotta_0.3.0_amd64.AppImage" },
    "darwin-aarch64": { "signature": "…", "url": "https://…/dotta_0.3.0_aarch64.app.tar.gz" },
    "darwin-x86_64": { "signature": "…", "url": "https://…/dotta_0.3.0_x64.app.tar.gz" }
  }
}
```

`tauri-action` writes that file into the GitHub release on every desktop job, so
the endpoint is simply
`https://github.com/Mackie-pl/km/releases/latest/download/latest.json`.

The manifest is fetched by the Rust side (no CORS), over TLS only, and the
downloaded artifact must match its minisign signature before it runs. **The
signature cannot be disabled** — it is what proves an installer came from this
repo, and it is independent of Windows Authenticode/SmartScreen.

### Runtime flow

1. Launch: after a 5 s delay the app checks the manifest, at most once a day
   (timestamp in `localStorage` under `app-update-last-check`).
2. A newer version shows a banner; Settings → Updates has the same action and
   the release notes.
3. Install: download with progress → signature check → installer runs.
   - **Windows:** the NSIS installer runs passively (progress window, no clicks),
     the app quits, and the installer relaunches it. The frontend must not call
     `relaunch()` there — `install()` just ends with the process.
   - **macOS / Linux:** the app calls `relaunch()` from `tauri-plugin-process`.
4. Failures (offline, 404, bad signature) never throw: they land in the service
   state and the UI offers Retry.

### Windows: NSIS only, on purpose

The manifest has exactly one `windows-x86_64` entry, so only one installer kind
can be offered. `tauri.windows.conf.json` pins `bundle.targets` to `["nsis"]`:

- NSIS installs per-user (no UAC) and supports passive updates.
- MSI is per-machine (UAC) and an MSI user receiving an NSIS update would end up
  with two installations side by side.

Anyone who installed 0.2.x from the MSI is not updated automatically; they have
to install the NSIS build once, after which updates work.

## Releasing

1. `pnpm release:patch` (or `release:minor` / `release:major`) — bumps
   `package.json`, `Cargo.toml`, `Cargo.lock`, `build-info.ts` and tags `vX.Y.Z`.
2. `git push --follow-tags` — triggers `.github/workflows/release.yml`.
3. The desktop matrix runs **serialized** (`max-parallel: 1`): each job merges
   its platform entry into `latest.json`, so parallel jobs would race and drop
   entries.
4. Check the manifest before announcing:

   ```sh
   gh release download v0.3.0 -p latest.json -O - | jq '.platforms | keys'
   # ["darwin-aarch64", "darwin-x86_64", "linux-x86_64", "windows-x86_64"]
   ```

Required repository secrets:

| Secret | Notes |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | Full contents of the private key file (`~/.tauri/dotta.key`). |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Only if the key was generated with a password. |

Local bundle builds also need the key, because `createUpdaterArtifacts` is on:

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = Get-Content "$env:USERPROFILE\.tauri\dotta.key" -Raw
pnpm tauri build          # or: pnpm tauri build --no-bundle (compile check only)
```

## Key custody

- The public key is compiled into every build. The private key is the only way
  to sign a release that existing installs will accept.
- **Lose the private key (or its password) and every installed app is stuck on
  its current version forever** — the only fix is a manual reinstall, and a new
  key can never update the old installs.
- Keep two offline backups (password manager + physical), never in the repo.
- Rotating the key is a breaking change: new builds get a new `pubkey`, so each
  user must reinstall once.

## Pointing the endpoint at the landing page

A static site can host the manifest just as well as GitHub. To switch:

1. Publish the release's `latest.json` at `https://<domain>/latest.json`
   (`200`, `application/json`, short cache — the updater is cache-tolerant but a
   stale manifest delays rollouts).
2. Change `plugins.updater.endpoints` to that URL and ship it in a release.
3. **Keep the old URL alive.** `endpoints` is baked into each build, so every
   already-installed version keeps calling GitHub forever. GitHub's
   `releases/latest/download/…` URL keeps working as long as releases are
   published there, so leaving it in place is enough.

Notes:

- Multiple endpoints are tried in order, but only after a **non-2xx response**.
  A DNS/connection failure aborts the check, so don't list a domain that isn't
  live yet.
- GitHub Pages deploys on the tag push, *before* the installers exist. Serving
  the manifest from Pages therefore needs a follow-up job (e.g. triggered by
  `workflow_run` on `Release`) that copies the release's `latest.json` into the
  Pages artifact.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| No update offered, manifest exists | Platform key missing from `latest.json` (see the `jq` check), or the release is a draft/prerelease. |
| "signature verification failed" | Manifest signature doesn't match the artifact, or the build used a different key than `pubkey`. |
| `latest.json` missing from a release | No `.sig` artifacts: the signing secret wasn't set for that job. |
| Update installs but version doesn't change | The app was not installed by the NSIS installer (e.g. running `tauri dev` or a portable exe). |
| Windows user still on 0.2.x | They installed the MSI; install the NSIS build once manually. |
