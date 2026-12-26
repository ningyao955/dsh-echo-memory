#!/usr/bin/env node
import { EchoMemoryMcpServer, startHttpMcpServer } from './server.ts';

function parseArgs(argv: readonly string[]): {
  dataDir?: string;
  cwd?: string;
  client?: string;
  http: boolean;
  host: string;
  port: number;
  token?: string;
  help: boolean;
} {
  let dataDir: string | undefined;
  let cwd: string | undefined;
  let client: string | undefined;
  let http = false;
  let host = process.env['ECHO_MEMORY_HOST']?.trim() || '127.0.0.1';
  let port = Number(process.env['ECHO_MEMORY_PORT'] ?? '3789') || 3789;
  let token = process.env['ECHO_MEMORY_HTTP_TOKEN']?.trim() || undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--http') {
      http = true;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]!;
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number(argv[++i]) || 3789;
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i]!;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === '--client' && argv[i + 1]) {
      client = argv[++i];
    }
  }
  return { dataDir, cwd, client, http, host, port, token, help };
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  process.stderr.write(
    [
      'echo-memory-mcp — Local-first cross-session & cross-AI MCP memory server (stdio & Streamable HTTP)',
      '',
      'Usage: echo-memory-mcp [options]',
      '',
      'Options:',
      '  --http              Start Streamable HTTP MCP server (for Doubao Desktop / HTTP MCP clients)',
      '  --host <addr>       Bind host for --http mode (default: 127.0.0.1)',
      '  --port <num>        Bind port for --http mode (default: 3789)',
      '  --token <secret>    Optional Bearer / X-API-Key token for --http mode (or $ECHO_MEMORY_HTTP_TOKEN)',
      '  --data-dir <path>   Override memory storage directory (default: $ECHO_MEMORY_DIR or ~/.echo-memory)',
      '  --cwd <path>        Optional default workspace directory for project-scoped memories',
      '  --client <name>     Client identifier stamped on saved memories (default: mcp / doubao)',
      '  -h, --help          Show this help message',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

if (args.http) {
  startHttpMcpServer({
    dataDir: args.dataDir,
    defaultCwd: args.cwd,
    defaultClient: args.client ?? 'http-mcp',
    host: args.host,
    port: args.port,
    token: args.token,
    logRequests: true,
  })
    .then((running) => {
      process.stderr.write(
        [
          'Echo Memory Streamable HTTP MCP Server is running!',
          `  MCP Endpoint : ${running.url}`,
          `  Health Check : ${running.healthUrl}`,
          `  Memory Store : ${running.mcp.engine.dataDir}`,
          `  Auth Token   : ${args.token ? 'ENABLED (Bearer / X-API-Key)' : 'disabled (local only)'}`,
          '',
        ].join('\n'),
      );
      const shutdown = async () => {
        await running.close();
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      process.stderr.write(`Failed to start HTTP MCP server: ${String(err)}\n`);
      process.exit(1);
    });
} else {
  const server = new EchoMemoryMcpServer({
    dataDir: args.dataDir,
    defaultCwd: args.cwd,
    defaultClient: args.client ?? 'mcp',
  });

  server.listen(process.stdin, process.stdout);
}
