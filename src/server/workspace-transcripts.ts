import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  rmSync,
  statSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  all,
  get,
  put,
  del,
  db,
  transaction,
  event,
  noteEventsChange,
  allEvents,
  eventsByType,
  redact,
  dataDir,
  admin,
  audit,
  type Row
} from './store.js';
import { summarizeTurn } from './protocol.js';
import {
  getCachedModelContextWindow,
  isAllowedWorkspaceModel,
  recordModelContextWindow,
  usable,
  workspaceModelRuntime, isCliProvider
} from './providers.js';
import { access } from './workspace-data.js';
import { deleteWorkspaceSessionCascade } from './cleanup.js';
import { active, mutatingSessions, isSessionBusy, sessionPublic, triggerPump } from './workspace-turn-state.js';

type TokenStatsValue = {
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    lastInputTokens: number;
  };
  compactions: any[];
};

type CachedTokenStats = {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  processedBytes: number;
  committed: TokenStatsValue;
  value: TokenStatsValue;
};

const tokenCache = new Map<string, CachedTokenStats>();

function cloneTokenStatsValue(v: TokenStatsValue): TokenStatsValue {
  return {
    tokens: { ...v.tokens },
    compactions: [...v.compactions]
  };
}

function emptyTokenStatsValue(): TokenStatsValue {
  return {
    tokens: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      lastInputTokens: 0
    },
    compactions: []
  };
}

function applyJsonlLinesToStats(raw: string, target: TokenStatsValue) {
  const lines = raw.split('\n');
  for (const rawLine of lines) {
    const l = rawLine.trim();
    if (!l) continue;
    try {
      const e = JSON.parse(l);
      if (e.type === 'compaction') {
        target.compactions.push({
          id: e.id,
          summary: e.summary,
          tokensBefore: e.tokensBefore,
          timestamp: e.timestamp,
          firstKeptEntryId: e.firstKeptEntryId
        });
      }
      const u = e.usage || e.message?.usage;
      if (u) {
        const inp = u.input || 0;
        const out = u.output || 0;
        const cacheRead = u.cacheRead || 0;
        const cacheWrite = u.cacheWrite || 0;
        target.tokens.input += inp;
        target.tokens.output += out;
        target.tokens.cacheRead += cacheRead;
        target.tokens.cacheWrite += cacheWrite;
        target.tokens.lastInputTokens = inp + cacheRead + cacheWrite;
      }
    } catch {}
  }
  target.tokens.total =
    target.tokens.input + target.tokens.output + target.tokens.cacheRead + target.tokens.cacheWrite;
}

function readFileRange(path: string, start: number, length: number): Buffer {
  const buf = Buffer.allocUnsafe(length);
  const fd = openSync(path, 'r');
  try {
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, buf, offset, length - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    return offset === length ? buf : buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export function atomicWriteFileSync(targetPath: string, content: string) {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { mode: 0o600, flag: 'wx' });
    renameSync(tempPath, targetPath);
  } finally {
    try {
      unlinkSync(tempPath);
    } catch (e: any) {
      if (e?.code !== 'ENOENT') throw e;
    }
  }
}

export function invalidateSessionTokenCache(sessionId: string, sessionFile?: string) {
  if (sessionFile) tokenCache.delete(sessionFile);
  const sessionDir = join(dataDir, 'workspace-sessions', sessionId);
  for (const key of [...tokenCache.keys()]) {
    if (key === sessionDir || key.startsWith(`${sessionDir}/`)) {
      tokenCache.delete(key);
    }
  }
}

