import { orchestraToolNames, projectTools } from './orchestra-mcp-registry.js';
import type { CapabilityProfile } from '../shared/capability-profile.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { redact } from './store.js';

export interface AgyToolSpec {
  name: string;
  label?: string;
  description: string;
  parameters: any;
  execute: (callId: string, args: any, signal?: AbortSignal) => Promise<any>;
}

export interface AgyTurnBridgeOptions {
  tools: AgyToolSpec[];
  externalTools?: AgyToolSpec[];
  capabilityProfile?: CapabilityProfile;
  systemPrompt?: string;
  toolGuidance?: string;
  authorize?: () => void;
  onToolStart?: (ev: { toolCallId: string; name: string; args: any }) => void;
  onToolEnd?: (ev: { toolCallId: string; name: string; result: any; isError: boolean; durationMs: number }) => void;
}

export interface AgyTurnBridge {
  dir: string;
  ipcDir: string;
  toolNames: string[];
  authorize?: () => void;
  close: () => Promise<void>;
}

const MAX_RULES_BYTES = 20_000;
const MAX_BRIDGE_BODY_BYTES = 1024 * 1024;
const runtimeBridges = new WeakMap<object, AgyTurnBridge>();

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_TURN_IMAGE_BYTES = 60 * 1024 * 1024;
const MAX_TURN_IMAGES = 24;
const imageExtensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/jpg', 'jpg'], ['image/webp', 'webp'],
  ['image/gif', 'gif'], ['image/heic', 'heic'], ['image/heif', 'heif'],
]);

function decodeImage(data: unknown) {
  if (typeof data !== 'string' || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 128) return;
  const encoded = data.replace(/^data:[^;,]+;base64,/i, '');
  if (!encoded || encoded.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(encoded)) return;
  if (encoded.includes('=') && encoded.length % 4) return;
  // Buffer accepts truncated and malformed inputs; require a canonical round trip.
  const bytes = Buffer.from(encoded, 'base64');
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return;
  if (bytes.toString('base64') !== encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')) return;
  return bytes;
}

/** Only the CLI-facing copy may contain ephemeral bridge paths. */
export function materializeAgyContextImages<T extends { messages?: any[] }>(context: T, bridgeDir: string): T {
  if (!Array.isArray(context?.messages)) return context;
  const dir = resolve(bridgeDir, 'attachments');
  let messages: any[] | undefined;
  let files: Set<string> | undefined;
  let total = 0;
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const message = context.messages[i];
    if (!Array.isArray(message?.content)) continue;
    const notes = new Map<string, { type: 'text'; text: string }>();
    for (const block of message.content) {
      if (block?.type !== 'image') continue;
      const bytes = decodeImage(block.data);
      if (!bytes) continue;
      const ext = imageExtensions.get(block.mimeType) ?? 'png';
      const hash = createHash('sha256').update(bytes).digest('hex');
      const path = join(dir, `image-${hash}.${ext}`);
      if (notes.has(path)) continue;
      // Account for files from earlier stream calls in this same turn.
      if (!files) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (!lstatSync(dir).isDirectory()) throw Error('Invalid Agy attachments directory');
        files = new Set();
        for (const name of readdirSync(dir)) {
          const existing = join(dir, name);
          const stat = lstatSync(existing);
          if (!stat.isFile()) continue;
          files.add(existing);
          total += stat.size;
        }
      }
      if (!files.has(path)) {
        if (files.size >= MAX_TURN_IMAGES || total + bytes.length > MAX_TURN_IMAGE_BYTES) continue;
        writeFileSync(path, bytes, { mode: 0o600, flag: 'wx' });
        files.add(path);
        total += bytes.length;
      }
      if (message.content.some((b: any) => b?.type === 'text' && typeof b.text === 'string' && b.text.includes(path))) continue;
      notes.set(path, { type: 'text', text: `[Attached image ${notes.size + 1}: ${path} — use read_file on this path to inspect it]` });
    }
    if (notes.size) {
      messages ??= context.messages.slice();
      messages[i] = { ...message, content: [...message.content, ...notes.values()] };
    }
  }
  return messages ? { ...context, messages } : context;
}

