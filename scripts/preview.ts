import index from '../index.html';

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
  development: process.env.NODE_ENV !== 'production' ? { hmr: true, console: true } : false,
  routes: {
    '/api': proxyApi,
    '/api/*': proxyApi,
    '/*': index
  }
});

console.log(`Orchestra preview server listening on ${server.url}`);
