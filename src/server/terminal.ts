import { randomUUID } from 'node:crypto';
import type http from 'node:http';
import type { FastifyInstance } from 'fastify';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { onConsoleClosed, touchConsoleLastUsed } from './consoles.js';
import { tlsCertPath } from './env.js';
import { TERMINAL_WS_PATH_RE } from './terminal-path.js';
import { onDeploymentClosed, touchDeploymentLastUsed, UUID_REGEX } from './deployments/lifecycle.js';
import { reapContainerExec } from './docker.js';
import { canOperate, get, hash, onCommittedChange, token, type Row } from './store.js';

export type TerminalTargetKind = 'console' | 'deployment';

// Terminal connections remain on the dashboard origin, never on a preview host.
export function validTerminalWebSocketOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (typeof origin !== 'string') return false;
  const configured = process.env.ORCHESTRA_BASE_URL || process.env.RELAY_BASE_URL;
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin) return false;
    if (configured) return parsed.origin === new URL(configured).origin;
    const host = req.headers.host || '';
    if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host)) return false;
    const scheme = tlsCertPath() ? 'https:' : 'http:';
    return parsed.origin === new URL(`${scheme}//${host}`).origin;
  } catch {
    return false;
  }
}

const TICKET_TTL_MS = 60_000;
const AUTH_TIMEOUT_MS = 5_000;
const RECHECK_INTERVAL_MS = 10_000;
const MAX_PENDING_TICKETS = 4096;
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;

type TerminalTicket = {
  targetKind: TerminalTargetKind;
  targetId: string;
  userId: string;
  deviceId: string;
  expiresAt: number;
};

type ActiveTerminalSession = {
  targetKind: TerminalTargetKind;
  targetId: string;
  userId: string;
  deviceId: string;
  close: (message?: string, closeCode?: number) => Promise<void>;
};

const pendingTickets = new Map<string, TerminalTicket>();
const activeSessions = new Set<ActiveTerminalSession>();

function pruneExpiredTickets(now = Date.now()): void {
  for (const [digest, entry] of pendingTickets) {
    if (entry.expiresAt <= now) {
      pendingTickets.delete(digest);
    }
  }
}

export function issueTerminalTicket(params: {
  targetKind: TerminalTargetKind;
  targetId: string;
  userId: string;
  deviceId: string;
}): { ticket: string; expiresAt: number } {
  const now = Date.now();
  pruneExpiredTickets(now);
  while (pendingTickets.size >= MAX_PENDING_TICKETS) {
    const oldest = pendingTickets.keys().next().value;
    if (oldest === undefined) break;
    pendingTickets.delete(oldest);
  }
  const rawTicket = token();
  const expiresAt = now + TICKET_TTL_MS;
  pendingTickets.set(hash(rawTicket), {
    targetKind: params.targetKind,
    targetId: params.targetId,
    userId: params.userId,
    deviceId: params.deviceId,
    expiresAt
  });
  return { ticket: rawTicket, expiresAt };
}

export function revokeTerminalTicketsForTarget(targetKind: TerminalTargetKind, targetId: string): void {
  for (const [digest, entry] of pendingTickets) {
    if (entry.targetKind === targetKind && entry.targetId === targetId) {
      pendingTickets.delete(digest);
    }
  }
}

export function closeTerminalSessionsForTarget(targetKind: TerminalTargetKind, targetId: string, reason = 'Target stopped'): void {
  revokeTerminalTicketsForTarget(targetKind, targetId);
  for (const session of [...activeSessions]) {
    if (session.targetKind === targetKind && session.targetId === targetId) {
      void session.close(reason, 4003);
    }
  }
}

onConsoleClosed((id) => closeTerminalSessionsForTarget('console', id, 'Console stopped'));
onDeploymentClosed((id) => closeTerminalSessionsForTarget('deployment', id, 'Deployment stopped'));