export function attachAgyBridge(mr: object, bridge: AgyTurnBridge) {
  runtimeBridges.set(mr, bridge);
}

export function getAgyBridge(mr: object | undefined): AgyTurnBridge | undefined {
  return mr ? runtimeBridges.get(mr) : undefined;
}

function simplifySchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(simplifySchemaNode);
  }
  if (!node || typeof node !== 'object') {
    return node;
  }
  const obj = { ...(node as Record<string, unknown>) };
  if (Array.isArray(obj.anyOf) && obj.anyOf.length > 0 && obj.anyOf.every((item: any) => item && typeof item === 'object' && item.type === 'string' && typeof item.const === 'string')) {
    const enumValues = obj.anyOf.map((item: any) => item.const);
    delete obj.anyOf;
    obj.type = 'string';
    obj.enum = enumValues;
    return obj;
  }
  for (const [k, v] of Object.entries(obj)) {
    obj[k] = simplifySchemaNode(v);
  }
  return obj;
}

export function normalizeMcpSchema(parameters: unknown): Record<string, unknown> {
  if (!parameters || typeof parameters !== 'object') {
    return { type: 'object', properties: {} };
  }
  try {
    const plain = JSON.parse(JSON.stringify(parameters)) as Record<string, unknown>;
    const simplified = simplifySchemaNode(plain) as Record<string, unknown>;
    if (!simplified || typeof simplified !== 'object') {
      return { type: 'object', properties: {} };
    }
    if (!simplified.type) simplified.type = 'object';
    if (simplified.type === 'object' && !simplified.properties) simplified.properties = {};
    return simplified;
  } catch {
    return { type: 'object', properties: {} };
  }
}

function boundUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  const sliced = buf.subarray(0, Math.max(0, maxBytes - 48)).toString('utf8');
  const lastNewline = sliced.lastIndexOf('\n');
  const clean = lastNewline > sliced.length * 0.5 ? sliced.slice(0, lastNewline) : sliced;
  return `${clean}\n\n[... truncated to fit rule limit ...]`;
}

function tokensMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BRIDGE_BODY_BYTES) {
        req.destroy();
        reject(Error('Bridge request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function buildMcpServerScript(configPath: string, toolsPath: string): string {
  return `import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import http from 'node:http';

const cfg = JSON.parse(readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const tools = JSON.parse(readFileSync(${JSON.stringify(toolsPath)}, 'utf8'));

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

function callBridge(name, args) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ name, arguments: args || {} });
    const reqOpts = cfg.socketPath
      ? { socketPath: cfg.socketPath, path: '/call', method: 'POST' }
      : { host: cfg.host || '127.0.0.1', port: cfg.port, path: '/call', method: 'POST' };
    reqOpts.headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'x-orchestra-bridge-token': cfg.token
    };
    const req = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = text ? JSON.parse(text) : {};
          if (res.statusCode && res.statusCode >= 400) {
            resolve({
              isError: true,
              content: [{ type: 'text', text: parsed.error || ('Tool bridge failed with HTTP ' + res.statusCode) }]
            });
            return;
          }
          resolve(parsed);
        } catch (err) {
          resolve({ isError: true, content: [{ type: 'text', text: String(err) }] });
        }
      });
    });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

let inFlight = 0;
let stdinClosed = false;
function maybeExit() {
  if (stdinClosed && inFlight === 0) process.exit(0);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return;
  inFlight += 1;
  try {
    if (req.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'orchestra', version: '1.0.0' }
        }
      });
      return;
    }
    if (req.method === 'ping') {
      send({ jsonrpc: '2.0', id: req.id, result: {} });
      return;
    }
    if (req.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: req.id, result: { tools } });
      return;
    }
    if (req.method === 'tools/call') {
      const params = req.params || {};
      const result = await callBridge(params.name, params.arguments || {});
      send({ jsonrpc: '2.0', id: req.id, result });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: 'Method not found: ' + req.method }
    });
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        isError: true,
        content: [{ type: 'text', text: err && err.message ? err.message : String(err) }]
      }
    });
  } finally {
    inFlight -= 1;
    maybeExit();
  }
});
rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});
`;
}

/**
 * Create an isolated per-turn MCP plugin workspace and authenticated IPC server so
 * the `agy` CLI can invoke Orchestra's exact in-process Pi tools with full authorization
 * and live tool telemetry.
 */
export async function createAgyToolBridge(options: AgyTurnBridgeOptions): Promise<AgyTurnBridge> {
  const dir = await mkdtemp(join(tmpdir(), 'o-agy-w-'));
  const ipcDir = await mkdtemp(join(tmpdir(), 'o-agy-i-'));
  await chmod(dir, 0o700);
  await chmod(ipcDir, 0o700);

  const toolsByName = new Map<string, AgyToolSpec>();
  for (const t of projectTools(options.tools, options.capabilityProfile)) {
    if (t && t.name && typeof t.execute === 'function') {
      toolsByName.set(t.name, t);
    }
  }
  if (Array.isArray(options.externalTools)) {
    for (const t of options.externalTools) {
      if (t && t.name && typeof t.execute === 'function' && !toolsByName.has(t.name) && !orchestraToolNames.has(t.name)) {
        toolsByName.set(t.name, t);
      }
    }
  }

  const mcpTools = [...toolsByName.values()].map((t) => ({
    name: t.name,
    description: t.description || t.label || t.name,
    inputSchema: normalizeMcpSchema(t.parameters)
  }));

  const bridgeToken = randomBytes(24).toString('base64url');
  const activeControllers = new Set<AbortController>();
  let closed = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const sendJson = (status: number, body: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    try {
      if (closed) {
        sendJson(503, { error: 'Bridge closed' });
        return;
      }
      if (req.method !== 'POST' || req.url !== '/call') {
        sendJson(404, { error: 'Not found' });
        return;
      }
      const headerToken = Array.isArray(req.headers['x-orchestra-bridge-token'])
        ? req.headers['x-orchestra-bridge-token'][0]
        : req.headers['x-orchestra-bridge-token'];
      if (!tokensMatch(headerToken, bridgeToken)) {
        sendJson(401, { error: 'Unauthorized bridge request' });
        return;
      }

      const payload = await readJsonBody(req);
      const toolName = typeof payload?.name === 'string' ? payload.name : '';
      const tool = toolsByName.get(toolName);
      if (!tool) {
        sendJson(404, { error: `Unknown Orchestra tool: ${toolName}` });
        return;
      }

      try {
        options.authorize?.();
      } catch (err: any) {
        sendJson(403, { error: String(redact(err?.message || String(err))) });
        return;
      }

      const args = payload?.arguments && typeof payload.arguments === 'object' ? payload.arguments : {};
      const toolCallId = `agy-${randomUUID()}`;
      const ac = new AbortController();
      activeControllers.add(ac);
      const startedAt = Date.now();

      try {
        options.onToolStart?.({ toolCallId, name: tool.name, args });
        const rawRes = await tool.execute(toolCallId, args, ac.signal);
        const durationMs = Date.now() - startedAt;
        const content = Array.isArray(rawRes?.content)
          ? rawRes.content.map((item: any) => {
              if (item?.type === 'image' && typeof item.data === 'string') {
                return { type: 'image', data: item.data, mimeType: item.mimeType || 'image/png' };
              }
              const safeText = typeof item?.text === 'string' ? redact(item.text) : JSON.stringify(redact(item ?? ''));
              return { type: 'text', text: String(safeText) };
            })
          : [{ type: 'text', text: typeof rawRes === 'string' ? String(redact(rawRes)) : JSON.stringify(redact(rawRes ?? '')) }];
        const isError = Boolean(rawRes?.isError);
        options.onToolEnd?.({ toolCallId, name: tool.name, result: rawRes, isError, durationMs });
        sendJson(200, { isError, content });
      } catch (err: any) {
        const durationMs = Date.now() - startedAt;
        const msg = String(redact(err?.message || String(err)));
        options.onToolEnd?.({ toolCallId, name: tool.name, result: { error: msg }, isError: true, durationMs });
        sendJson(200, { isError: true, content: [{ type: 'text', text: msg }] });
      } finally {
        activeControllers.delete(ac);
      }
    } catch (err: any) {
      sendJson(400, { error: String(redact(err?.message || String(err))) });
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  const candidateSocketPath = join(ipcDir, 'b.sock');
  const useUnixSocket = Buffer.byteLength(candidateSocketPath, 'utf8') < 95;
  let bridgeConfig: Record<string, unknown>;

  if (useUnixSocket) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(candidateSocketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(candidateSocketPath, 0o600).catch(() => {});
    bridgeConfig = { socketPath: candidateSocketPath, token: bridgeToken };
  } else {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as { port: number };
    bridgeConfig = { host: '127.0.0.1', port: addr.port, token: bridgeToken };
  }

  const configPath = join(ipcDir, 'bridge.json');
  const toolsPath = join(ipcDir, 'tools.json');
  const serverScriptPath = join(ipcDir, 'mcp-server.mjs');
  await writeFile(configPath, JSON.stringify(bridgeConfig), { mode: 0o600 });
  await writeFile(toolsPath, JSON.stringify(mcpTools), { mode: 0o600 });
  await writeFile(serverScriptPath, buildMcpServerScript(configPath, toolsPath), { mode: 0o700 });

  const pluginDir = join(dir, '.agents', 'plugins', 'orchestra');
  const rulesDir = join(pluginDir, 'rules');
  await mkdir(rulesDir, { recursive: true, mode: 0o700 });
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'orchestra' }), { mode: 0o600 });
  await writeFile(
    join(pluginDir, 'mcp_config.json'),
    JSON.stringify({
      mcpServers: {
        tools: {
          command: process.execPath,
          args: [serverScriptPath]
        }
      }
    }),
    { mode: 0o600 }
  );

  const ruleSections: string[] = [];
  if (mcpTools.length > 0) {
    const defaultGuidance = [
      '## Orchestra MCP Tools',
      `Orchestra tools are exposed to you via the \`orchestra_tools\` MCP server (${mcpTools.map((t) => `\`${t.name}\``).join(', ')}).`,
      'Always call these Orchestra MCP tools instead of claiming Orchestra tools are unavailable or accessing internal SQLite files directly.'
    ].join('\n');
    // Put MCP tool guidance first so large system prompts or skills cannot push it past MAX_RULES_BYTES.
    ruleSections.push(options.toolGuidance?.trim() || defaultGuidance);
  }
  if (options.systemPrompt?.trim()) {
    ruleSections.push(options.systemPrompt.trim());
  }
  if (ruleSections.length > 0) {
    await writeFile(
      join(rulesDir, 'AGENTS.md'),
      boundUtf8(ruleSections.join('\n\n'), MAX_RULES_BYTES),
      { mode: 0o600 }
    );
  }

  return {
    dir,
    ipcDir,
    toolNames: mcpTools.map((t) => t.name),
    authorize: options.authorize,
    async close() {
      if (closed) return;
      closed = true;
      for (const ac of activeControllers) ac.abort();
      activeControllers.clear();
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
      if (useUnixSocket && existsSync(candidateSocketPath)) {
        try {
          unlinkSync(candidateSocketPath);
        } catch {}
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      await rm(ipcDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
