import http from 'node:http';

export type OpenAISseSendFn = (
  delta: Record<string, any>,
  finishReason?: string | null,
  extra?: Record<string, any>
) => void;

export interface OpenAISseContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  body: any;
  rawBody: string;
  send: OpenAISseSendFn;
  sendToolCall: (id: string, name: string, args: unknown, finish?: boolean) => void;
  sendText: (content: string, finish?: boolean) => void;
  done: () => void;
  hold: () => void;
}

export type OpenAISseHandler = (ctx: OpenAISseContext) => void | Promise<void>;

export interface OpenAISseMockOptions {
  id?: string;
  model?: string;
  host?: string;
}

export interface OpenAISseMock {
  server: http.Server;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

/**
 * Start a local HTTP server speaking the OpenAI Chat Completions SSE chunk format.
 * Headers are written lazily on first chunk/done so handlers can also hold sockets or send custom responses.
 */
export async function startOpenAISseMock(
  handler: OpenAISseHandler,
  options: OpenAISseMockOptions = {}
): Promise<OpenAISseMock> {
  const host = options.host ?? '127.0.0.1';
  const defaultId = options.id ?? 'fixture-completion';
  const defaultModel = options.model ?? 'fixture';

  const server = http.createServer(async (req, res) => {
    let rawBody = '';
    for await (const chunk of req) rawBody += chunk;
    let body: any = null;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }

    let held = false;
    const ensureHeaders = () => {
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      }
    };

    const send: OpenAISseSendFn = (delta, finishReason = null, extra = {}) => {
      ensureHeaders();
      const payload = {
        id: defaultId,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model: defaultModel,
        ...extra,
        choices: [{ index: 0, delta, finish_reason: finishReason }]
      };
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const sendToolCall = (id: string, name: string, args: unknown, finish = true) => {
      send({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id,
            type: 'function',
            function: {
              name,
              arguments: typeof args === 'string' ? args : JSON.stringify(args)
            }
          }
        ]
      });
      if (finish) send({}, 'tool_calls');
    };

    const sendText = (content: string, finish = true) => {
      send({ role: 'assistant', content });
      if (finish) send({}, 'stop');
    };

    const done = () => {
      if (res.writableEnded) return;
      ensureHeaders();
      res.end('data: [DONE]\n\n');
    };

    const hold = () => {
      held = true;
    };

    try {
      await handler({ req, res, body, rawBody, send, sendToolCall, sendText, done, hold });
      if (!held && !res.writableEnded) {
        done();
      }
    } catch (error) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(error) }));
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const port = (server.address() as { port: number }).port;

  return {
    server,
    port,
    baseUrl: `http://${host}:${port}/v1`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}