function clampDim(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function rawDataToBuffer(data: RawData): Buffer {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function storeKindFor(targetKind: TerminalTargetKind): 'consoles' | 'deployments' {
  return targetKind === 'console' ? 'consoles' : 'deployments';
}

function touchTargetLastUsed(targetKind: TerminalTargetKind, target: Row): void {
  if (targetKind === 'console') touchConsoleLastUsed(target);
  else touchDeploymentLastUsed(target);
}

function consumeTerminalTicket(rawTicket: string, targetKind: TerminalTargetKind, targetId: string) {
  if (!rawTicket) {
    return { ok: false as const, message: 'Missing terminal ticket' };
  }
  const digest = hash(rawTicket);
  const entry = pendingTickets.get(digest);
  // Strictly single-use even if subsequent validation fails.
  pendingTickets.delete(digest);
  if (!entry || entry.expiresAt <= Date.now()) {
    return { ok: false as const, message: 'Terminal ticket expired or invalid' };
  }
  if (entry.targetKind !== targetKind || entry.targetId !== targetId) {
    return { ok: false as const, message: 'Terminal ticket does not match target' };
  }
  const user = get('users', entry.userId);
  const device = get('devices', entry.deviceId);
  if (!user || user.disabled || !device || device.userId !== user.id) {
    return { ok: false as const, message: 'Session revoked' };
  }
  const target = get(storeKindFor(targetKind), targetId);
  if (!target) {
    return { ok: false as const, message: `${targetKind === 'console' ? 'Console' : 'Deployment'} not found` };
  }
  if (!target.projectId || !get('projects', target.projectId) || !canOperate(user, target.projectId)) {
    return { ok: false as const, message: 'Project access denied' };
  }
  if (target.status !== 'running' || !target.name) {
    return { ok: false as const, message: `${targetKind === 'console' ? 'Console' : 'Deployment'} is not running` };
  }
  return { ok: true as const, user, device, target };
}

function rejectUpgrade(socket: any, statusCode: number, statusText: string, message: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${message}\n`
    );
  } catch {}
  try {
    socket.destroy();
  } catch {}
}

export function registerTerminalServer(app: FastifyInstance): void {
  if (!app.server) return;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES
  });
  const pendingReaps = new Set<Promise<void>>();

  const trackReap = (promise: Promise<void>) => {
    pendingReaps.add(promise);
    void promise.finally(() => pendingReaps.delete(promise));
  };

  const handleConnection = (ws: WebSocket, targetKind: TerminalTargetKind, targetId: string) => {
    let authenticated = false;
    let cleanedUp = false;
    let readySent = false;
    const pendingEarlyOutput: Buffer[] = [];

    let userId = '';
    let deviceId = '';
    let containerName = '';
    let execId = '';
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    let recheckTimer: ReturnType<typeof setInterval> | undefined;
    let cleanupPromise: Promise<void> | undefined;

    const sendJson = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(payload), { binary: false });
        } catch {}
      }
    };

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      cleanedUp = true;
      clearTimeout(authTimer);
      if (recheckTimer) {
        clearInterval(recheckTimer);
        recheckTimer = undefined;
      }
      activeSessions.delete(sessionHandle);
      try {
        proc?.terminal?.close();
      } catch {}
      try {
        proc?.kill('SIGKILL');
      } catch {}
      if (containerName && execId) {
        const p = reapContainerExec(containerName, execId).catch(() => {});
        trackReap(p);
        cleanupPromise = p;
      } else {
        cleanupPromise = Promise.resolve();
      }
      return cleanupPromise;
    };

    const failAndClose = async (message?: string, closeCode = 4003) => {
      if (cleanedUp) return;
      if (message) sendJson({ type: 'error', message });
      await cleanup();
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(closeCode, message ? message.slice(0, 120) : undefined);
        }
      } catch {}
    };

    const sessionHandle: ActiveTerminalSession = {
      targetKind,
      targetId,
      get userId() {
        return userId;
      },
      get deviceId() {
        return deviceId;
      },
      close: (msg, code) => failAndClose(msg, code)
    };

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        void failAndClose('Authentication timeout', 4001);
      }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();

    const checkLiveAccess = (): Row | undefined => {
      if (!authenticated) return undefined;
      const user = get('users', userId);
      const device = get('devices', deviceId);
      if (!user || user.disabled || !device || device.userId !== user.id) return undefined;
      const target = get(storeKindFor(targetKind), targetId);
      if (
        !target ||
        !target.projectId ||
        !get('projects', target.projectId) ||
        !canOperate(user, target.projectId) ||
        target.status !== 'running' ||
        target.name !== containerName
      ) {
        return undefined;
      }
      return target;
    };

    ws.on('message', (raw, isBinary) => {
      if (cleanedUp) return;

      if (!authenticated) {
        if (isBinary) {
          void failAndClose('Expected auth message', 4002);
          return;
        }
        let msg: any;
        try {
          msg = JSON.parse(rawDataToString(raw));
        } catch {
          void failAndClose('Invalid auth message', 4002);
          return;
        }
        if (!msg || typeof msg !== 'object' || msg.type !== 'auth' || typeof msg.ticket !== 'string') {
          void failAndClose('Expected auth message', 4002);
          return;
        }
        clearTimeout(authTimer);
        const authResult = consumeTerminalTicket(msg.ticket, targetKind, targetId);
        if (!authResult.ok) {
          void failAndClose(authResult.message, 4003);
          return;
        }

        authenticated = true;
        userId = authResult.user.id;
        deviceId = authResult.device.id;
        containerName = authResult.target.name;
        touchTargetLastUsed(targetKind, authResult.target);

        const cols = clampDim(msg.cols, 20, 400, 80);
        const rows = clampDim(msg.rows, 5, 200, 24);
        execId = randomUUID();
        activeSessions.add(sessionHandle);

        const dockerExe = Bun.which('docker', { PATH: process.env.PATH }) || 'docker';
        try {
          proc = Bun.spawn(
            [
              dockerExe,
              'exec',
              '-it',
              '--env',
              `ORCHESTRA_EXEC_ID=${execId}`,
              '--env',
              'TERM=xterm-256color',
              '-w',
              '/workspace',
              containerName,
              'sh',
              '-lc',
              'if command -v bash >/dev/null 2>&1; then exec bash -i; else exec sh -i; fi'
            ],
            {
              env: { ...process.env },
              terminal: {
                cols,
                rows,
                data(_term, data) {
                  if (cleanedUp) return;
                  const copy = Buffer.from(data);
                  if (!readySent) {
                    pendingEarlyOutput.push(copy);
                    return;
                  }
                  if (ws.readyState === WebSocket.OPEN) {
                    try {
                      ws.send(copy, { binary: true });
                    } catch {}
                  }
                }
              }
            }
          );
        } catch (err) {
          void failAndClose(err instanceof Error ? err.message : 'Failed to start terminal', 1011);
          return;
        }

        sendJson({ type: 'ready', cols, rows });
        readySent = true;
        for (const chunk of pendingEarlyOutput.splice(0)) {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(chunk, { binary: true });
            } catch {}
          }
        }

        recheckTimer = setInterval(() => {
          if (cleanedUp) return;
          const liveTarget = checkLiveAccess();
          if (!liveTarget) {
            void failAndClose('Terminal session no longer authorized', 4003);
            return;
          }
          touchTargetLastUsed(targetKind, liveTarget);
        }, RECHECK_INTERVAL_MS);
        recheckTimer.unref?.();

        void proc.exited.then(
          async (code) => {
            if (cleanedUp) return;
            sendJson({ type: 'exit', code });
            await cleanup();
            try {
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(1000);
              }
            } catch {}
          },
          (err) => {
            if (cleanedUp) return;
            void failAndClose(err instanceof Error ? err.message : String(err), 1011);
          }
        );
        return;
      }

      if (isBinary) {
        try {
          proc?.terminal?.write(rawDataToBuffer(raw));
        } catch {}
        const target = get(storeKindFor(targetKind), targetId);
        if (target) touchTargetLastUsed(targetKind, target);
        return;
      }

      let msg: any;
      try {
        msg = JSON.parse(rawDataToString(raw));
      } catch {
        sendJson({ type: 'error', message: 'Invalid JSON frame' });
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'input') {
        if (typeof msg.data === 'string' && msg.data.length > 0) {
          try {
            proc?.terminal?.write(msg.data);
          } catch {}
          const target = get(storeKindFor(targetKind), targetId);
          if (target) touchTargetLastUsed(targetKind, target);
        }
      } else if (msg.type === 'resize') {
        const nextCols = clampDim(msg.cols, 20, 400, 80);
        const nextRows = clampDim(msg.rows, 5, 200, 24);
        try {
          proc?.terminal?.resize(nextCols, nextRows);
        } catch {}
        const target = get(storeKindFor(targetKind), targetId);
        if (target) touchTargetLastUsed(targetKind, target);
      } else if (msg.type === 'ping') {
        const target = get(storeKindFor(targetKind), targetId);
        if (target) touchTargetLastUsed(targetKind, target);
      }
    });

    ws.on('close', () => {
      void cleanup();
    });
    ws.on('error', () => {
      void cleanup();
    });
  };

  app.server.on('upgrade', (req: http.IncomingMessage, socket: any, head: Buffer) => {
    const rawUrl = req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const search = qIdx === -1 ? '' : rawUrl.slice(qIdx + 1);

    const match = pathname.match(TERMINAL_WS_PATH_RE);
    if (!match) return;

    const kindSegment = match[1];
    const targetId = match[2];
    const targetKind: TerminalTargetKind = kindSegment === 'consoles' ? 'console' : 'deployment';

    if (search) {
      const params = new URLSearchParams(search);
      if (params.has('token') || params.has('ticket')) {
        rejectUpgrade(socket, 400, 'Bad Request', 'Query authentication is not allowed');
        return;
      }
    }

    if (!UUID_REGEX.test(targetId)) {
      rejectUpgrade(socket, 400, 'Bad Request', 'Invalid terminal target ID');
      return;
    }

    if (!validTerminalWebSocketOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden', 'Invalid WebSocket origin');
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      handleConnection(ws, targetKind, targetId);
    });
  });

  const offChange = onCommittedChange((ev) => {
    if (!ev || !activeSessions.size) return;
    if (!['users', 'devices', 'projects', 'consoles', 'deployments'].includes(ev.kind)) return;
    for (const session of [...activeSessions]) {
      const user = get('users', session.userId);
      const device = get('devices', session.deviceId);
      const target = get(storeKindFor(session.targetKind), session.targetId);
      const authorized = Boolean(
        user &&
          !user.disabled &&
          device &&
          device.userId === user.id &&
          target &&
          target.projectId &&
          get('projects', target.projectId) &&
          canOperate(user, target.projectId) &&
          target.status === 'running' &&
          target.name
      );
      if (!authorized) {
        void session.close('Terminal session no longer authorized', 4003);
      }
    }
  });

  app.addHook('onClose', async () => {
    offChange();
    pendingTickets.clear();
    await Promise.allSettled([...activeSessions].map((s) => s.close('Server shutting down', 1001)));
    await Promise.allSettled([...pendingReaps]);
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
}
