#!/usr/bin/env node
import { EchoMemoryMcpServer } from './server.ts';

function parseArgs(argv: readonly string[]): {
  dataDir?: string;
  cwd?: string;
  client?: string;
  help: boolean;
} {
  let dataDir: string | undefined;
  let cwd: string | undefined;
  let client: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === '--client' && argv[i + 1]) {
      client = argv[++i];
    }
  }
  return { dataDir, cwd, client, help };
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  process.stderr.write(
    [
      'echo-memory-mcp — Local-first cross-session & cross-AI MCP memory server',
      '',
      'Usage: echo-memory-mcp [options]',
      '',
      'Options:',
      '  --data-dir <path>   Override memory storage directory (default: $ECHO_MEMORY_DIR or ~/.echo-memory)',
      '  --cwd <path>        Optional default workspace directory for project-scoped memories',
      '  --client <name>     Client identifier stamped on saved memories (default: mcp)',
      '  -h, --help          Show this help message',
      '',
    ].join('\n'),
  );
  process.exit(0);
}

const server = new EchoMemoryMcpServer({
  dataDir: args.dataDir,
  defaultCwd: args.cwd,
  defaultClient: args.client ?? 'mcp',
});

server.listen(process.stdin, process.stdout);
