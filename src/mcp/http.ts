import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { EchoMemoryMcpServer, type EchoMemoryMcpOptions } from './server.ts';

export interface HttpMcpOptions extends EchoMemoryMcpOptions {
  host?: string;
  port?: number;
  path?: string;
  token?: string;
  maxBodyBytes?: number;
  /** Log incoming MCP requests to stderr for live debugging (default true when started via CLI). */
  logRequests?: boolean;
}

export interface RunningHttpMcpServer {
  readonly server: Server;
  readonly mcp: EchoMemoryMcpServer;
  readonly url: string;
  readonly healthUrl: string;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isAuthorized(req: IncomingMessage, expectedToken?: string): boolean {
  if (!expectedToken) return true;
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const provided = auth.slice(7).trim();
    if (constantTimeEquals(provided, expectedToken)) return true;
  }
  const apiKey = req.headers['x-api-key'];
  if (typeof apiKey === 'string' && constantTimeEquals(apiKey.trim(), expectedToken)) {
    return true;
  }
  return false;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds ${maxBytes} bytes`) as Error & { statusCode: number };
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function setCommonHeaders(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, Mcp-Protocol-Version',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(`${JSON.stringify(body)}\n`);
}

function wantsSseOnly(req: IncomingMessage): boolean {
  const accept = (req.headers['accept'] ?? '').toLowerCase();
  return accept.includes('text/event-stream') && !accept.includes('application/json');
}

/**
 * Create a zero-dependency Streamable HTTP MCP request handler (MCP 2025-03-26 / 2025-06-18).
 * Compatible with Doubao Desktop Custom Connectors, remote HTTP MCP clients, and local tunnels.
 */
export function createHttpMcpHandler(
  mcp: EchoMemoryMcpServer,
  options: { path?: string; token?: string; maxBodyBytes?: number; logRequests?: boolean } = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const mcpPath = options.path ?? '/mcp';
  const expectedToken = options.token?.trim() || undefined;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const logRequests = options.logRequests ?? false;
  const activeSessions = new Set<string>();

  const log = (msg: string): void => {
    if (!logRequests) return;
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    process.stderr.write(`[${ts}] ${msg}\n`);
  };

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    setCommonHeaders(res);

    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (pathname === '/health' && method === 'GET') {
      const stats = mcp.engine.getStats();
      sendJson(res, 200, {
        status: 'ok',
        server: mcp.serverName,
        version: mcp.serverVersion,
        transport: 'streamable-http',
        endpoint: mcpPath,
        authRequired: Boolean(expectedToken),
        activeMemories: stats.active,
        pinnedMemories: stats.pinned,
      });
      return;
    }

    if (pathname !== mcpPath) {
      sendJson(res, 404, { error: 'Not Found', endpoint: mcpPath, health: '/health' });
      return;
    }

    if (!isAuthorized(req, expectedToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="dsh-echo-memory"');
      sendJson(res, 401, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Unauthorized: missing or invalid Bearer token / X-API-Key.' },
      });
      return;
    }

    if (method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string') activeSessions.delete(sessionId);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (method === 'GET') {
      // Server does not push unsolicited notifications; 405 is explicitly valid per Streamable HTTP spec.
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      sendJson(res, 405, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Method Not Allowed: send JSON-RPC requests via POST.' },
      });
      return;
    }

    if (method !== 'POST') {
      res.setHeader('Allow', 'POST, DELETE, OPTIONS');
      sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, maxBodyBytes);
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      sendJson(res, err.statusCode ?? 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err.message },
      });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON body' },
      });
      return;
    }

    const incomingSessionId =
      typeof req.headers['mcp-session-id'] === 'string' && req.headers['mcp-session-id'].trim()
        ? req.headers['mcp-session-id'].trim()
        : undefined;

    const requests = Array.isArray(payload) ? payload : [payload];
    const responses: unknown[] = [];
    const summaries: string[] = [];
    let isInitialize = false;

    for (const item of requests) {
      if (item && typeof item === 'object') {
        const rpc = item as { method?: unknown; params?: Record<string, unknown> };
        if (rpc.method === 'initialize') isInitialize = true;
        if (rpc.method === 'tools/call' && rpc.params && typeof rpc.params['name'] === 'string') {
          summaries.push(`tools/call:${rpc.params['name']}(${JSON.stringify(rpc.params['arguments'] ?? {})})`);
        } else if (typeof rpc.method === 'string') {
          summaries.push(rpc.method);
        }
      }
      const resp = await mcp.handleMessage(item as Parameters<EchoMemoryMcpServer['handleMessage']>[0]);
      if (resp !== null) {
        responses.push(resp);
      }
    }

    if (isInitialize) {
      const sid = incomingSessionId ?? randomUUID();
      activeSessions.add(sid);
      res.setHeader('Mcp-Session-Id', sid);
    } else if (incomingSessionId && activeSessions.has(incomingSessionId)) {
      res.setHeader('Mcp-Session-Id', incomingSessionId);
    }

    // Pure notification batch -> 202 Accepted with empty body per MCP Streamable HTTP spec
    if (responses.length === 0) {
      log(`POST ${mcpPath} -> ${summaries.join(', ') || 'notification'} [202]`);
      res.statusCode = 202;
      res.end();
      return;
    }

    const finalPayload = Array.isArray(payload) ? responses : responses[0];

    if (wantsSseOnly(req)) {
      log(`POST ${mcpPath} -> ${summaries.join(', ')} [200 SSE]`);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.write(`event: message\ndata: ${JSON.stringify(finalPayload)}\n\n`);
      res.end();
      return;
    }

    log(`POST ${mcpPath} -> ${summaries.join(', ')} [200 JSON]`);
    sendJson(res, 200, finalPayload);
  };
}

/**
 * Start a standalone Streamable HTTP MCP server backed by the shared Echo Memory store.
 */
export async function startHttpMcpServer(options: HttpMcpOptions = {}): Promise<RunningHttpMcpServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3789;
  const mcpPath = options.path ?? '/mcp';
  const mcp = new EchoMemoryMcpServer({
    ...options,
    defaultClient: options.defaultClient ?? 'http-mcp',
  });

  const handler = createHttpMcpHandler(mcp, {
    path: mcpPath,
    token: options.token,
    maxBodyBytes: options.maxBodyBytes,
    logRequests: options.logRequests,
  });

  const server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: String(err) },
        });
      }
    });
  });

  await new Promise<void>((resolveFn, rejectFn) => {
    server.once('error', rejectFn);
    server.listen(port, host, () => {
      server.off('error', rejectFn);
      resolveFn();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;

  return {
    server,
    mcp,
    host,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}${mcpPath}`,
    healthUrl: `http://${displayHost}:${actualPort}/health`,
    close: () =>
      new Promise<void>((resolveFn, rejectFn) => {
        server.close((err) => (err ? rejectFn(err) : resolveFn()));
      }),
  };
}