export function resolveWorkspaceSessionFile(s: Row): string | undefined {
  let sf = s.sessionFile;
  if (!sf || !existsSync(sf)) {
    const dir = join(dataDir, 'workspace-sessions', s.id);
    if (existsSync(dir)) {
      try {
        const files = readdirSync(dir)
          .filter((f) => f.endsWith('.jsonl'))
          .map((f) => {
            const full = join(dir, f);
            try {
              return { full, mtimeMs: statSync(full).mtimeMs };
            } catch {
              return { full, mtimeMs: 0 };
            }
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (files.length > 0) sf = files[0].full;
      } catch {}
    }
  }
  return sf;
}

export function getSessionTokensAndCompactions(session: Row) {
  const baseTokens = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
    lastInputTokens: 0
  };
  let compactions: any[] = [];
  const sf = resolveWorkspaceSessionFile(session);

  if (sf && existsSync(sf)) {
    try {
      const st = statSync(sf);
      const cached = tokenCache.get(sf);
      const sameIdentity = Boolean(cached && cached.dev === st.dev && cached.ino === st.ino);
      if (sameIdentity && cached!.mtimeMs === st.mtimeMs && cached!.size === st.size) {
        Object.assign(baseTokens, cached!.value.tokens);
        compactions = [...cached!.value.compactions];
      } else if (sameIdentity && st.size > cached!.size && cached!.processedBytes <= st.size) {
        const deltaBytes = st.size - cached!.processedBytes;
        const deltaBuf = deltaBytes > 0 ? readFileRange(sf, cached!.processedBytes, deltaBytes) : Buffer.alloc(0);
        const committed = cloneTokenStatsValue(cached!.committed);
        const lastNewlineIdx = deltaBuf.lastIndexOf(0x0a);
        let processedBytes = cached!.processedBytes;
        if (lastNewlineIdx >= 0) {
          applyJsonlLinesToStats(deltaBuf.subarray(0, lastNewlineIdx + 1).toString('utf8'), committed);
          processedBytes += lastNewlineIdx + 1;
        }
        const value = cloneTokenStatsValue(committed);
        if (lastNewlineIdx + 1 < deltaBuf.length) {
          applyJsonlLinesToStats(deltaBuf.subarray(lastNewlineIdx + 1).toString('utf8'), value);
        }
        Object.assign(baseTokens, value.tokens);
        compactions = [...value.compactions];
        tokenCache.set(sf, {
          dev: st.dev,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          size: st.size,
          processedBytes,
          committed,
          value
        });
      } else {
        const buf = readFileSync(sf);
        const committed = emptyTokenStatsValue();
        const lastNewlineIdx = buf.lastIndexOf(0x0a);
        let processedBytes = 0;
        if (lastNewlineIdx >= 0) {
          applyJsonlLinesToStats(buf.subarray(0, lastNewlineIdx + 1).toString('utf8'), committed);
          processedBytes = lastNewlineIdx + 1;
        }
        const value = cloneTokenStatsValue(committed);
        if (lastNewlineIdx + 1 < buf.length) {
          applyJsonlLinesToStats(buf.subarray(lastNewlineIdx + 1).toString('utf8'), value);
        }
        Object.assign(baseTokens, value.tokens);
        compactions = [...value.compactions];
        if (tokenCache.size >= 100) {
          const first = tokenCache.keys().next().value;
          if (first) tokenCache.delete(first);
        }
        tokenCache.set(sf, {
          dev: st.dev,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          size: st.size,
          processedBytes,
          committed,
          value
        });
      }
    } catch {}
  }

  // Merge SQLite compaction events using the indexed (job, type) query
  try {
    const evs = eventsByType(session.id, 'compaction');
    for (const ev of evs) {
      const d = ev.data || {};
      const existsAlready = compactions.some(
        (c) =>
          (c.tokensBefore !== undefined && c.tokensBefore === d.tokensBefore && c.summary === d.summary) ||
          (c.timestamp && ev.created && c.timestamp === ev.created)
      );
      if (!existsAlready) {
        compactions.push({
          id: `ev-${ev.seq}`,
          summary: d.summary,
          tokensBefore: d.tokensBefore,
          estimatedTokensAfter: d.estimatedTokensAfter,
          reason: d.reason,
          manual: d.manual,
          timestamp: ev.created
        });
      }
    }
  } catch {}

  const c = session.connectionId ? get('connections', session.connectionId) : undefined;
  const cachedCtx = getCachedModelContextWindow(session.connectionId, session.model, c?.provider);
  const configCtx = c?.config?.models?.find((m: any) => m.id === session.model)?.contextWindow;
  const contextWindow =
    typeof cachedCtx === 'number' ? cachedCtx : (typeof configCtx === 'number' ? configCtx : undefined);

  return {
    tokens: {
      ...baseTokens,
      ...(contextWindow !== undefined ? { contextWindow } : {})
    },
    compactions
  };
}

// Pi buffers custom entries in a new session until its first user message. Acknowledge
// only structural delivery entries actually written to JSONL, never a text substring.
export function acknowledgeDeliveries(sessionId: string, sessionFile: string) {
  if (!existsSync(sessionFile)) return;
  const ids = new Set(
    readFileSync(sessionFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((e) => e.type === 'custom_message' && e.customType === 'workspace-communication')
      .map((e) => e.details?.deliveryId)
  );
  for (const msg of all('workspaceDeliveries').filter(
    (m) => m.toSessionId === sessionId && m.status === 'pending' && ids.has(m.id)
  )) {
    put('workspaceDeliveries', { id: msg.id, status: 'delivered' });
  }
}

export async function deleteSession(userId: string, deviceId: string, id: string) {
  const s = get('workspaceSessions', id);
  if (!s) throw Object.assign(Error('Session not found'), { statusCode: 404 });
  access(userId, deviceId, s.projectId, true);

  const activePromises: Promise<void>[] = [];
  for (const t of all('workspaceTurns').filter(
    (t) => t.sessionId === id && ['queued', 'running'].includes(t.status)
  )) {
    put('workspaceTurns', { id: t.id, status: 'cancelled' });
    const entry = active.get(t.id);
    if (entry) {
      entry.abort.abort();
      void entry.session?.abort();
      if (entry.promise) activePromises.push(entry.promise);
    }
  }
  for (const [turnId, entry] of active.entries()) {
    if (get('workspaceTurns', turnId)?.sessionId === id) {
      entry.abort.abort();
      void entry.session?.abort();
      if (entry.promise && !activePromises.includes(entry.promise)) {
        activePromises.push(entry.promise);
      }
    }
  }

  if (activePromises.length) {
    await Promise.race([
      Promise.allSettled(activePromises),
      new Promise<void>((r) => setTimeout(r, 5000))
    ]);
  }

  access(userId, deviceId, s.projectId, true);
  if (!get('workspaceSessions', id)) {
    throw Object.assign(Error('Session not found'), { statusCode: 404 });
  }
  if (
    [...active.keys()].some((turnId) => get('workspaceTurns', turnId)?.sessionId === id)
  ) {
    throw Object.assign(Error('Session execution is still stopping; retry delete'), { statusCode: 409 });
  }
  if (mutatingSessions.has(id)) {
    throw Object.assign(Error('Session transcript mutation is in progress; retry delete'), { statusCode: 409 });
  }

  mutatingSessions.add(id);
  try {
    invalidateSessionTokenCache(id, s.sessionFile);
    await deleteWorkspaceSessionCascade(s);
    audit(userId, 'workspace.session.delete', id);
    return { ok: true, id };
  } finally {
    mutatingSessions.delete(id);
  }
}

function readSessionJsonlLines(sf: string): any[] {
  const raw = readFileSync(sf, 'utf8');
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function resolveTurnJsonlTarget(sf: string, sessionId: string, turn: Row) {
  const lines = readSessionJsonlLines(sf);
  const userIndices: number[] = [];
  lines.forEach((entry, idx) => {
    if (entry.type === 'message' && entry.message?.role === 'user') {
      userIndices.push(idx);
    }
  });

  const sortedTurns = all('workspaceTurns')
    .filter((t) => t.sessionId === sessionId)
    .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.id.localeCompare(b.id));
  const persistedTurns = sortedTurns.filter((t) => t.promptPersisted);
  const pIndex = persistedTurns.findIndex((t) => t.id === turn.id);

  let targetIdx = pIndex !== -1 && pIndex < userIndices.length ? userIndices[pIndex] : -1;
  if (targetIdx === -1 && turn.message) {
    targetIdx =
      userIndices.find((idx) => {
        const content = lines[idx].message?.content;
        const entryText =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content.find((c: any) => c?.type === 'text')?.text || ''
              : '';
        return entryText === turn.message || entryText.startsWith(`${turn.message}\n\n--- Attachment:`);
      }) ?? -1;
  }

  return { lines, userIndices, targetIdx };
}

function replaceTurnPromptText(contentText: string, oldMsg: string, newMsg: string): string {
  const marker = '\n\n--- Attachment:';
  const expectedPrefix = oldMsg.trim() ? oldMsg : 'Please inspect the attached file(s).';
  if (contentText.startsWith(expectedPrefix + marker)) {
    return newMsg + contentText.slice(expectedPrefix.length);
  }
  const attIdx = contentText.indexOf(marker);
  if (
    attIdx !== -1 &&
    (contentText.slice(0, attIdx) === oldMsg ||
      (!oldMsg.trim() && contentText.slice(0, attIdx) === 'Please inspect the attached file(s).'))
  ) {
    return newMsg + contentText.slice(attIdx);
  }
  return newMsg;
}

export function editTurn(userId: string, deviceId: string, sessionId: string, turnId: string, message: string) {
  const s = get('workspaceSessions', sessionId);
  if (!s) throw Object.assign(Error('Session not found'), { statusCode: 404 });
  access(userId, deviceId, s.projectId, true);
  if (isSessionBusy(sessionId)) {
    throw Object.assign(Error('Wait for the active turn to finish or cancel it before editing'), { statusCode: 409 });
  }
  mutatingSessions.add(sessionId);
  try {
    const t = get('workspaceTurns', turnId);
    if (!t || t.sessionId !== sessionId) throw Object.assign(Error('Turn not found'), { statusCode: 404 });
    const trimmed = String(message || '').trim();
    if (!trimmed || trimmed.length > 20000) throw Error('Message must be 1–20000 characters');

    const sf = resolveWorkspaceSessionFile(s);
    if (sf && existsSync(sf)) {
      const { lines, targetIdx } = resolveTurnJsonlTarget(sf, sessionId, t);
      if (targetIdx !== -1) {
        const entry = lines[targetIdx];
        const content = entry.message?.content;
        const oldMsg = String(t.message || '');
        if (typeof content === 'string') {
          entry.message.content = replaceTurnPromptText(content, oldMsg, trimmed);
        } else if (Array.isArray(content)) {
          const tb = content.find((c: any) => c?.type === 'text');
          if (tb && typeof tb.text === 'string') {
            tb.text = replaceTurnPromptText(tb.text, oldMsg, trimmed);
          } else {
            entry.message.content = [{ type: 'text', text: trimmed }, ...content];
          }
        } else {
          entry.message.content = trimmed;
        }
        atomicWriteFileSync(sf, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
        invalidateSessionTokenCache(sessionId, sf);
      }
    }

    return transaction(() => {
      const userEvents = db
        .prepare("SELECT seq, data FROM events WHERE job = ? AND type = 'user' AND json_extract(data, '$.turnId') = ?")
        .all(sessionId, turnId) as Array<{ seq: number; data: string }>;
      if (userEvents.length > 0) {
        const updateEv = db.prepare('UPDATE events SET data = ? WHERE seq = ?');
        for (const row of userEvents) {
          const parsed = JSON.parse(row.data);
          updateEv.run(JSON.stringify(redact({ ...parsed, text: trimmed })), row.seq);
        }
      }
      if (userEvents.length > 0) noteEventsChange();
      const updated = put('workspaceTurns', { id: turnId, message: trimmed });
      audit(userId, 'workspace.turn.edit', turnId);
      return summarizeTurn(updated);
    });
  } finally {
    mutatingSessions.delete(sessionId);
    triggerPump();
  }
}

export function deleteTurn(userId: string, deviceId: string, sessionId: string, turnId: string) {
  const s = get('workspaceSessions', sessionId);
  if (!s) throw Object.assign(Error('Session not found'), { statusCode: 404 });
  access(userId, deviceId, s.projectId, true);
  if (isSessionBusy(sessionId)) {
    throw Object.assign(Error('Wait for the active turn to finish or cancel it before deleting a turn'), {
      statusCode: 409
    });
  }
  mutatingSessions.add(sessionId);
  try {
    const t = get('workspaceTurns', turnId);
    if (!t || t.sessionId !== sessionId) throw Object.assign(Error('Turn not found'), { statusCode: 404 });

    const sf = resolveWorkspaceSessionFile(s);
    if (sf && existsSync(sf)) {
      const { lines, userIndices, targetIdx } = resolveTurnJsonlTarget(sf, sessionId, t);
      if (targetIdx !== -1) {
        const nextUserIdx = userIndices.find((idx) => idx > targetIdx);
        const endIdx = nextUserIdx ?? lines.length;
        const removed = lines.slice(targetIdx, endIdx);
        const removedIds = new Set(removed.map((e) => e.id).filter(Boolean));
        const anchorParentId = lines[targetIdx].parentId ?? null;
        const surviving = lines.filter((_, idx) => idx < targetIdx || idx >= endIdx);
        const replacementKeptId = surviving.find((e, idx) => idx >= targetIdx && e.type === 'message' && e.id)?.id;

        const reparented: any[] = [];
        for (const entry of surviving) {
          if (entry.parentId && removedIds.has(entry.parentId)) {
            entry.parentId = anchorParentId;
          }
          if (entry.type === 'compaction' && entry.firstKeptEntryId && removedIds.has(entry.firstKeptEntryId)) {
            if (replacementKeptId) {
              entry.firstKeptEntryId = replacementKeptId;
            } else {
              continue;
            }
          }
          reparented.push(entry);
        }
        atomicWriteFileSync(sf, reparented.map((l) => JSON.stringify(l)).join('\n') + '\n');
        invalidateSessionTokenCache(sessionId, sf);
      }
    }

    return transaction(() => {
      db.prepare("DELETE FROM events WHERE job = ? AND json_extract(data, '$.turnId') = ?").run(sessionId, turnId);
      noteEventsChange();
      for (const appRow of all('workspaceApprovals').filter((a) => a.turnId === turnId)) {
        del('workspaceApprovals', appRow.id);
      }
      for (const editRow of all('workspaceMemoryEdits').filter((m) => m.turnId === turnId)) {
        del('workspaceMemoryEdits', editRow.id);
      }
      for (const act of all('adminActions').filter((a) => a.workspaceTurnId === turnId)) {
        put('adminActions', { id: act.id, workspaceTurnId: null });
      }
      del('workspaceTurns', turnId);
      audit(userId, 'workspace.turn.delete', turnId);
      return { ok: true, id: turnId, sessionId };
    });
  } finally {
    mutatingSessions.delete(sessionId);
    triggerPump();
  }
}

export async function forkSession(
  userId: string,
  deviceId: string,
  sessionId: string,
  options: { title?: string; upToTurnId?: string } = {}
) {
  const parent = get('workspaceSessions', sessionId);
  if (!parent) throw Object.assign(Error('Session not found'), { statusCode: 404 });
  const user = access(userId, deviceId, parent.projectId, true);
  if (isSessionBusy(sessionId)) {
    throw Object.assign(Error('Wait for the active turn to finish or cancel it before forking'), { statusCode: 409 });
  }
  mutatingSessions.add(sessionId);
  try {
    const parentTurns = all('workspaceTurns')
      .filter((t) => t.sessionId === sessionId)
      .sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.id.localeCompare(b.id));
    let turnsToCopy = parentTurns;
    let nextParentTurn: Row | undefined;
    if (options.upToTurnId) {
      const idx = parentTurns.findIndex((t) => t.id === options.upToTurnId);
      if (idx === -1) throw Object.assign(Error('Turn not found in session'), { statusCode: 404 });
      turnsToCopy = parentTurns.slice(0, idx + 1);
      nextParentTurn = parentTurns[idx + 1];
    }

    const title = options.title?.trim() || `Fork of ${parent.title || 'Conversation'}`;
    // Non-admins cannot inherit YOLO mode via fork
    const permissionMode = parent.permissionMode === 'yolo' && !admin(user) ? 'manual' : parent.permissionMode || 'manual';

    const forkedId = randomUUID();
    const targetDir = join(dataDir, 'workspace-sessions', forkedId);
    const sf = resolveWorkspaceSessionFile(parent);
    let forkSf: string | undefined;

    try {
      if (sf && existsSync(sf)) {
        // Validate source JSONL strictly so corrupt transcript lines propagate rather than being skipped by SessionManager.
        readSessionJsonlLines(sf);
        mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        const sm = SessionManager.forkFrom(sf, targetDir, targetDir);
        forkSf = sm.getSessionFile();
        if (options.upToTurnId && forkSf && existsSync(forkSf)) {
          const persistedCount = turnsToCopy.filter((t) => t.promptPersisted).length;
          const lines = readSessionJsonlLines(forkSf);
          let seenUsers = 0;
          const kept: any[] = [];
          for (const entry of lines) {
            if (entry.type === 'message' && entry.message?.role === 'user') {
              seenUsers++;
              if (seenUsers > persistedCount) break;
            }
            kept.push(entry);
          }
          atomicWriteFileSync(forkSf, kept.map((k) => JSON.stringify(k)).join('\n') + '\n');
        }
      }

      return transaction(() => {
        // Track fork lineage via forkedFromSessionId/forkedAtTurnId, NEVER parentSessionId (which triggers subagent restrictions)
        const forked = put('workspaceSessions', {
          id: forkedId,
          projectId: parent.projectId,
          scopeId: parent.scopeId,
          scopeRevision: parent.scopeRevision,
          agentId: parent.agentId,
          agentName: parent.agentName,
          identity: parent.identity,
          title,
          mode: parent.mode || 'host',
          permissionMode,
          authorId: userId,
          status: 'idle',
          forkedFromSessionId: parent.id,
          ...(options.upToTurnId ? { forkedAtTurnId: options.upToTurnId } : {}),
          ...(parent.connectionId ? { connectionId: parent.connectionId } : {}),
          ...(parent.model ? { model: parent.model } : {}),
          ...(parent.thinkingLevel ? { thinkingLevel: parent.thinkingLevel } : {}),
          ...(forkSf ? { sessionFile: forkSf } : {})
        });

        const oldToNewTurnId = new Map<string, string>();
        for (const t of turnsToCopy) {
          const {
            id: oldId,
            container: _c,
            restartPending: _rp,
            interruptedByRestart: _ibr,
            continuedByTurnId: _cbt,
            watchId: _wid,
            watchDepth: _wd,
            deviceId: _did,
            resumedFromTurnId: _rft,
            restartDepth: _rd,
            isRestartContinuation: _irc,
            hostAuthority: _ha,
            ...rest
          } = t;
          const copied = put('workspaceTurns', {
            ...rest,
            sessionId: forked.id,
            status: ['queued', 'running'].includes(t.status) ? 'cancelled' : t.status
          });
          oldToNewTurnId.set(oldId, copied.id);
        }

        const oldEvents = allEvents(parent.id);
        const excludedTurnIds = new Set(parentTurns.slice(turnsToCopy.length).map((t) => t.id));
        const firstExcludedSeq = oldEvents.find((ev) => ev.data?.turnId && excludedTurnIds.has(ev.data.turnId))?.seq;
        const nextTurnCreated = nextParentTurn?.created ? String(nextParentTurn.created) : undefined;
        const insertEv = db.prepare('INSERT INTO events(job,type,data,created) VALUES(?,?,?,?)');
        for (const ev of oldEvents) {
          const evTurnId = ev.data?.turnId;
          if (evTurnId) {
            const mappedTurnId = oldToNewTurnId.get(evTurnId);
            if (!mappedTurnId) continue;
            insertEv.run(forked.id, ev.type, JSON.stringify({ ...ev.data, turnId: mappedTurnId }), ev.created);
          } else {
            const includeNonTurnEvent = !nextParentTurn
              ? true
              : firstExcludedSeq !== undefined && String(ev.created || '') === nextTurnCreated
                ? ev.seq < firstExcludedSeq
                : String(ev.created || '') < (nextTurnCreated || '');
            if (includeNonTurnEvent) {
              insertEv.run(forked.id, ev.type, JSON.stringify(ev.data), ev.created);
            }
          }
        }

        noteEventsChange();
        audit(userId, 'workspace.session.fork', forked.id);
        return sessionPublic(get('workspaceSessions', forked.id)!);
      });
    } catch (err) {
      try {
        rmSync(targetDir, { recursive: true, force: true });
      } catch {}
      throw err;
    }
  } finally {
    mutatingSessions.delete(sessionId);
    triggerPump();
  }
}

export async function compactSession(
  userId: string,
  deviceId: string,
  sessionId: string,
  options: { instructions?: string; connectionId?: string; model?: string } = {}
) {
  const s = get('workspaceSessions', sessionId);
  if (!s) throw Object.assign(Error('Session not found'), { statusCode: 404 });
  access(userId, deviceId, s.projectId, true);
  if (isSessionBusy(sessionId)) {
    throw Object.assign(Error('Session is currently active. Wait for it to finish or cancel it first.'), {
      statusCode: 409
    });
  }
  mutatingSessions.add(sessionId);
  try {
    const sf = resolveWorkspaceSessionFile(s);
    if (!sf || !existsSync(sf)) throw Error('Session has no messages to compact');

    const requestedConnId = options.connectionId || s.connectionId;
    const conn =
      (requestedConnId ? usable(requestedConnId, userId, s.projectId) : undefined) ||
      all('connections').find((c) => usable(c.id, userId, s.projectId));
    if (!conn) throw Error('Choose a connected model provider available to this project');
    if (conn.provider === 'agy') throw Error('CLI providers cannot be used for compaction');

    const mr = await workspaceModelRuntime(conn.id);
    access(userId, deviceId, s.projectId, true);
    if (isCliProvider(mr, conn.provider)) throw Error('CLI providers cannot be used for compaction');
    const allowedModels = mr.getModels(conn.provider).filter((m) => isAllowedWorkspaceModel(conn, m));
    const requestedModelId = options.model || s.model || allowedModels[0]?.id;
    const candidate = requestedModelId ? mr.getModel(conn.provider, requestedModelId) : undefined;
    const model = (candidate && isAllowedWorkspaceModel(conn, candidate) ? candidate : allowedModels[0]) || undefined;
    if (!model) throw Error('Selected model is unavailable in workspace');
    recordModelContextWindow(conn.provider, model);

    const dir = join(dataDir, 'workspace-sessions', s.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const loader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: join(dir, 'isolated'),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => 'You are an expert summarizer.'
    });
    await loader.reload();
    const manager = SessionManager.open(sf);
    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 1 },
      compaction: { keepRecentTokens: 2000 }
    });
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: join(dir, 'isolated'),
      modelRuntime: mr,
      model,
      resourceLoader: loader,
      tools: [],
      sessionManager: manager,
      settingsManager
    });
    try {
      const result = await session.compact(options.instructions);
      invalidateSessionTokenCache(s.id, sf);
      event(s.id, 'compaction', {
        manual: true,
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter
      });
      audit(userId, 'workspace.session.compact', s.id);
      return {
        ok: true,
        sessionId: s.id,
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter
      };
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.includes('Nothing to compact') || msg.includes('Already compacted') || msg.includes('too small')) {
        throw Error(msg.includes('Already compacted') ? 'Session is already compacted' : 'Session is too short to compact');
      }
      throw err;
    } finally {
      session?.dispose();
    }
  } finally {
    mutatingSessions.delete(sessionId);
    triggerPump();
  }
}
