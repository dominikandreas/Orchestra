# Orchestra

A private software orchestration workspace with Pi agents, local change requests, project-level access, durable automation, and isolated Docker previews.

## Run

Requires Bun 1.4.5+ (for stable `node:sqlite` and `node:test` support; avoid older snap packages such as 1.3.9), Git, and a running Docker daemon accessible to the service user.

```sh
bun install --frozen-lockfile
bun run build
bun start
```

Dashboard: `http://localhost:4310`. The first single-use owner invitation is saved in `.data/bootstrap-url` (expires after 24 hours). Open that URL, enter your name, create a project, import a repository, and add a provider in **Settings → Connections**. Select its model in repository or workspace settings. No password is needed. Browser access tokens live in local storage; provider credentials are encrypted on the server.

Install a persistent Linux user service:

```sh
bun scripts/install-service.mjs
systemctl --user status orchestra-workspace
journalctl --user -u orchestra-workspace -f
```

The service starts with the user's systemd session. Enable user lingering through your system administrator if it must run before login. No public tunnel is created.

## Software workflow

Projects group multiple repositories, persistent assistant sessions, and versioned project knowledge. Imports create managed **bare clones** and isolated worktrees; your original checkout is not modified. Orchestra polls repository heads every 30 seconds, fetching new source commits and fast-forwarding managed refs where safe. Divergent refs are retained and reported. Changes merge into the **managed clone**, not automatically back into the original repository. Fetch a managed branch into your original checkout when ready:

```sh
git fetch /absolute/path/to/orchestra/.data/repos/REPOSITORY_ID main
git merge FETCH_HEAD
```

Change requests contain pinned source/target revisions, comments, reviews, diffs, and test evidence. Tests run against the candidate merge. Changing either revision invalidates old gates. Required reviews and tests are checked again under the repository lock before compare-and-swap updates to Git refs. GitHub/GitLab hosted PR synchronization is not included in this local-first release.

Every AI job uses the Pi TypeScript SDK. Its shell tool runs in an unprivileged Docker container mounting only the job worktree, with `.git` read-only. Repository tools cannot access the Docker socket or provider credential store. The model process receives only its selected provider connection. Test/preview commands run in containers with CPU, memory, and process limits. Container networking is enabled for dependency installation. This is intended for repositories and collaborators you trust; Docker is not a hostile-code security boundary.

Select one of three autonomy levels: approval before edits, automatic preparation/manual merge (default), or automatic merging when required checks pass. Repository settings cap job/workflow autonomy. Automatic merge also requires an explicit test command. AI reviews can submit a structured verdict. Direct human reviews are supported. Recurring schedules use minute intervals; event workflows cover new/updated changes, comments, conflicts, and failed tests. Event jobs are deduplicated, bounded to three attempts per workflow/change, and do not trigger their own originating workflow.

An **Adapt** task can propose versioned prompts, skills, extensions, and disabled workflow drafts. Activate drafts in **Automations**. Extensions are TypeScript syntax-checked and require an admin to activate; an activated extension is trusted server code and can extend Pi's tools. Prompt changes cannot change server-side permissions or merge gates.

## Provider connections

Providers and models come from Pi's catalog. API keys, browser OAuth, device codes, and manual authorization responses are shown using Pi's native authentication interfaces. Ambient-only cloud providers need their normal server-side configuration. Administrators can add custom endpoints for supported API formats. Personal connections are restricted to their owner; shared connections are granted to projects. Losing provider access blocks unattended jobs until repaired. A real provider account is not bundled.

## Access and recovery

Owner/admin users manage members, project access, credentials, and executable extensions. Operators run work on assigned projects; viewers inspect them. Invitations are single-use, expire after 24 hours, and can be revoked. Devices are independently revocable. Only owners can manage ownership, and the last active owner cannot be disabled.

```sh
bun run cli -- users
bun run cli -- invite "User Name"   # another device for an existing user
bun run cli -- invite               # a new viewer, with no projects initially
bun run cli -- recover              # fresh owner recovery invitation
bun run cli -- revoke DEVICE_ID
```

Use the same `ORCHESTRA_DATA_DIR` and `ORCHESTRA_BASE_URL` as the service when invoking the CLI. Anyone with OS-level access to the service data directory can recover ownership; keep that directory private.

## Previews and deployments

Configure a preview command (for example `bun install --frozen-lockfile && bun run dev -- --host 0.0.0.0`) and its container port. Launch from a task or the **Deployments** page. Docker chooses a loopback-only host port. Once a preview origin is configured, Orchestra proxies it through the separate preview listener (port `4311` by default), including WebSocket upgrades. Open with a short-lived grant, exchanged for an HttpOnly cookie; the dashboard token is never forwarded. Previews stop after 30 minutes without requests. Logs and explicit stop controls are available.

## Updating Orchestra with Orchestra

