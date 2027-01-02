<div align="center">
  <img src="public/favicon.svg" alt="Orchestra" width="48" height="48" />
  <h1>Orchestra</h1>
  <p>Private software orchestration workspace with Pi agents, local change requests, project-level access, and isolated Docker consoles &amp; previews.</p>
  <p>
    <a href="#features">Features</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#configuration">Configuration</a> ·
    <a href="#access--recovery">Access &amp; CLI</a> ·
    <a href="#previews--remote-access">Previews</a> ·
    <a href="#verification">Verification</a>
  </p>
</div>

---

## Workspace

![Orchestra command center and project hub](docs/images/home.png)

*Command center & project hub — unified **Workspace** (`/` and `/chat`) with persistent Project Assistant sessions, subproject checkout mappings, and Global Admin (`__global__`).*

---

## Features

| Area | Capabilities |
| :--- | :--- |
| **Isolated Git** | Imports create managed **bare clones** and isolated worktrees; original checkouts stay untouched. Polls heads every 30s, fast-forwards safely, and merges into the managed clone (`git fetch <data-dir>/repos/REPOSITORY_ID main`). |
| **Docker Sandboxes** | Pi SDK jobs run in unprivileged Docker containers mounting only the job worktree (`.git` masked/read-only; no Git metadata access or Git commands inside the sandbox, which may break scripts that invoke Git). No Docker socket or credential store access; CPU, memory, and process limits enforced, with container networking enabled for dependency installation. **Intended for trusted repositories and collaborators—Docker is not a hostile-code security boundary.** |
| **Adaptive Pipelines** | Agents select justified stages (`research → design → implement → review → test → address`) with persisted transcripts and artifacts; interrupted jobs and turns are never auto-replayed on restart and must be resumed explicitly. |
| **Model Routing** | **Worker models** supports `Inherit`, `Auto` (`Most capable`, `Balanced`, `Fast & economical` over project connections), or pinned per-role models (`implement` / `review`). |
| **Change Requests** | Pinned source/target revisions, candidate-merge test gates, and CAS ref updates under repository lock. Supports 3 autonomy levels: **approval before edits**, **prepare / manual merge** (default), and **auto-merge** (requires explicit test command + checks). |
| **Consoles & Previews** | Ephemeral Docker consoles with live `xterm.js` PTY and origin-isolated previews on port `4311` (short-lived grant → `HttpOnly` cookie, 30m idle stop). |
| **Assistant & Admin** | Persistent Project Assistant (`spawn_agent`, `start_job`), **Global Admin Workspace** (`__global__`), **Pi Extensions & Packages** with digest-pinned approval dock (**Settings → Approvals**), and self-updating releases (`start_job(self=true)`) with **admin-approved activation/rollback** (even in YOLO; quiesce active jobs first) and 30s startup-failure auto-rollback. |

---

### Image uploads

Use **Resize images** beside Attach to shrink future pasted, dropped or selected images in any composer. The preference is saved in this browser and defaults to off. Images over 1920 px on the long edge are scaled proportionally to WebP (quality 0.9, with transparency) only if smaller. GIFs, smaller dimensions and failed conversions keep the original. Other animated formats may lose animation.

Workspace messages, job creation/actions and change comments accept **160 MiB total encoded JSON** per request. Keep to 10 PNG/JPEG/GIF/WebP images, each at most 15 MiB of base64 (11.25 MiB raw), and 10 text attachments of at most 512 KiB each. JSON escaping counts toward the total. These caps bound buffering and SQLite record growth; split large batches when possible. Other routes default to 1 MiB. Reverse proxies and model providers may impose lower limits; the agent may also resize images.

## Change Requests & Pipelines

![Change Request pipeline, gates, and diff](docs/images/change-diff.png)

*Pinned source/target revisions, candidate-merge test gates, AI/human reviews, and inline diffs. Changing either revision invalidates prior gates.*

---

## Ephemeral Consoles & Previews

![Ephemeral Docker console with live xterm.js PTY](docs/images/consoles.png)

*Live `xterm.js` PTY inside an isolated Docker container alongside origin-separated HTTP/WebSocket deployment previews.*

---

## Quick Start

**Requirements:** Bun `1.4.5+` (for `node:sqlite` and `node:test`; avoid older snap packages like `1.3.9`), Git, and a running Docker daemon accessible to the service user.

```sh
bun install --frozen-lockfile
bun run build
bun start
```

1. Open `http://localhost:4310` using the single-use owner invitation in `.data/bootstrap-url` (expires in 24h; no password required).
2. Create a project, import a repository, and add a provider in **Settings → Connections** (API keys, browser OAuth, device codes, or custom endpoints; credentials are encrypted on the server).
3. Select the model in repository or workspace settings.

