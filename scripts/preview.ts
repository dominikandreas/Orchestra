import { existsSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';

function parseArgs(argv: string[]) {
  let host = process.env.HOST || '0.0.0.0';
  let port = Number(process.env.PORT || '5173');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      host = arg.slice('--host='.length);
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      port = Number(arg.slice('--port='.length));
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }

  return { host, port };
}

const MIME_TYPES: Record<string, string> = {
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

const rootDir = resolve(import.meta.dir, '..');
const publicDir = resolve(rootDir, 'public');
const indexHtmlPath = resolve(rootDir, 'index.html');

function tryServePublic(pathname: string): Response | null {
  if (!existsSync(publicDir)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relPath = decoded.replace(/^\/+/, '');
  if (!relPath) return null;

  const candidate = resolve(publicDir, relPath);
  if (candidate !== publicDir && !candidate.startsWith(publicDir + sep)) return null;
  if (!existsSync(candidate)) return null;
  try {
    if (!statSync(candidate).isFile()) return null;
  } catch {
    return null;
  }

  const headers = new Headers();
  const ext = extname(candidate).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (contentType) headers.set('Content-Type', contentType);

  if (relPath === 'sw.js') {
    headers.set('Content-Type', 'application/javascript; charset=utf-8');
    headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else if (relPath === 'manifest.webmanifest') {
    headers.set('Content-Type', 'application/manifest+json; charset=utf-8');
    headers.set('Cache-Control', 'no-cache');
  }

  return new Response(Bun.file(candidate), { headers });
}

const buildResult = await Bun.build({
  entrypoints: [indexHtmlPath],
  publicPath: '/',
  splitting: true,
  minify: process.env.NODE_ENV === 'production',
  external: ['/*.webmanifest', '/*.svg', '/*.png']
});

if (!buildResult.success) {
  const details = buildResult.logs.map((l) => String(l)).join('\n');
  throw new Error(`Failed to build preview assets:\n${details}`);
}

const builtAssets = new Map<string, { body: ArrayBuffer; contentType: string }>();
for (const output of buildResult.outputs) {
  const cleanPath = '/' + output.path.replace(/^\.?\//, '');
  const ext = extname(cleanPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || output.type || 'application/octet-stream';
  builtAssets.set(cleanPath, {
    body: await output.arrayBuffer(),
    contentType
  });
}

const indexAsset = builtAssets.get('/index.html');
if (!indexAsset) {
  throw new Error('Preview build did not emit /index.html');
}

const { host, port } = parseArgs(process.argv.slice(2));
const apiBaseUrl = process.env.ORCHESTRA_API_URL || 'http://127.0.0.1:4310';

async function proxyApi(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const targetUrl = new URL(`${url.pathname}${url.search}`, apiBaseUrl);

  const headers = new Headers(req.headers);
  headers.delete('host');

  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: 'manual'
  };

  if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) {
    init.body = req.body;
  }

  try {
    const upstream = await fetch(targetUrl, init);
    const responseHeaders = new Headers(upstream.headers);
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json(
      { error: `API proxy error: ${message}` },
      { status: 502 }
    );
  }
}

const server = Bun.serve({
  hostname: host,
  port,
  idleTimeout: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      return proxyApi(req);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const publicResponse = tryServePublic(url.pathname);
      if (publicResponse) return publicResponse;

      const built = builtAssets.get(url.pathname);
      if (built) {
        const headers: Record<string, string> = { 'Content-Type': built.contentType };
        if (url.pathname === '/index.html') headers['Cache-Control'] = 'no-cache';
        return new Response(built.body, { headers });
      }
    }

    return new Response(indexAsset.body, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      }
    });
  }
});

console.log(`Orchestra preview server listening on ${server.url}`);