Admins can register this app as a repository from **Settings → System**. Run normal tasks against it, review/test/merge its change requests, then build a release. Release installation and checks run in Docker. An admin must activate a successful build. Activation restarts the systemd service through a launcher retaining the previous release; startup failures within 30 seconds automatically restore that version. A manual rollback is also available. Quiesce active jobs before activating or rolling back.

## Configuration and persistence

- `ORCHESTRA_DATA_DIR`: defaults to `.data` in the checkout.
- `PORT` / `ORCHESTRA_HOST`: defaults to `4310` / `0.0.0.0` for private LAN/VPN access.
- `ORCHESTRA_BASE_URL`: public-to-your-devices dashboard URL for invite links and preview-origin separation.
- `ORCHESTRA_PREVIEW_PORT`: preview listener port; defaults to `4311`.
- `ORCHESTRA_PREVIEW_BASE_URL` / `ORCHESTRA_PREVIEW_BASE_DOMAIN`: isolated public preview base, unset by default. These are fallbacks when Settings has no override.
- `ORCHESTRA_TLS_CERT` / `ORCHESTRA_TLS_KEY`: optional PEM paths enabling HTTPS on both listeners. Use a trusted certificate when connecting over an untrusted network. Default private-network installation serves HTTP.
- `ORCHESTRA_MAX_CONCURRENT_JOBS`: global cap on simultaneously running jobs (default 4).
- `ORCHESTRA_MAX_MUTATING_PER_REPO`: cap on parallel mutating (implement/address/conflict) jobs per repository; per-changeId exclusion still applies (defaults to `ORCHESTRA_MAX_CONCURRENT_JOBS`, i.e. 4 when unset).
- `ORCHESTRA_MAX_CONCURRENT_TESTS`: cap on concurrent `test` jobs to bound fork/memory pressure from parallel full-suite runs (default 2).

Legacy `RELAY_*` environment variables remain supported; `ORCHESTRA_*` takes precedence. The service installer migrates the previous `relay-workspace` service to `orchestra-workspace`. Existing database filenames, browser storage keys, Git branch prefixes, and container identifiers are retained for compatibility, so existing installations keep their data and device sign-ins.

SQLite uses WAL and schema version 1. Back up the entire data directory **including `master.key`**, with the service stopped or using a SQLite-consistent backup. Losing the key loses access to encrypted provider credentials. Session logs, artifacts, releases, and worktrees persist for inspection. The service marks in-flight jobs and workspace turns interrupted after restart; users explicitly resume them rather than repeating side effects automatically.

## Verification

```sh
bun run test
ORCHESTRA_DOCKER_TEST=1 bun run test
bun run build
bun pm audit
```

Core tests cover access control, invite reuse/expiry, device revocation, original-checkout preservation, stale merge gates, approval restrictions, encryption/redaction, and owner protection. The Docker suite runs the actual Pi worker against a deterministic local OpenAI-compatible streaming fixture, executes a tool, commits a change request, and tests the candidate. It does not require or consume a paid provider account.

## Workspace, Project Assistant, and Pi plugins

The unified **Workspace** (`/` and `/chat`) provides persistent **Project Assistant** sessions scoped to each project (with optional subproject checkout mappings), as well as the administrator-only **Global Admin Workspace** (`__global__`) for cross-project orchestration, host operations, Pi extensions, and self-improvement releases. Conversations persist Pi `SessionManager` JSONL transcripts and streamed events across restarts; interrupted runs are never automatically replayed.

In the Project Assistant or Global Admin Workspace, authorized users can inspect project knowledge and state, delegate to child sessions (`spawn_agent`), start or steer jobs, and launch an adaptive implementation → test → independent review pipeline. Automatic merges respect the repository's maximum autonomy and require current test/review evidence. Local managed change requests are used; hosted GitHub/GitLab PR synchronization is not implemented.

Use **Worker models** beside the architect model picker to set routing for jobs delegated from that chat. **Inherit** is the default and keeps existing worker defaults. **Auto** limits workers to all project-available connections at launch or a subset you choose. Its **Most capable**, **Balanced**, and **Fast & economical** presets are preferences, not guarantees about quality, speed, or price. You can pin an exact implementation or review model on a specific connection. Otherwise the architect can choose an eligible model and reasoning effort for each role; defaults favor a suitable different family for review and lighter choices for routine verification. Command-only checks do not need a model. Scheduled workflows are unchanged.

Each Auto run keeps its launch-time policy, including for `reviewAfter` and retries. Job details show the selected connection, model, effort, and reason. If a selection is no longer available, the worker can use another eligible choice within the saved pool; an unavailable pin or exhausted pool pauses the job. Restore access and resume, or start a new run to use updated settings. Auto tasks cannot be forked into an independent session; launch a new chat task instead.

