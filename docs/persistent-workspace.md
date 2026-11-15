# Persistent chat workspace (supersedes project-redesign.md for new work)

## Architecture and migration decision

New work is Project → optional mapped subproject → persistent Pi session. Children
are sessions, not jobs. A single supervisor opens/closes the pinned Pi SDK JSONL
session for each turn. SQLite records contain navigation, accepted input, attributed
stream events, delivery bookkeeping and execution grants, not a second model context.
No ordinary chat invokes enqueue, change pipelines, automatic commit, merge or deploy.

Migration is additive and lazy. Existing repositories become subproject mappings to
**separate managed persistent clones**, never the imported source directory or legacy
job checkout. Subdirectories can map beneath these checkouts. This deliberately avoids
sharing writable checkouts with legacy jobs. Existing IDs, records, refs, transcripts,
project.json and metadata Git history are untouched. Legacy URLs remain available;
legacy export is read-only. Active legacy work retains its existing controls. No
cleanup or deployment activation is part of this migration.

File memory lives under DATA_DIR/workspace-memory/<projectId>/ with project
INSTRUCTIONS.md, MEMORY.md, agents/<agentId>/IDENTITY.md and MEMORY.md, and
subprojects/<subprojectId>/INSTRUCTIONS.md, MEMORY.md and agents/<agentId>/MEMORY.md.
Initial project knowledge is imported with provenance once; legacy documents are
preserved in an import file. If the import exceeds 64 KiB, new MEMORY.md contains
a provenance/archive notice rather than oversized automatic context; the complete
LEGACY-KNOWLEDGE.md and original metadata history remain untouched. Existing memory
files are never silently truncated or replaced; oversized curated files fail visibly. Persona identity is snapshotted on session creation;
private memory is project AND agent scoped. Applicable files are freshly loaded on
every turn, with hashes in stream context events. Missing files read as empty;
unreadable/oversized files fail visibly. Dedicated memory tools require the last
read hash and atomic compare-and-swap replacement; updates have audit records.
Transcripts never automatically become curated memory. Context is untrusted, not
permission, including persona and instructions. Ambient extensions/skills/MCP and
provider extensions are not loaded in this runtime.

Execution is an explicit per-turn choice and permission: project operators can
allow scoped file editing, while host shell commands additionally require exact
administrator approval bound to the initiating device, user, session, turn, cwd,
command and timeout. Host commands run with service-account authority, NOT OS
isolation. They can exceed project boundaries; approving one is a separate powerful
administrator action, never implied by a directory or mode selection. Do not approve
commands that expose secrets, modify unrelated host state or activate deployments.
Sandbox uses Docker with no network, no host credentials, a single checkout mount,
and explicit preflight; absence/failure is reported without host fallback. Model
transport stays in the host and uses built-in network providers only.

A durable exclusive lease serializes turns across each entire managed checkout,
including overlapping subdirectory mappings. Children are queued and start after
the parent releases its lease; delegation never waits while holding the checkout.
Revocation is rechecked before tools and periodically during model/tool execution.
Host-command administrator authority is also rechecked after approval and while
commands run; demotion terminates tracked execution even if project access remains.
Timeout/cancel abort model, terminate process groups/container and retain partial
output. Restart marks pending/running turns interrupted and does not replay tools.
Explicit new input resumes the JSONL conversation only after the prior runtime
has finished cleanup, including for conversations without a checkout. Communications carry stable IDs,
source/destination and persona attribution. Pi custom messages deliver them at next
turn; structural transcript delivery IDs permit deduplication after a delivery crash
window. Acknowledgments require an actual persisted JSONL entry; fresh Pi sessions
may buffer custom context until the first user message flushes it. Incoming
messages do not autonomously start a new side-effecting turn.

## Environment evidence

Completed research could not access /home/dominik/home-assistant or installed .data.
No observations or credentials are invented. Docker integration requires a Docker
host and image and must be reported separately when unavailable.

## Delivery notes / limitations

New navigation defaults to chat; legacy inspection/controls are secondary. Workspace
streams use cursor-paginated durable polling (including partial text/tool events),
not a second execution runtime. Host shell is an explicitly approved escape hatch;
application path checks are not a security boundary against that administrator's
command. One service process owns the runtime; do not run two supervisors against
the same SQLite/data directory. Memory is local persistent storage, not a cloud sync.

## Operating the workspace

1. Select a project; existing ready repositories are mapped automatically. A project
   with no repositories still supports conversation and curated memory.
2. Optionally map `packages/app` (or another **existing** directory) beneath a
   repository's managed checkout. No arbitrary host path is accepted. A newly mapped
   directory is validated when execution resolves it, and failures are visible.
3. Choose a named identity and Host or Sandbox before creating a conversation.
   The session's identity, mode and mapping remain stable; start another session to
   change them. Identity definitions retain their IDs; legacy job defaults are
   secondary and are **not** execution grants in chat.
4. Select a connected network provider and send a message. File/memory edits are
   opt-in each turn; shell commands also require that turn's command checkbox.
   Host shell additionally pauses for exact approval by the initiating administrator
   on the initiating device. Non-admin operators can use scoped file tools.
5. Use File memory to inspect source paths, hashes and curated content. Operators
   can edit project/subproject instructions and applicable memory using revision
   checks; agents can update applicable MEMORY.md files, not identity/instructions.
   IDENTITY.md is an optional operator-managed on-disk override; when absent the
   session's snapshotted persona is used. There is no cross-project private memory.