### Persistent Linux User Service

```sh
bun scripts/install-service.mjs
systemctl --user status orchestra-workspace
journalctl --user -u orchestra-workspace -f
```

Runs with the user's `systemd` session (enable user lingering if it must run before login). No public tunnel is created.

---

## Configuration

| Variable | Default | Description |
| :--- | :--- | :--- |
| `ORCHESTRA_DATA_DIR` | `.data` | Data directory (SQLite WAL DB, `master.key`, bare clones, worktrees, logs, releases). |
| `PORT` / `ORCHESTRA_HOST` | `4310` / `0.0.0.0` | Dashboard listener port and bind address. |
| `ORCHESTRA_BASE_URL` | *unset* | Canonical public dashboard URL for invite links and preview-origin separation. |
| `ORCHESTRA_PREVIEW_PORT` | `4311` | Isolated preview proxy listener port (HTTP + WebSocket). |
| `ORCHESTRA_PREVIEW_BASE_URL` / `ORCHESTRA_PREVIEW_BASE_DOMAIN` | *unset* | Isolated public preview base fallback when **Settings** has no override (`RELAY_PREVIEW_BASE_*` aliases supported; include non-default public port explicitly). |
| `ORCHESTRA_TLS_CERT` / `ORCHESTRA_TLS_KEY` | *unset* | Optional PEM paths enabling HTTPS on both listeners (default is HTTP; use a trusted cert over untrusted networks). |
| `ORCHESTRA_TRUST_PROXY` | *unset* | Comma-separated trusted proxy IPs or CIDR ranges (proxy must overwrite forwarding headers). |
| `ORCHESTRA_MAX_CONCURRENT_JOBS` | `4` | Global cap on simultaneously running jobs. |
| `ORCHESTRA_MAX_MUTATING_PER_REPO` | `4` | Parallel mutating (`implement`/`address`/`conflict`) jobs per repo; defaults to `ORCHESTRA_MAX_CONCURRENT_JOBS`. |
| `ORCHESTRA_MAX_CONCURRENT_TESTS` | `2` | Cap on concurrent `test` jobs to bound memory/fork pressure. |
| `ORCHESTRA_UPDATE_REPO` | `dominikandreas/Orchestra` | Upstream GitHub repository (`owner/name`) polled for GitHub Releases (overrides Settings). |
| `ORCHESTRA_UPDATE_TOKEN` | *unset* | Optional GitHub token for private repos or higher API rate limits (encrypted at rest when saved in Settings; never sent to asset CDN hosts). |
| `ORCHESTRA_UPDATE_ENABLED` | `true` | Enable or disable periodic background GitHub Release checks (`true`/`false`; disabled automatically in `NODE_ENV=test`). |

- **Legacy compatibility:** `RELAY_*` environment variables remain supported (`ORCHESTRA_*` takes precedence). `bun scripts/install-service.mjs` migrates `relay-workspace` to `orchestra-workspace` while preserving existing data and device sign-ins.
- **Backups:** Back up the entire `ORCHESTRA_DATA_DIR` **including `master.key`** with the service stopped or via a SQLite-consistent snapshot. Losing `master.key` loses access to encrypted provider credentials.

---

## Access & Recovery

Roles: **Owner/Admin** (members, project access, credentials, extensions), **Operator** (run work on assigned projects), **Viewer** (read-only). Invitations are single-use (24h expiry); devices are individually revocable; the last active owner cannot be disabled.

```sh
bun run cli -- users
bun run cli -- invite "User Name"   # new device for an existing user
bun run cli -- invite               # new viewer (no initial projects)
bun run cli -- recover              # fresh owner recovery invitation
bun run cli -- revoke DEVICE_ID
```

Invoke the CLI with the same `ORCHESTRA_DATA_DIR` and `ORCHESTRA_BASE_URL` as the running service. Anyone with OS-level read access to `ORCHESTRA_DATA_DIR` can recover ownership—keep it private.

---

## Previews & Remote Access

