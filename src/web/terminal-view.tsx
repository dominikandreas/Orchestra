import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RotateCw, Terminal as TerminalIcon, Trash2 } from 'lucide-react';
import { Terminal, type IDisposable } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { api, cx } from './lib';
import { ErrorNote } from './ui';

export type TerminalTargetKind = 'console' | 'deployment';

export type TerminalConnectionStatus = 'connecting' | 'connected' | 'exited' | 'disconnected';

export interface TerminalViewProps {
  targetKind: TerminalTargetKind;
  targetId: string;
  targetStatus?: string;
  onExit?: (code: number) => void;
}

const MIN_COLS = 20;
const MAX_COLS = 400;
const MIN_ROWS = 5;
const MAX_ROWS = 200;
const MAX_INPUT_FRAME_BYTES = 16 * 1024;
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const textEncoder = new TextEncoder();

export function clampTerminalDims(cols?: number, rows?: number): { cols: number; rows: number } {
  const safeCols = Number.isFinite(cols) ? Math.trunc(cols as number) : 80;
  const safeRows = Number.isFinite(rows) ? Math.trunc(rows as number) : 24;
  return {
    cols: Math.min(MAX_COLS, Math.max(MIN_COLS, safeCols || 80)),
    rows: Math.min(MAX_ROWS, Math.max(MIN_ROWS, safeRows || 24))
  };
}

function inputFrameByteLength(data: string): number {
  return textEncoder.encode(JSON.stringify({ type: 'input', data })).length;
}

/**
 * Split large pastes into UTF-16-safe chunks whose serialized `{ type: 'input', data }`
 * JSON frames stay within 16 KiB (safely below the server's 64 KiB WebSocket maxPayload).
 */
export function chunkTerminalInput(data: string, maxFrameBytes = MAX_INPUT_FRAME_BYTES): string[] {
  if (!data) return [];
  const chunks: string[] = [];
  let offset = 0;
  const charUpperBound = Math.max(1, maxFrameBytes - 32);

  while (offset < data.length) {
    let end = Math.min(data.length, offset + charUpperBound);
    // Avoid splitting a UTF-16 surrogate pair at the chunk boundary.
    if (end < data.length) {
      const lastCode = data.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && end - 1 > offset) {
        end -= 1;
      }
    }

    let slice = data.slice(offset, end);
    if (inputFrameByteLength(slice) > maxFrameBytes) {
      let lo = 1;
      let hi = slice.length;
      let best = 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        let candEnd = offset + mid;
        if (candEnd < data.length) {
          const c = data.charCodeAt(candEnd - 1);
          if (c >= 0xd800 && c <= 0xdbff && candEnd - 1 > offset) {
            candEnd -= 1;
          }
        }
        const cand = data.slice(offset, Math.max(offset + 1, candEnd));
        if (inputFrameByteLength(cand) <= maxFrameBytes) {
          best = cand.length;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      slice = data.slice(offset, offset + best);
    }

    chunks.push(slice);
    offset += slice.length;
  }

  return chunks;
}

