# Orchestra Workspace & Pi Session Integration

This document details how external Pi coding agent sessions are integrated into Orchestra's unified Project Assistant workspace (`__global__` or project-scoped).

## 1. Storage Locations

### External Pi Sessions
- Pi saves session logs in JSONL format under:
  `~/.pi/agent/sessions/<workspace-slug>/<timestamp>_<sessionId>.jsonl`
- Each line is a JSON record representing an event: `session`, `model_change`, `thinking_level_change`, or `message` (with `user`, `assistant`, or `system` role).

### Orchestra Workspace Sessions
- Orchestra runs persistent conversations using Pi `SessionManager` under `<dataDir>/workspace-sessions`.
- Sessions are stored at:
  `<dataDir>/workspace-sessions/<sessionId>/<filename>.jsonl`
- The `sessionFile` field on the `workspaceSessions` record points directly to this file.
- When a user sends a subsequent message to the session, `workspace-runtime.ts` invokes `SessionManager.open(session.sessionFile)`, loading previous turns and seamlessly appending new turns to the same file.

## 2. Database Entities (`relay.sqlite`)

Orchestra persists records in the `records` table (`kind`, `id`, `data`) and streaming transcript events in the `events` table (`seq`, `job`, `type`, `data`, `created`).

### `workspaceSessions`
```json
{
  "id": "<sessionId>",
  "projectId": "__global__",
  "agentId": "orchestra",
  "agentName": "Orchestra",
  "identity": "You are Orchestra, the Global Assistant coordinating projects, hosts, plugins, releases, and subagents.",
  "title": "<session-title>",
  "titleLocked": true,
  "mode": "host",
  "permissionMode": "manual",
  "authorId": "<userId>",
  "status": "idle",
  "connectionId": "<connectionId>",
  "model": "<modelId>",
  "thinkingLevel": "medium",
  "sessionFile": "<absolute-path-to-session-jsonl>",
  "created": "<ISO-timestamp>",
  "updated": "<ISO-timestamp>"
}
```

### `workspaceTurns`
One record per user/assistant exchange:
```json
{
  "id": "<uuidv7>",
  "sessionId": "<sessionId>",
  "projectId": "__global__",
  "authorId": "<userId>",
  "deviceId": "<deviceId>",
  "message": "<prompt-text>",
  "connectionId": "<connectionId>",
  "model": "<modelId>",
  "thinkingLevel": "medium",
  "allowEdits": false,
  "allowCommands": false,
  "promptPersisted": true,
  "status": "completed",
  "created": "<user-timestamp>",
  "updated": "<last-assistant-timestamp>",
  "finished": "<last-assistant-timestamp>"
}
```

### `events`
Transcript event rows linked to the workspace session (`job = <sessionId>`):
- `type: "user"`: `{ "turnId": "<turnId>", "authorId": "<userId>", "text": "<prompt-text>" }`
- `type: "thinking"`: `{ "turnId": "<turnId>", "agentName": "Orchestra", "text": "<thinking-text>" }`
- `type: "result"`: `{ "turnId": "<turnId>", "agentId": "orchestra", "agentName": "Orchestra", "text": "<response-text>" }`

## 3. Resuming Sessions

When resuming in the Orchestra web UI:
1. Navigation: Open **Workspace** and choose the target project (`Global Admin Workspace` for `__global__`, or the imported project), then select the conversation.
2. The UI fetches `/api/workspace/sessions/:id?after=0` to retrieve the session, turns, token metrics, compactions, and events.
3. When the user sends a new turn, `workspace-runtime.ts` opens `session.sessionFile` via `SessionManager.open()` and appends subsequent turns to both the JSONL file and SQLite.
