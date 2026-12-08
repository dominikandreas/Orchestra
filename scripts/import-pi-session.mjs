#!/usr/bin/env bun

import {
  mkdirSync,
  copyFileSync,
  unlinkSync,
  statSync,
  readFileSync,
  chmodSync,
  existsSync,
  readdirSync,
  rmdirSync
} from 'node:fs';
import { resolve, join, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const GLOBAL_WORKSPACE_PROJECT_ID = '__global__';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Generate a UUIDv7 based on timestamp in ms and a local sequence index.
 */
export function uuidv7(timestampMs, index = 0) {
  const timeHex = BigInt(timestampMs).toString(16).padStart(12, '0');
  const indexHex = (index % 4096).toString(16).padStart(3, '0');
  const rand1 = (((Math.random() * 0x3fff) | 0x8000) & 0xbfff | 0x8000).toString(16).padStart(4, '0');
  const rand2 = Math.random().toString(16).slice(2, 14).padEnd(12, '0');
  return `${timeHex.slice(0, 8)}-${timeHex.slice(8, 12)}-7${indexHex}-${rand1}-${rand2}`;
}

export function hash(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Validate and extract a UUID session ID from session metadata or fallback filename.
 * Rejects path traversal, empty values, and non-UUID identifiers.
 */
export function resolveValidatedSessionId(sessionMeta, absSource) {
  if (
    sessionMeta &&
    Object.prototype.hasOwnProperty.call(sessionMeta, 'id') &&
    sessionMeta.id !== undefined &&
    sessionMeta.id !== null
  ) {
    if (typeof sessionMeta.id !== 'string' || !UUID_RE.test(sessionMeta.id)) {
      throw new Error(`Invalid session ID in session metadata: ${String(sessionMeta.id)}`);
    }
    return sessionMeta.id;
  }

  const fileMatch = basename(absSource).match(
    /(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
  );
  if (!fileMatch) {
    throw new Error(`Could not determine valid UUID session ID from: ${absSource}`);
  }
  return fileMatch[1];
}

/**
 * Parse a Pi session JSONL file into session metadata and conversational turns.
 */
export function parseSessionJsonl(filePath) {
  const content = readFileSync(filePath, 'utf8');
  const lines = content.split('\n').filter(Boolean);

  let sessionMeta = null;
  let model = null;
  let provider = null;
  let thinkingLevel = 'medium';
  const entries = [];

  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.type === 'session') {
        sessionMeta = obj;
      } else if (obj.type === 'model_change') {
        provider = obj.provider || provider;
        model = obj.modelId || model;
      } else if (obj.type === 'thinking_level_change') {
        thinkingLevel = obj.thinkingLevel || thinkingLevel;
      }
      entries.push(obj);
    } catch {
      // Ignore unparseable line
    }
  }

  const turns = [];
  let currentTurn = null;

  for (const entry of entries) {
    if (entry.type === 'message' && entry.message) {
      const msg = entry.message;
      if (msg.role === 'user') {
        if (currentTurn) turns.push(currentTurn);
        let userText = '';
        if (typeof msg.content === 'string') {
          userText = msg.content;
        } else if (Array.isArray(msg.content)) {
          userText = msg.content
            .filter((c) => c && (c.type === 'text' || typeof c === 'string'))
            .map((c) => (typeof c === 'string' ? c : c.text || ''))
            .join('\n');
        }
        currentTurn = {
          userTimestamp: entry.timestamp || sessionMeta?.timestamp || new Date().toISOString(),
          userText: userText.trim(),
          assistantEntries: [],
          toolResultEntries: []
        };
      } else if (msg.role === 'assistant' && currentTurn) {
        currentTurn.assistantEntries.push(entry);
      } else if (msg.role === 'toolResult' && currentTurn) {
        currentTurn.toolResultEntries.push(entry);
      }
    }
  }
  if (currentTurn) turns.push(currentTurn);

  return {
    sessionMeta,
    model,
    provider,
    thinkingLevel,
    turns,
    entries
  };
}

/**
 * Import a Pi session JSONL into Orchestra's unified Project Assistant workspace tables
 * (`workspaceSessions`, `workspaceTurns`, `events`), defaulting to Global Admin Workspace (`__global__`).
 */
