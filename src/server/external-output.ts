import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { collectSecrets, dataDir, eventBus, put, redact, type Row } from './store.js';
import { expandSecretVariants } from './store/redact.js';

const tailLimit = 256 * 1024;
const diskLimit = 4 * 1024 * 1024;
const file = (id: string) => join(dataDir, 'external-runs', id, 'output.log');

export function readOutput(op: Row): string {
  try {
    return readFileSync(file(op.id), 'utf8');
  } catch {
    return op.log || '';
  }
}

function tail(bytes: Buffer, limit: number) {
  let start = Math.max(0, bytes.length - limit);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

export function logFields(text: string, logLength = Buffer.byteLength(text)) {
  const log = tail(Buffer.from(text), tailLimit).toString();
  const last =
    log
      .trimEnd()
      .split(/[\r\n]/)
      .at(-1) || '';
  const lastOutputLine = last.slice(-400).replace(/^[\uDC00-\uDFFF]/, '');
  return { log, logLength, lastOutputLine, truncated: logLength > tailLimit };
}

export function safeResult(value: unknown) {
  const result = redact(value);
  const json = JSON.stringify(result);
  if (!json || Buffer.byteLength(json) <= tailLimit) return result;
  return { truncated: true, preview: tail(Buffer.from(json), 32000).toString() };
}

export function emitExternal(id: string, event: object) {
  eventBus.emit(`external-op:${id}`, event);
}

// Keep only suffixes that can still become a secret. A newline or timer alone
// isn't a safe boundary (credentials can include newlines and escaped bytes).
function safeBoundary(text: string, patterns: string[]) {
  let end = text.length;
  for (const pattern of patterns) {
    let i = text.indexOf(pattern[0], Math.max(0, text.length - pattern.length + 1));
    while (i >= 0 && i < end) {
      if (pattern.startsWith(text.slice(i))) {
        end = i;
        break;
      }
      i = text.indexOf(pattern[0], i + 1);
    }
  }
  // A full match starting before a possible prefix takes precedence (e.g.
  // repeated characters). Consume it together rather than splitting the match.
  if (end < text.length) {
    for (const pattern of patterns) {
      const i = text.indexOf(pattern, Math.max(0, end - pattern.length + 1));
      if (i >= 0 && i < end) end = i + pattern.length;
    }
  }
  return end;
}

export class ExternalOutput {
  private streams = {
    stdout: { decoder: new StringDecoder(), pending: '' },
    stderr: { decoder: new StringDecoder(), pending: '' }
  };
  private bytes = 0;
  private total = 0;
  private synced = 0;
  private dirty = false;
  private recent = '';
  private legacy = '';
  private legacyOverflow = false;

  constructor(private id: string) {
    writeFileSync(file(id), '', { flag: 'wx', mode: 0o600 });
  }

  add(stream: 'stdout' | 'stderr', chunk: Buffer) {
    const state = this.streams[stream];
    const text = state.decoder.write(chunk);
    if (stream === 'stdout' && !this.legacyOverflow) {
      this.legacy += text;
      if (this.legacy.length > tailLimit) {
        this.legacyOverflow = true;
        this.legacy = '';
      }
    }
    state.pending += text;
    if (state.pending.length >= 65536 || text.includes('\n')) this.flush(stream, false);
  }

  legacyResult() {
    try {
      return safeResult(JSON.parse(this.legacy));
    } catch {
      return undefined;
    }
  }

  private flush(stream: 'stdout' | 'stderr', final: boolean) {
    const state = this.streams[stream];
    if (final) state.pending += state.decoder.end();
    if (!state.pending) return;
    const end = final ? state.pending.length : safeBoundary(state.pending, expandSecretVariants(collectSecrets(), true));
    if (!end) return;
    const chunk: string = redact(state.pending.slice(0, end));
    state.pending = state.pending.slice(end);
    const size = Buffer.byteLength(chunk);
    if (this.bytes + size > diskLimit) {
      // Compact in batches so every subsequent small append needn't rewrite 4 MiB.
      const retained = tail(Buffer.concat([readFileSync(file(this.id)), Buffer.from(chunk)]), diskLimit - tailLimit);
      writeFileSync(file(this.id), retained);
      this.bytes = retained.length;
    } else {
      appendFileSync(file(this.id), chunk);
      this.bytes += size;
    }
    this.dirty = true;
    this.total += size;
    this.recent += chunk;
    if (this.recent.length > tailLimit * 2) this.recent = this.recent.slice(-tailLimit);
    emitExternal(this.id, { type: 'chunk', stream, chunk });
  }

  tick(final = false) {
    this.flush('stdout', final);
    this.flush('stderr', final);
    if (final || (this.dirty && Date.now() - this.synced >= 350)) {
      const fields = logFields(this.recent, this.total);
      this.recent = fields.log;
      this.dirty = false;
      if (!final) put('externalOperations', { id: this.id, ...fields });
      this.synced = Date.now();
      return fields;
    }
  }
}