Asking the assistant to improve Orchestra itself (`start_job(self=true)`) creates a named change with a tracked **research** stage against the registered application repository. Agents select justified adaptive follow-ups rather than blindly executing a fixed sequence. Follow persisted artifacts, transitions, effective models, tests, and independent reviews in the change view; interrupted runs can be explicitly resumed and repairs are bounded. Configure stage provider/model defaults in **Settings → System**; unavailable explicit models fail visibly without silent substitution.

After merge, optional post-merge automation synchronizes sources and prepares a SHA/artifact-bound, tested, and health-checked release for approval; synchronization is not deployment. Activation and rollback require explicit approval even in YOLO. See [the workflow and recovery guide](docs/self-improvement.md) for source versus running-release evidence and local-configuration safeguards.

**Identities → Pi Extensions & Packages** (admin-only) manages packages through Pi's `DefaultPackageManager` and supports custom TypeScript extension drafts. Installation, updates, removal, and enabling/disabling extensions require approval. Extensions are pinned to the draft content digest at approval; package requests show the exact source (use a version or commit pin for reproducible installs). Installing or enabling a Pi plugin authorizes trusted host code, including install scripts and later extension execution with the service user's permissions.

Privileged actions—including host shell commands, repository autonomy or merge changes, Pi extension/package requests, external deployments, and release activation/rollback—are presented with their exact command, working directory, timeout, and reason under **Settings → Approvals** (and in the workspace approvals dock for admins). Only an active administrator can approve; execution is recorded once with output and status.

When accessing Orchestra remotely, set `ORCHESTRA_BASE_URL` to the trusted public
HTTP(S) origin. Without it, invitation and preview links are generated only for
literal loopback Host headers. Behind a reverse proxy, set `ORCHESTRA_TRUST_PROXY`
to a comma-separated list of trusted proxy IP addresses or CIDR ranges. Do not
trust untrusted clients; the proxy must overwrite incoming forwarding headers.
Repository remote URLs must not contain embedded HTTP credentials, passwords,
query strings, or fragments; use a Git credential helper or SSH keys instead.
Existing repository records and Git configs are not automatically scrubbed.

Sandboxed jobs cannot access repository Git metadata or run Git commands against
the mounted checkout. Git operations that require metadata must be performed by
Orchestra on the host. This restriction may break project scripts that invoke Git.

Administrators can configure per-deployment origins in **Settings → Deployment Previews**
(`/settings?tab=deployment-previews`). Use `http://localhost:4311` for the default local
HTTP listener. For hosted installations, set the dashboard's public `ORCHESTRA_BASE_URL`
and use a separate base such as `https://preview.example.com`. Configure wildcard DNS
and TLS for `*.preview.example.com` and forward HTTP and WebSocket requests to the preview
listener with the public Host header intact. The saved URL takes effect for new links
and requests without restarting Orchestra; it does not provision DNS, TLS, or proxy routing,
nor change the listener. Reopen previews after changing the origin.

**Without wildcard DNS:** Admins can opt into [restricted interactive previews on one fixed HTTPS hostname](docs/fixed-host-previews.md). This mode uses one DNS record and certificate, but only supports sandbox-compatible, prefix-aware workloads.

Clearing the override restores the isolated environment fallback: use
`ORCHESTRA_PREVIEW_BASE_URL` (preferred) or `ORCHESTRA_PREVIEW_BASE_DOMAIN`; their
`RELAY_PREVIEW_BASE_*` aliases are also supported. Include the public port explicitly
if it isn't the HTTP(S) default; the listener port never supplies it.

Without a public dashboard URL, only direct local access is supported: open the
dashboard on a literal loopback host at its listener port, and use `localhost`
(or a name under `.localhost`) with the preview listener's scheme and port. If
either endpoint uses port forwarding, a reverse proxy, or a non-local hostname,
set `ORCHESTRA_BASE_URL` (or its `RELAY_BASE_URL` alias) to the canonical dashboard
URL users actually open, including any non-default public port. This applies even to
loopback forwards. The preview listener uses that declaration; it cannot discover
a dashboard's external address or verify how your proxy routes traffic. Settings
and link requests also reject conflicting dashboard Host headers, but forwarded
headers are not used to infer the dashboard origin.

**Migrating an older install:** `ORCHESTRA_PREVIEW_URL`, `RELAY_PREVIEW_URL`, and the
`*_ALLOW_SAME_ORIGIN_PREVIEW` flags no longer enable previews, including the former
localhost URL shortcut. For local installs use a DNS name such as `localhost`, not
an IP literal, and specify the preview port (for example `http://localhost:4311`).
For hosted installs configure the wildcard and separate dashboard as above. Retire
old shared preview origins or clear their site data and service workers before
reusing them. Existing deployments and consoles do not need to be recreated; old
shared or dashboard-origin preview links and cookies no longer work. Open a fresh
link from the dashboard. Console and deployment terminals are unchanged.
