---
name: import-pi-session
description: >-
  Import or move an external Pi coding agent session (.jsonl file) into Orchestra's
  Project Assistant workspace (Global Admin Workspace by default, or a specific project)
  so that the conversation can be viewed and resumed seamlessly in the web UI. Use when
  the user asks to move, import, migrate, or transfer a Pi session (e.g., from
  ~/.pi/agent/sessions/...) into Orchestra.
---

# Import Pi Session into Orchestra Workspace

This skill guides you through migrating or importing external Pi coding agent conversation sessions (`.jsonl`) into Orchestra's unified Workspace (`workspaceSessions`, `workspaceTurns`, `events`) so they appear in Conversations and can be seamlessly resumed from the web interface.

## Quick Start (Automated Script)

Run the repository migration script from the Orchestra repository root:

```bash
# Move session into Global Admin Workspace (__global__) (default)
node scripts/import-pi-session.mjs <session-file-path>

# Copy session into a specific project (leave source file untouched)
node scripts/import-pi-session.mjs <session-file-path> --copy --project=<projectId>

# Dry-run validation
node scripts/import-pi-session.mjs <session-file-path> --dry-run
```

Optional CLI flags:
- `--copy`: Keep original file (default is `--move`).
- `--dry-run`: Test parse and output plan without making disk or database changes.
- `--data-dir=<dir>`: Target Orchestra data directory (defaults to `$ORCHESTRA_DATA_DIR`, `$RELAY_DATA_DIR`, or `.data` in the repository root).
- `--project=<projectId>`: Target project ID (`__global__` Global Admin Workspace by default).
- `--title=<title>`: Custom session title (defaults to the first user prompt truncated to 80 chars).

---

## What the Migration Performs

1. **Session Parsing & Integrity Check**:
   - Parses the Pi session JSONL to extract and strictly validate the UUID session ID, model, provider, thinking level, and conversational turns.
   - Extracts all user messages, assistant responses, and thinking traces.
2. **File Migration & Database Synchronization (`relay.sqlite`)**:
   - Copies the `.jsonl` file to Orchestra's workspace sessions directory:
     `<dataDir>/workspace-sessions/<sessionId>/<filename>.jsonl`
   - Verifies byte size and SHA-256 checksum match.
   - **`workspaceSessions`**: Stores session metadata (`projectId`, `agentId`, `agentName`, `mode`, `permissionMode`, `sessionFile`).
   - **`workspaceTurns`**: Creates chronological completed turn records (`promptPersisted: true`) linked to `sessionId`.
   - **`events`**: Inserts `user`, `thinking`, `tool`, `compaction`, and `result` events under `job = <sessionId>` with `turnId`.
   - In `--move` mode, unlinks the source file only after the SQLite transaction commits; if the database transaction fails, the copied destination file is cleaned up and the source file is preserved.
3. **Resumability Verification**:
   - Verifies the migrated file can be opened by `SessionManager.open(destFile)`.

For detailed data schemas and entity relationships, see [session-schema.md](./references/session-schema.md).

---

## Manual Verification Steps

After running the script, verify the conversation is accessible:

1. **Verify Database Records**:
   ```bash
   node -e '
   const { DatabaseSync } = require("node:sqlite");
   const db = new DatabaseSync(".data/relay.sqlite");
   const session = db.prepare("SELECT data FROM records WHERE kind=? AND id=?").get("workspaceSessions", "<SESSION_ID>");
   console.log("Session in DB:", JSON.parse(session?.data || "null"));
   '
   ```
2. **Verify Session File Resumability**:
   ```bash
   node --input-type=module -e '
   import { SessionManager } from "@earendil-works/pi-coding-agent";
   const sm = SessionManager.open("<DEST_SESSION_FILE>");
   console.log("Session opens with", sm.getBranch().length, "entries");
   '
   ```
3. **Inform the User**:
   - Provide the **Session ID**, **Project ID**, **Title**, and **Session File Location**.
   - Direct the user to open **Workspace** (`/chat/<SESSION_ID>?project=<PROJECT_ID>`) in the Orchestra web UI, where the conversation can be continued directly from the composer.