export function buildTerminalWsUrl(wsPath: string): string {
  const cleanPath = (wsPath || '/').split(/[?#]/)[0];
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${normalizedPath}`;
}

export function TerminalView({ targetKind, targetId, targetStatus, onExit }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const lastSentDimsRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const isTargetRunning = !targetStatus || targetStatus === 'running';
  const [status, setStatus] = useState<TerminalConnectionStatus>(isTargetRunning ? 'connecting' : 'disconnected');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 80, rows: 24 });
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const fitAndMeasure = useCallback(() => {
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!term) return lastSentDimsRef.current;
    try {
      fitAddon?.fit();
    } catch {}
    const next = clampTerminalDims(term.cols, term.rows);
    setDims(next);
    return next;
  }, []);

  const syncResize = useCallback(() => {
    const next = fitAndMeasure();
    const ws = wsRef.current;
    if (
      ws &&
      ws.readyState === WS_OPEN &&
      readyRef.current &&
      (next.cols !== lastSentDimsRef.current.cols || next.rows !== lastSentDimsRef.current.rows)
    ) {
      lastSentDimsRef.current = next;
      try {
        ws.send(JSON.stringify({ type: 'resize', cols: next.cols, rows: next.rows }));
      } catch {}
    }
  }, [fitAndMeasure]);

  // Initialize and dispose xterm.js + FitAddon + ResizeObserver per target.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, monospace",
      scrollback: 5000,
      theme: {
        background: '#090b10',
        foreground: '#d7deea',
        cursor: '#eef1f6'
      }
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    container.innerHTML = '';
    term.open(container);
    termRef.current = term;
    fitRef.current = fitAddon;

    const initialDims = fitAndMeasure();
    lastSentDimsRef.current = initialDims;

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        syncResize();
      });
      observer.observe(container);
    }
    const onWinResize = () => syncResize();
    window.addEventListener('resize', onWinResize);

    return () => {
      window.removeEventListener('resize', onWinResize);
      observer?.disconnect();
      termRef.current = null;
      fitRef.current = null;
      try {
        term.dispose();
      } catch {}
    };
  }, [targetKind, targetId, fitAndMeasure, syncResize]);

  // Manage single-use ticket fetch and WebSocket PTY lifecycle.
  useEffect(() => {
    readyRef.current = false;

    if (!isTargetRunning) {
      if (wsRef.current) {
        try {
          wsRef.current.close(1000);
        } catch {}
        wsRef.current = null;
      }
      setStatus((prev) => (prev === 'exited' ? prev : 'disconnected'));
      setError((prev) =>
        prev || `${targetKind === 'console' ? 'Console' : 'Deployment'} is not running.`
      );
      return;
    }

    let disposed = false;
    let exitedCleanly = false;
    let activeWs: WebSocket | null = null;
    let dataDisposable: IDisposable | undefined;

    setStatus('connecting');
    setExitCode(null);
    setError('');

    void (async () => {
      try {
        const ticketEndpoint =
          targetKind === 'console'
            ? `/consoles/${encodeURIComponent(targetId)}/terminal-ticket`
            : `/deployments/${encodeURIComponent(targetId)}/terminal-ticket`;
        const ticketRes = await api(ticketEndpoint, 'POST', {});
        if (disposed) return;

        if (!ticketRes || typeof ticketRes.ticket !== 'string' || !ticketRes.ticket) {
          throw Error('Failed to acquire terminal ticket');
        }

        const defaultWsPath =
          targetKind === 'console'
            ? `/api/consoles/${encodeURIComponent(targetId)}/terminal`
            : `/api/deployments/${encodeURIComponent(targetId)}/terminal`;
        const wsPath =
          typeof ticketRes.wsPath === 'string' && ticketRes.wsPath.startsWith('/')
            ? ticketRes.wsPath
            : defaultWsPath;
        const wsUrl = buildTerminalWsUrl(wsPath);

        const WsCtor = globalThis.WebSocket || (typeof window !== 'undefined' ? window.WebSocket : undefined as any);
        const ws = new WsCtor(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs = ws;
        wsRef.current = ws;

        const term = termRef.current;
        if (term) {
          dataDisposable = term.onData((data: string) => {
            if (disposed || !readyRef.current || ws.readyState !== WS_OPEN) return;
            for (const chunk of chunkTerminalInput(data)) {
              try {
                ws.send(JSON.stringify({ type: 'input', data: chunk }));
              } catch {}
            }
          });
        }

        ws.onopen = () => {
          if (disposed) {
            try {
              ws.close(1000);
            } catch {}
            return;
          }
          const currentDims = fitAndMeasure();
          lastSentDimsRef.current = currentDims;
          try {
            ws.send(
              JSON.stringify({
                type: 'auth',
                ticket: ticketRes.ticket,
                cols: currentDims.cols,
                rows: currentDims.rows
              })
            );
          } catch {}
        };

        ws.onmessage = (event: MessageEvent) => {
          if (disposed) return;
          const t = termRef.current;
          if (typeof event.data === 'string') {
            let msg: any;
            try {
              msg = JSON.parse(event.data);
            } catch {
              return;
            }
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'ready') {
              readyRef.current = true;
              setStatus('connected');
              setError('');
              const fitted = fitAndMeasure();
              lastSentDimsRef.current = fitted;
              if (
                (typeof msg.cols === 'number' && fitted.cols !== msg.cols) ||
                (typeof msg.rows === 'number' && fitted.rows !== msg.rows)
              ) {
                try {
                  ws.send(JSON.stringify({ type: 'resize', cols: fitted.cols, rows: fitted.rows }));
                } catch {}
              }
              try {
                t?.focus();
              } catch {}
            } else if (msg.type === 'exit') {
              const code = typeof msg.code === 'number' ? msg.code : 0;
              exitedCleanly = true;
              readyRef.current = false;
              setExitCode(code);
              setStatus('exited');
              try {
                t?.write(`\r\n\x1b[2m[Process exited with code ${code}]\x1b[0m\r\n`);
              } catch {}
              onExitRef.current?.(code);
            } else if (msg.type === 'error') {
              setError(typeof msg.message === 'string' ? msg.message : 'Terminal error');
            }
            return;
          }

          if (!t) return;
          if (event.data instanceof ArrayBuffer) {
            t.write(new Uint8Array(event.data));
          } else if (ArrayBuffer.isView(event.data)) {
            t.write(
              new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
            );
          } else if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
            void event.data.arrayBuffer().then((buf) => {
              if (!disposed) termRef.current?.write(new Uint8Array(buf));
            });
          }
        };

        ws.onerror = () => {
          if (disposed || exitedCleanly) return;
          setError((prev) => prev || 'Terminal WebSocket connection failed');
        };

        ws.onclose = (event: CloseEvent) => {
          readyRef.current = false;
          if (wsRef.current === ws) wsRef.current = null;
          if (disposed || exitedCleanly) return;
          setStatus('disconnected');
          if (event?.reason && event.code >= 4000) {
            setError((prev) => prev || event.reason);
          }
        };
      } catch (err) {
        if (disposed) return;
        readyRef.current = false;
        setStatus('disconnected');
        setError((err as Error).message || 'Failed to connect terminal');
      }
    })();

    return () => {
      disposed = true;
      readyRef.current = false;
      dataDisposable?.dispose();
      if (activeWs) {
        try {
          if (
            activeWs.readyState === WS_OPEN ||
            activeWs.readyState === WS_CONNECTING
          ) {
            activeWs.close(1000);
          }
        } catch {}
        if (wsRef.current === activeWs) wsRef.current = null;
      }
    };
  }, [targetKind, targetId, isTargetRunning, reconnectSeq, fitAndMeasure]);

  const sendCtrlC = () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WS_OPEN || !readyRef.current) return;
    try {
      ws.send(JSON.stringify({ type: 'input', data: '\x03' }));
      termRef.current?.focus();
    } catch {}
  };

  const clearTerminal = () => {
    try {
      termRef.current?.clear();
      termRef.current?.focus();
    } catch {}
  };

  const reconnect = () => {
    setReconnectSeq((n) => n + 1);
  };

  const statusToneClass =
    status === 'connected'
      ? 'tone-ok'
      : status === 'connecting'
        ? 'tone-live'
        : status === 'exited'
          ? 'tone-warn'
          : 'tone-bad';

  const statusTextLabel =
    status === 'connecting'
      ? 'Connecting…'
      : status === 'connected'
        ? 'Connected'
        : status === 'exited'
          ? `Exited (code ${exitCode ?? 0})`
          : 'Disconnected';

  return (
    <div className="terminal-view">
      <div className="terminal-toolbar">
        <div className="terminal-toolbar-left">
          <span className={cx('status', statusToneClass)} data-terminal-status={status}>
            <i className={cx('dot', statusToneClass, status === 'connecting' && 'pulse')} />
            {statusTextLabel}
          </span>
          <span className="muted-meta terminal-dims">
            {dims.cols}×{dims.rows}
          </span>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="btn btn-sm"
            disabled={status !== 'connected'}
            title="Send interrupt (Ctrl-C)"
            onClick={sendCtrlC}
          >
            <TerminalIcon size={12} />
            <span>Ctrl-C</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            title="Clear terminal buffer"
            onClick={clearTerminal}
          >
            <Trash2 size={12} />
            <span>Clear</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!isTargetRunning}
            title="Reconnect terminal session"
            onClick={reconnect}
          >
            <RotateCw size={12} className={status === 'connecting' ? 'spin' : ''} />
            <span>Reconnect</span>
          </button>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      <div
        ref={containerRef}
        className="terminal-xterm-host"
        onClick={() => {
          try {
            termRef.current?.focus();
          } catch {}
        }}
      />
    </div>
  );
}