export async function importPiSession(sourcePath, options = {}) {
  const absSource = resolve(sourcePath);
  if (!existsSync(absSource)) {
    throw new Error(`Source session file not found: ${absSource}`);
  }

  const defaultDataDir =
    process.env.ORCHESTRA_DATA_DIR ||
    process.env.RELAY_DATA_DIR ||
    (existsSync(join(import.meta.dirname, '..', '.data'))
      ? join(import.meta.dirname, '..', '.data')
      : resolve('.data'));

  const {
    mode = 'move', // 'move' | 'copy'
    dataDir = defaultDataDir,
    userId: explicitUserId,
    connectionId: explicitConnectionId,
    projectId = GLOBAL_WORKSPACE_PROJECT_ID,
    title: explicitTitle,
    dryRun = false,
    verbose = true
  } = options;

  if (mode !== 'move' && mode !== 'copy') {
    throw new Error(`Invalid transfer mode "${mode}". Expected "move" or "copy".`);
  }

  const log = (...args) => {
    if (verbose) console.log(...args);
  };

  log(`[import-pi-session] Reading source session: ${absSource}`);
  const parsed = parseSessionJsonl(absSource);
  const sessionId = resolveValidatedSessionId(parsed.sessionMeta, absSource);

  const sessionsRoot = resolve(dataDir, 'workspace-sessions');
  const destDir = resolve(sessionsRoot, sessionId);
  const srcFilename = basename(absSource);
  if (
    !srcFilename ||
    srcFilename === '.' ||
    srcFilename === '..' ||
    srcFilename.includes('/') ||
    srcFilename.includes('\\') ||
    srcFilename.includes('\0')
  ) {
    throw new Error(`Unsafe source filename: ${srcFilename}`);
  }
  const destFile = resolve(destDir, srcFilename);
  if (!destDir.startsWith(sessionsRoot + sep) || !destFile.startsWith(destDir + sep)) {
    throw new Error('Resolved destination path escapes workspace-sessions directory');
  }
  if (absSource === destFile) {
    throw new Error(`Source file is already at destination path: ${destFile}`);
  }

  log(`[import-pi-session] Workspace Session ID: ${sessionId}`);
  log(`[import-pi-session] Target Project: ${projectId}`);
  log(`[import-pi-session] Found ${parsed.turns.length} user/assistant turn(s) in session`);

  const dbPath = join(dataDir, 'relay.sqlite');
  if (!existsSync(dbPath)) {
    throw new Error(`Orchestra database not found at ${dbPath}. Verify dataDir.`);
  }
  const db = new DatabaseSync(dbPath);
  let derivedTitle = explicitTitle || 'Imported Pi Conversation';

  try {
    if (projectId !== GLOBAL_WORKSPACE_PROJECT_ID) {
      const projRow = db
        .prepare('SELECT data FROM records WHERE kind = ? AND id = ?')
        .get('projects', projectId);
      if (!projRow) {
        throw new Error(`Target project "${projectId}" not found in database records`);
      }
    }

    let authorId = explicitUserId;
    if (!authorId) {
      const users = db
        .prepare('SELECT data FROM records WHERE kind = ?')
        .all('users')
        .map((r) => JSON.parse(r.data));
      const ownerOrAdmin = users.find((u) => !u.disabled && (u.role === 'owner' || u.role === 'admin'));
      authorId = ownerOrAdmin?.id || users[0]?.id;
      if (!authorId) throw new Error('No user found in database records');
    }

    const devices = db
      .prepare('SELECT data FROM records WHERE kind = ?')
      .all('devices')
      .map((r) => JSON.parse(r.data));
    const deviceId = devices.find((d) => d.userId === authorId)?.id || 'imported-pi';

    let connectionId = explicitConnectionId;
    const conns = db
      .prepare('SELECT data FROM records WHERE kind = ?')
      .all('connections')
      .map((r) => JSON.parse(r.data));
    const connected = conns.filter((c) => c.status === 'connected');

    if (!connectionId) {
      if (parsed.provider) {
        const match = connected.find(
          (c) =>
            c.provider === parsed.provider ||
            (parsed.provider === 'agy' && c.name?.toLowerCase().includes('agy'))
        );
        if (match) connectionId = match.id;
      }
      if (!connectionId) {
        connectionId = connected[0]?.id || conns[0]?.id;
      }
    }

    const model = parsed.model || 'gemini-3.8-flash';
    const thinkingLevel = parsed.thinkingLevel || 'medium';

    const firstTurn = parsed.turns[0];
    derivedTitle =
      explicitTitle ||
      (firstTurn?.userText
        ? firstTurn.userText.slice(0, 80).replace(/\s+/g, ' ').trim()
        : 'Imported Pi Conversation');

    const sessionCreated =
      parsed.sessionMeta?.timestamp || firstTurn?.userTimestamp || new Date().toISOString();
    const lastTurn = parsed.turns[parsed.turns.length - 1];
    const lastAssistantEntry = lastTurn?.assistantEntries[lastTurn.assistantEntries.length - 1];
    const sessionUpdated =
      lastAssistantEntry?.timestamp || lastTurn?.userTimestamp || sessionCreated;

    log(`[import-pi-session] Target config:`);
    log(`  - Session ID: ${sessionId}`);
    log(`  - Project ID: ${projectId}`);
    log(`  - Title: "${derivedTitle}"`);
    log(`  - Author ID: ${authorId}`);
    log(`  - Connection ID: ${connectionId || '(none)'}`);
    log(`  - Model: ${model}`);
    log(`  - Thinking Level: ${thinkingLevel}`);
    log(`  - Destination File: ${destFile}`);
    log(`  - Transfer Mode: ${mode}`);

    if (dryRun) {
      log(`[import-pi-session] DRY-RUN complete. No files moved or database rows modified.`);
      return {
        sessionId,
        projectId,
        title: derivedTitle,
        destFile,
        sessionFile: destFile,
        turnsCount: parsed.turns.length,
        turnsImported: parsed.turns.length,
        dryRun: true
      };
    }

    const defaultIdentity =
      projectId === GLOBAL_WORKSPACE_PROJECT_ID
        ? 'You are Orchestra, the Global Assistant coordinating projects, hosts, plugins, releases, and subagents.'
        : 'You are Orchestra, the Project Assistant orchestrating subagents, reviews, merges, and deployments.';

    const sessionRecord = {
      id: sessionId,
      projectId,
      agentId: 'orchestra',
      agentName: 'Orchestra',
      identity: defaultIdentity,
      title: derivedTitle,
      titleLocked: true,
      mode: 'host',
      permissionMode: 'manual',
      authorId,
      status: 'idle',
      ...(connectionId ? { connectionId } : {}),
      model,
      thinkingLevel,
      sessionFile: destFile,
      created: sessionCreated,
      updated: sessionUpdated
    };

    const destDirExisted = existsSync(destDir);
    const destFileExisted = existsSync(destFile);
    let destWritten = false;
    let txStarted = false;

    try {
      log(`[import-pi-session] Step 1: Copying session file...`);
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      copyFileSync(absSource, destFile);
      destWritten = true;
      chmodSync(destFile, 0o600);

      const srcStat = statSync(absSource);
      const dstStat = statSync(destFile);
      if (srcStat.size !== dstStat.size) {
        throw new Error(`File size mismatch after copy: ${srcStat.size} vs ${dstStat.size}`);
      }
      const srcHash = hash(readFileSync(absSource));
      const dstHash = hash(readFileSync(destFile));
      if (srcHash !== dstHash) {
        throw new Error(`File SHA256 checksum mismatch after copy: ${srcHash} vs ${dstHash}`);
      }
      log(
        `[import-pi-session] Copy verified (${dstStat.size} bytes, sha256: ${dstHash.slice(0, 16)}...)`
      );

      log(
        `[import-pi-session] Step 2: Populating database records (workspaceSessions, workspaceTurns, events)...`
      );

      db.exec('BEGIN IMMEDIATE');
      txStarted = true;

      db.prepare('INSERT OR REPLACE INTO records(kind, id, data) VALUES(?, ?, ?)').run(
        'workspaceSessions',
        sessionId,
        JSON.stringify(sessionRecord)
      );

      const compactionsByTurn = new Map();
      let seenTurnIdx = -1;
      for (const entry of parsed.entries) {
        if (entry?.type === 'message' && entry.message?.role === 'user') {
          seenTurnIdx += 1;
        } else if (entry?.type === 'compaction') {
          const list = compactionsByTurn.get(seenTurnIdx) || [];
          list.push(entry);
          compactionsByTurn.set(seenTurnIdx, list);
        }
      }

      const insertCompaction = (comp, fallbackTs) => {
        db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
          sessionId,
          'compaction',
          JSON.stringify({
            ...(comp.id ? { id: comp.id } : {}),
            summary: comp.summary || '',
            ...(comp.tokensBefore !== undefined ? { tokensBefore: comp.tokensBefore } : {}),
            ...(comp.firstKeptEntryId ? { firstKeptEntryId: comp.firstKeptEntryId } : {})
          }),
          comp.timestamp || fallbackTs
        );
      };

      for (const comp of compactionsByTurn.get(-1) || []) {
        insertCompaction(comp, sessionCreated);
      }

      let seq = 0;
      for (let i = 0; i < parsed.turns.length; i++) {
        const turn = parsed.turns[i];
        const uTime = new Date(turn.userTimestamp).getTime() || Date.now();
        const turnId = uuidv7(uTime, seq++);

        const thinkingParts = [];
        const toolCalls = [];
        const textEntries = [];
        for (const a of turn.assistantEntries) {
          const content = Array.isArray(a.message?.content)
            ? a.message.content
            : [a.message?.content];
          for (const c of content) {
            if (!c) continue;
            if (c.type === 'thinking' && c.thinking) {
              thinkingParts.push({
                text: c.thinking,
                timestamp: a.timestamp || a.message?.timestamp
              });
            }
            if ((c.type === 'toolCall' || c.type === 'tool_use') && c.name) {
              toolCalls.push({
                id: c.id || uuidv7(uTime, seq++),
                name: c.name,
                args: c.arguments ?? c.input ?? {},
                timestamp: a.timestamp || a.message?.timestamp
              });
            }
            if (c.type === 'text' && c.text && c.text.trim()) {
              textEntries.push({
                text: c.text.trim(),
                timestamp: a.timestamp || a.message?.timestamp
              });
            }
          }
        }

        const firstA = turn.assistantEntries[0]?.timestamp || turn.userTimestamp;
        const lastA =
          turn.assistantEntries[turn.assistantEntries.length - 1]?.timestamp || turn.userTimestamp;

        const turnRecord = {
          id: turnId,
          sessionId,
          projectId,
          authorId,
          deviceId,
          message: turn.userText,
          ...(connectionId ? { connectionId } : {}),
          model,
          thinkingLevel,
          allowEdits: false,
          allowCommands: false,
          promptPersisted: true,
          status: 'completed',
          created: turn.userTimestamp,
          updated: lastA,
          finished: lastA
        };

        db.prepare('INSERT OR REPLACE INTO records(kind, id, data) VALUES(?, ?, ?)').run(
          'workspaceTurns',
          turnId,
          JSON.stringify(turnRecord)
        );

        db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
          sessionId,
          'user',
          JSON.stringify({ turnId, authorId, text: turn.userText }),
          turn.userTimestamp
        );

        for (const tp of thinkingParts) {
          db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
            sessionId,
            'thinking',
            JSON.stringify({ turnId, agentName: 'Orchestra', text: tp.text }),
            tp.timestamp || firstA
          );
        }

        for (const tc of toolCalls) {
          db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
            sessionId,
            'tool',
            JSON.stringify({
              turnId,
              toolCallId: tc.id,
              name: tc.name,
              args: tc.args,
              agentId: 'orchestra',
              agentName: 'Orchestra'
            }),
            tc.timestamp || firstA
          );
        }

        for (const tr of turn.toolResultEntries || []) {
          const trMsg = tr.message || {};
          if (!trMsg.toolCallId) continue;
          const trContent = Array.isArray(trMsg.content) ? trMsg.content : [];
          const resultText = trContent
            .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
            .map((c) => c.text)
            .join('\n');
          const trTs =
            tr.timestamp ||
            (typeof trMsg.timestamp === 'number' ? new Date(trMsg.timestamp).toISOString() : trMsg.timestamp) ||
            lastA;
          db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
            sessionId,
            'tool_result',
            JSON.stringify({
              turnId,
              toolCallId: trMsg.toolCallId,
              name: trMsg.toolName,
              result: resultText,
              isError: Boolean(trMsg.isError),
              durationMs: typeof trMsg.durationMs === 'number' ? trMsg.durationMs : 0
            }),
            trTs
          );
        }

        if (textEntries.length > 0) {
          const combinedText = textEntries.map((t) => t.text).join('\n\n');
          const lastTextTs = textEntries[textEntries.length - 1].timestamp || lastA;
          db.prepare('INSERT INTO events(job, type, data, created) VALUES(?, ?, ?, ?)').run(
            sessionId,
            'result',
            JSON.stringify({
              turnId,
              agentId: 'orchestra',
              agentName: 'Orchestra',
              text: combinedText
            }),
            lastTextTs
          );
        }

        for (const comp of compactionsByTurn.get(i) || []) {
          insertCompaction(comp, lastA);
        }
      }

      db.exec('COMMIT');
      txStarted = false;
      log(`[import-pi-session] Database transaction committed successfully.`);
    } catch (err) {
      if (txStarted) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback errors if transaction is already closed
        }
      }
      if (destWritten && !destFileExisted) {
        try {
          if (existsSync(destFile)) unlinkSync(destFile);
          if (!destDirExisted && existsSync(destDir) && readdirSync(destDir).length === 0) {
            rmdirSync(destDir);
          }
        } catch {
          // Best-effort cleanup of copied destination file
        }
      }
      throw err;
    }

    // Only unlink the source file after the database transaction commits.
    if (mode === 'move') {
      log(`[import-pi-session] Step 3: Removing source file to complete move...`);
      unlinkSync(absSource);
    }
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close errors
    }
  }

  try {
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const sm = SessionManager.open(destFile);
    log(
      `[import-pi-session] Verified session file opens cleanly via SessionManager. Entries: ${sm.getBranch().length}`
    );
  } catch {
    // SessionManager is optional
  }

  return {
    sessionId,
    projectId,
    title: derivedTitle,
    destFile,
    sessionFile: destFile,
    turnsCount: parsed.turns.length,
    turnsImported: parsed.turns.length,
    dryRun: false
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const _bunVer = String(process.versions?.bun || "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!_bunVer || Number(_bunVer[1]) < 1 || (Number(_bunVer[1]) === 1 && (Number(_bunVer[2]) < 4 || (Number(_bunVer[2]) === 4 && Number(_bunVer[3]) < 5)))) {
    console.error(`import-pi-session requires Bun >= 1.4.5 (found ${process.versions?.bun ? "Bun " + process.versions.bun : process.execPath}).`);
    process.exit(1);
  }
  const args = process.argv.slice(2);
  let sessionPath = null;
  const options = {};

  for (const arg of args) {
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: import-pi-session.mjs <session-file-path> [--move|--copy] [--dry-run] [--data-dir=PATH] [--project=PROJECT_ID]'
      );
      console.log('\nOptions:');
      console.log('  --copy          Copy session file without deleting original');
      console.log('  --move          Move session file and remove original (default)');
      console.log('  --dry-run       Parse and validate session without touching files or database');
      console.log('  --data-dir=PATH Path to Orchestra data directory (default: .data or $ORCHESTRA_DATA_DIR)');
      console.log('  --project=ID    Target project ID (default: __global__ Global Admin Workspace)');
      console.log('  --user=ID       Author user ID to assign (default: active admin/owner)');
      console.log('  --connection=ID Model connection ID to use');
      console.log('  --title=TEXT    Override session title');
      process.exit(0);
    } else if (arg === '--copy') {
      options.mode = 'copy';
    } else if (arg === '--move') {
      options.mode = 'move';
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg.startsWith('--mode=')) {
      options.mode = arg.slice('--mode='.length);
    } else if (arg.startsWith('--data-dir=')) {
      options.dataDir = resolve(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('--user=')) {
      options.userId = arg.slice('--user='.length);
    } else if (arg.startsWith('--connection=')) {
      options.connectionId = arg.slice('--connection='.length);
    } else if (arg.startsWith('--project=')) {
      options.projectId = arg.slice('--project='.length);
    } else if (arg.startsWith('--title=')) {
      options.title = arg.slice('--title='.length);
    } else if (!arg.startsWith('-') && !sessionPath) {
      sessionPath = arg;
    }
  }

  if (!sessionPath) {
    console.error(
      'Usage: import-pi-session.mjs <session-file-path> [--move|--copy] [--dry-run] [--data-dir=PATH] [--project=PROJECT_ID]'
    );
    process.exit(1);
  }

  try {
    const result = await importPiSession(sessionPath, options);
    console.log('\n--- Import Summary ---');
    console.log(`Session ID:     ${result.sessionId}`);
    console.log(`Project ID:     ${result.projectId}`);
    console.log(`Title:          ${result.title}`);
    console.log(`Session File:   ${result.sessionFile || '(dry-run)'}`);
    console.log(`Turns Imported: ${result.turnsCount}`);
    console.log(`Status:         SUCCESS`);
  } catch (err) {
    console.error(`\nImport failed: ${err.message}`);
    process.exit(1);
  }
}