- **Local access:** Without `ORCHESTRA_BASE_URL`, open the dashboard on a literal loopback host and use `http://localhost:4311` (or `*.localhost:4311`) for previews. If either endpoint is port-forwarded or proxied (even on loopback), set `ORCHESTRA_BASE_URL` to the canonical dashboard URL.
- **Hosted / Reverse proxy:** Set `ORCHESTRA_BASE_URL` to the canonical dashboard origin and `ORCHESTRA_TRUST_PROXY` to your proxy IPs/CIDRs. Configure **Settings → Deployment Previews** (`/settings?tab=deployment-previews`) with a separate wildcard origin (e.g., `https://preview.example.com` with `*.preview.example.com` DNS + TLS forwarding HTTP/WS and the public `Host` header).
- **No wildcard DNS:** Admins can opt into [restricted interactive previews on one fixed HTTPS hostname](docs/fixed-host-previews.md) for sandbox-compatible, prefix-aware workloads.
- **Public deployments:** Deployments are private by default. Project operators can enable **Public access** when creating or configuring a deployment (`publicAccess: true` in the API or deployment tools). Anyone who can reach its per-deployment origin can then use it without an Orchestra link. The setting survives restarts. Fixed hosts and console previews always require access links; switching from fixed to per-deployment origins activates any saved opt-ins.
- **Public app security:** Only publish apps prepared to receive untrusted traffic. Public HTTP requests bypass Orchestra’s cross-origin request checks and default CORP to `cross-origin` unless the app sets it. The app must enforce its own authentication, CSRF and CORS policy. WebSockets accept only the deployment’s own Origin or no Origin. Private previews require their own Origin for WebSockets, strip Authorization and default CORP to `same-origin`. Public HTTP and WebSocket requests forward `Authorization` and accept upstream `Set-Cookie` only for host-only app cookies: matching `Domain` attributes are removed, and cookies with parent or cross-host domains or Orchestra-reserved names are dropped. Private deployments, consoles and fixed hosts block upstream cookies and strip `Authorization`. All previews block service workers and strip Orchestra cookies from upstream requests. Changing access revokes preview grants and governs new requests and upgrades, not already established streams.
- **Git remotes:** Never embed HTTP credentials, passwords, query strings, or fragments in repository remote URLs; use a Git credential helper or SSH keys.
- **Upgrading older installs:** `ORCHESTRA_PREVIEW_URL`, `RELAY_PREVIEW_URL`, and `*_ALLOW_SAME_ORIGIN_PREVIEW` are removed. Open fresh preview links from the dashboard.

---

## Releases & Remote Updates

Every push to `main` runs `.github/workflows/release.yml` (install, lint, test, build), computes the next SemVer-compatible Calendar Versioning (CalVer) tag (`vYYYY.M.N`: UTC year, unpadded UTC month, monthly counter starting at `1`) without committing back to `main`, and publishes a GitHub Release containing:

- `orchestra-<tag>.tar.gz` — prebuilt runtime bundle (`src/`, `dist/`, `public/`, `scripts/`, `package.json`, `bun.lock`, `release-metadata.json`, `README.md`, `docs/`, `tsconfig*.json`)
- `SHA256SUMS` — SHA-256 checksum of the release tarball
- `release-manifest.json` — structured metadata (`tag`, `version`, `sha`, `publishedAt`, `assetName`, `assetSha256`, `minBunVersion`)

Running Orchestra instances periodically check GitHub Releases (default every 6h using `ETag` / `If-None-Match`), notify admins via a dismissible banner when a newer release is available, and provide **Settings → System → Upstream Updates** to download, SHA-256 verify, extract, smoke-test (`/api/health`), and stage a release for **admin-approved activation**. Activation reuses Orchestra’s existing quiesce, restart, and 30-second auto-rollback mechanism for both Git and tarball installations.

**Trust model:** Updates rely on HTTPS transport to allowlisted GitHub hosts (`github.com`, `api.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), SHA-256 verification against `SHA256SUMS` and `release-manifest.json`, tar-slip/symlink validation before extraction, and explicit admin approval before activation. Updates are never activated automatically.

**Manual update commands:**

```sh
# Git checkout
git pull --ff-only && bun install --frozen-lockfile && bun run build

# Tarball release (example)
gh release download v2027.1.x --repo dominikandreas/Orchestra && sha256sum -c SHA256SUMS
```

---

## Verification

```sh
bun run test
ORCHESTRA_DOCKER_TEST=1 bun run test
bun run build
bun pm audit
```

- **Core tests:** Access control, invite reuse/expiry, device revocation, original-checkout preservation, stale merge gates, approval restrictions, encryption/redaction, and owner protection.
- **Docker suite:** Runs the Pi worker against a deterministic local OpenAI-compatible streaming fixture—commits a change request and tests the candidate without a paid provider account.
- **Self-improvement:** See [the workflow and recovery guide](docs/self-improvement.md) for source vs. running-release evidence, **Settings → System** stage defaults, admin-approved activation/rollback, and 30s auto-rollback details.
