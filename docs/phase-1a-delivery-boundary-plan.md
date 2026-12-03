# Phase 1A: event delivery and revocation boundary (proposal, not implemented)

This document is a design aid, not a supported security contract or evidence of
isolation. The branch still has the outstanding findings in
`docs/phase-1a-progress.md`. In particular, do not deploy it on the assumption
that cross-process revocation is immediate or that preview deployments are
isolated from each other.

## Observed paths

* `src/server/store.ts` emits `change` on a process-local EventEmitter after a
  local transaction commits. `storeRevision()` increments a process-local
  counter on SQLite `data_version` changes; it is not a globally ordered log.
  `event()` inserts a job event and, for transactions using `transaction()`,
  now publishes the process-local notification after commit, discarding entries
  on rollback or nested savepoint rollback. This does not propagate across
  processes and is not a durable change feed.
* `src/server/worker.ts` and functions it invokes write records and job events
  directly, including draft resources, workflows and admin actions. Forwarding
  only the two draft writes is insufficient. `src/server/cli.ts` also writes
  directly, including revocation. Multiple server processes would each have
  their own streams and event bus.
* `src/server/routes/core.ts` scans only jobs/resources/workflows on each
  connection's one-second timer. `src/server/routes/jobs.ts` drains job events
  and polls metadata on a timer. Neither is an ordered, complete general change
  feed, nor do they impose a cross-process authorization/send boundary.
* `src/server/protocol.ts` uses `reply.raw.write`. Returning from `write` is not
  evidence the remote client has received the bytes. Bytes already accepted by
  Node, a proxy, or a network cannot be recalled after revocation.

## Candidate supported contract to design and verify

A viable route is a **single authoritative owner process per data directory**,
with all mutation and all SSE delivery serialized through that owner. This is a
proposal, not a claim that the current code enforces it. The contract must cover
all database writers, not merely cooperating HTTP routes:

1. Hold an OS-backed lifetime-exclusive lock before database use; a second
   server must fail closed. Define safe stale-lock and crash recovery without
   relying on PID files alone. Direct SQLite writers and processes running old
   binaries must be excluded by enforceable OS permissions/isolation or be
   explicitly outside the supported security boundary; a voluntary lock cannot
   protect against an uncooperative process. Document and validate the supported
   filesystem and process assumptions. This would be a significant deployment
   compatibility change.
2. Give workers a narrow, authenticated, job-bound IPC interface for every
   mutation they need, including transitive calls and job event insertion. Do
   not expose a generic arbitrary `put` to an untrusted worker. Refactor store
   transactions to run as complete domain operations in the owner; never split a
   read/modify/write across asynchronous IPC requests. Decide how startup,
   disconnect, duplicate messages and acknowledgments behave. Reject unknown,
   stale and cross-job requests; a lost acknowledgment must not silently retry a
   non-idempotent operation. Audit all worker imports for hidden writes.
3. Route CLI mutations through an authenticated local owner IPC endpoint; fail
   closed when the owner cannot be reached. Specify secure socket ownership,
   restart and cleanup. Read-only CLI operations need a defined consistency
   model. Forbid unsupported second servers and old direct-write tooling.
4. Commit a durable, globally ordered change record atomically with every
   relevant mutation, including deletion scope and job events; publish only
   after commit. Define nested rollback, coalescing, pruning, sequence gaps and
   crash/restart behavior. Avoid storing secrets in the change feed. A reconnect
   with an expired cursor must trigger a full authorized snapshot, not silently
   miss changes. Do not equate SQLite `data_version` with a durable revision.
5. The owner must serialize revocation, project/user changes, stream
   authorization and enqueueing each outgoing event. For supported mutations,
   define the boundary as: after the revocation operation commits and is
   acknowledged by the owner, it has closed matching streams and will enqueue
   no more data for them. Data already enqueued before that boundary may still
   arrive; destruction cannot retract bytes buffered by a reverse proxy or
   client. Ensure heartbeats, initial replay and buffered batches follow the
   same boundary and current authorization, including deletion/recreation and
   scope changes. If a stricter guarantee is required, the protocol must be
   reconsidered; a normal SSE transport cannot revoke already transmitted data.
6. Scope each emitted change to current user access without revealing hidden
   IDs or counts. Specify behavior for lost access, project deletion and grant
   gain (potentially forcing a fresh snapshot). Do not rely on an unchecked
   historical scope for a record whose project has moved or whose ID was reused.
   Sequence values and timing themselves can disclose other users' activity;
   decide whether opaque per-client cursors or another mitigation is required.

An alternative multi-owner design needs a cross-process synchronization and
notification protocol that serializes each delivery with revocations across
*all* owners; a durable table plus polling alone does not provide immediate
close or remove check-to-send races. Do not present either proposal as complete
until its threat model and implementation receive independent review.

## Required regression evidence

Use actual separate processes, a real worker write path, a real CLI revocation,
HTTP general and job streams, and deterministic barriers around commit,
authorization and delivery. Cover visible and hidden projects, all worker
mutation kinds, intermediate/reverted writes, rollback and nested savepoints,
ordered sequences and reconnect after restart/pruning, role/project/device
revocation, buffered sends and pending heartbeats, owner/worker crash, duplicate
IPC, unavailable owner and forbidden second owner. Verify the stated
acknowledgment boundary rather than asserting that already buffered network
bytes can be recalled. Run `npm run build` and
`ORCHESTRA_TEST_CONCURRENCY=2 npm test`, then request independent review.

## Preview browser blocker and reproduction requirements

The existing implementation still issues shared-origin links and permits an
explicit same-origin opt-in (`src/server/deployments.ts`); the CSP mitigation
is not proof of browser isolation. No per-deployment-origin implementation or
browser isolation test is supplied here. To verify a future implementation, use
an isolated browser-capable machine with Chromium runtime libraries and a usable
browser sandbox, a fresh dedicated preview namespace on a different site from
the dashboard, wildcard DNS/TLS or an equivalent controlled local HTTPS test
setup, and two hostile test deployments. Keep A and B open in separate tabs of
the **same browser profile**, with valid independent grants. From A attempt
credentialed fetches and state-changing requests to B and the dashboard,
WebSocket connections, cookie manipulation, localStorage/IndexedDB access,
service-worker registration/persistence, redirects and navigation; assert that
B's private sentinel and state remain inaccessible and unchanged. Include a
separate fresh browser profile, wrong-host and replayed grants, legacy routes,
unknown hosts, restart, and same-origin disabled configuration. Test legitimate
interactive previews and no leaked credentials as well. A fresh namespace is
necessary because existing service workers on an old shared origin can persist.
The current project has no browser automation dependency or runnable browser
suite, so this is a required test plan, not an executable test command. Prior
attempts found missing browser libraries; see `docs/phase-1a-progress.md`.