6. Agents can call `spawn_agent`; children share the runtime and appear in the tree.
   Navigate to see their live output and Return to parent. New child also creates a
   navigable child for manual use. Parent/child messages are durable next-turn Pi
   context, **not** instant steering or an instruction to start a turn. A terminal
   child response is attributed and copied into the parent's mailbox.
7. Stop session cancels its accepted/running work; Stop subtree includes descendants.
   Revoked access, provider failure and interruption retain partial output. Restart
   never replays accepted messages or uncertain commands automatically; send explicit
   new input to resume the same transcript.

### Execution and recovery bounds

- Ten minutes per turn, fifty tool starts, 128 KiB command output, 128 KiB repository
  file tools, 64 KiB per memory file, twenty children per parent, six parent levels.
- Sandbox requires an already-present `node:24-bookworm` Docker image and a working
  local daemon. No pull, daemon setup or host fallback is performed. The shell has
  no network and mounts only the selected subproject, with Git metadata read-only
  when present. Model transport and application-owned scoped file/memory tools run
  in the service, not inside the container; extensions/MCP are disabled.
- Approved host commands are tracked by boot ID, Linux process session and leader
  start time, with a stdin gate before execution. Background process groups are
  killed when commands end. Container names are durable before startup. Recovery
  stops tracked orphan processes/containers **before** releasing checkout leases;
  uncertain cleanup quarantines the checkout. An administrator must inspect/stop
  the orphan and restart; the application does not offer a force-unlock shortcut.
  Host commands which deliberately daemonize out of their process session can
  escape this accounting: unrestricted host authority remains an administrator
  trust boundary, not an OS sandbox. Host process recovery currently requires Linux
  `/proc`. Scoped file tools also use no-follow directory descriptors through
  `/proc/self/fd` to prevent parent-symlink swaps, bounded regular-file reads to
  avoid FIFO/device hangs, and atomic file replacement. Hardlinked files are
  rejected rather than crossing a mapping boundary. Two service instances sharing
  data are unsupported.
- Checkouts persist edits; there is no automatic commit, publication or deployment.
  Existing legacy work uses different checkouts. No existing source refs are moved.
- Only built-in HTTP(S) model transports/custom network provider configs are used.
  Executable/extension-only providers (including Agy CLI), tools and MCP integrations
  are not loaded by chat and fail visibly, rather than bypassing tool permissions.
  The selected connection must have a nonempty stored API key or OAuth credential;
  ambient host API keys / ADC / profile discovery are not accepted as substitutes.
  Local unauthenticated endpoints therefore need an explicit dummy stored key.
  Known stored connection secrets are redacted from loaded memory/persona and tool
  results, not just display events; this is not a universal secret scanner.
  Existing credentials remain in the existing credential store; changing a provider
  or granting additional execution capability requires existing administrator policy.
- Legacy screens/controls remain functional for active work and old deep links;
  export is read-only, omits credential/context fields and filesystem transcript paths,
  and retains complete event pagination. It is not a fabricated new chat transcript
  or a portable backup of SDK JSONL. Original transcript files remain on disk.

## Validation evidence for this implementation

The real pinned SDK is exercised against a deterministic loopback model, with real
SQLite, temporary Git repositories and JSONL transcripts. New backend/runtime tests
cover direct edits/resume, mapping boundaries (including broken symlinks), memory
CAS/new-session isolation, child delegation/mailbox deduplication, exact command
approval, provider/device/user/membership revocation, cancellation/subtree cancellation,
tracked-process recovery, lease quarantine, unavailable sandbox and additive export.
Follow-up regressions also cover first-turn mailbox delivery, identity switching,
cancellation cleanup gating, administrator demotion during approved execution,
oversized/FIFO/hardlinked files, pinned-parent symlink swaps and large legacy imports.
JSDOM frontend tests cover deep-link reload rendering, tree/parent return, attribution,
escaped output, memory saves, viewer controls, explicit scope/identity/sandbox selection,
mode unavailability and stale responses. Credentials/context tests reject ambient
model-auth fallback and redact known stored connection secrets before model requests.
No paid/external model execution or installed project data is used by these tests.

Final local full suite: **178 tests, 173 passed, 5 existing opt-in integration skips,
0 failed** (`npm test`, ~77s). Targeted workspace tests: **21 passed, 0 skipped**
(real SDK/runtime + JSDOM). `npm run build` passed (TypeScript and Vite). The five
existing skips cover adaptive/fixed Docker pipelines, the Docker Pi worker, worker
SIGTERM shutdown and Docker worktree layout. Docker and
Chrome executables / the previously documented Chrome MCP CLI are absent in this task
environment; real Docker and browser validation were **not** run. JSDOM is not claimed
as browser visual or physical interaction testing. `tests/browser-redesign-smoke.mjs`
targets the historical coordinator, not this new default workspace.

Remaining validation: independent test/review of the final revision, Docker integration
on a capable host, and isolated browser QA. Existing `npm audit --omit=dev` findings
(3 moderate, 1 high, in @fastify/static / follow-redirects / glob / minimatch) were not
changed by this redesign. Vite reports the existing large-chunk warning. No merge,
production activation, extension activation or rollback is included.
