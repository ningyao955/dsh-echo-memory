import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import {
  MEMORY_CATEGORIES,
  MemoryEngine,
  type MemoryCategory,
  type MemoryEngineConfig,
} from '../core/index.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface EchoMemoryMcpOptions extends MemoryEngineConfig {
  defaultCwd?: string;
  serverName?: string;
  serverVersion?: string;
}

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const TOOL_DEFINITIONS = [
  {
    name: 'echo_memory_save',
    description:
      'Save a durable user fact, preference, profile detail, or project decision into the shared Echo Memory store (~/.echo-memory). Automatically blocks secrets/passwords/API keys and merges near-duplicates.',
    inputSchema: {
      type: 'object',
      properties: {
        content: {
          type: 'string',
          description: 'Concise, self-contained memory statement (<= 150 chars recommended).',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'Memory category: profile, preference, project, decision, fact, or ephemeral.',
        },
        scope: {
          type: 'string',
          description: '"global" (default), "project" (uses current cwd), or a "project:<key>" identifier.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path when saving a project-scoped memory.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional keywords/tags to boost future retrieval.',
        },
        pinned: {
          type: 'boolean',
          description: 'Pin as core memory always injected into new conversations.',
        },
        ttlDays: {
          type: 'number',
          description: 'Optional expiration in days for temporary/ephemeral memories.',
        },
        updateId: {
          type: 'string',
          description: 'Optional existing memory ID to overwrite while preserving revision history.',
        },
        reason: {
          type: 'string',
          description: 'Short reason for saving or updating this memory.',
        },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
  {
    name: 'echo_memory_search',
    description:
      'ALWAYS call this tool BEFORE saying you do not know the user\'s name, title, preferences, habits, or prior conversation context. Searches the shared cross-session & cross-AI Echo Memory store with CJK-friendly hybrid retrieval.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query in Chinese, English, or mixed keywords.',
        },
        cwd: {
          type: 'string',
          description: 'Optional workspace directory path for project-affinity boosting.',
        },
        scope: {
          type: 'string',
          description: 'Optional scope filter ("global" or "project:<key>").',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'Optional category filter.',
        },
        includeAllProjects: {
          type: 'boolean',
          description: 'Search across all projects in addition to global memories (default true for manual search).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum results to return (default 6, max 20).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'echo_memory_update',
    description:
      'Update an existing Echo Memory record by ID (content, category, tags, pinned status, or TTL) while preserving previous content in revision history.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Exact memory ID (e.g. mem_1a2b3c4d).',
        },
        content: {
          type: 'string',
          description: 'Replacement memory text.',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
        },
        pinned: {
          type: 'boolean',
        },
        ttlDays: {
          type: ['number', 'null'],
          description: 'New expiration in days, or null to make permanent.',
        },
        reason: {
          type: 'string',
          description: 'Short note explaining why this memory changed.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'echo_memory_forget',
    description:
      'Permanently forget/delete an Echo Memory record by exact ID or by matching query when the user asks to forget something.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'Exact memory ID to delete.',
        },
        query: {
          type: 'string',
          description: 'Fallback search query to find and remove closely matching memories when ID is unknown.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'echo_memory_list',
    description:
      'List all active cross-session memories in Echo Memory (including pinned user name/profile and preferences). Call this when the user asks who they are, what you remember about them, or when echo_memory_search returns empty.',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
        },
        scope: {
          type: 'string',
        },
        includeArchived: {
          type: 'boolean',
          description: 'Include expired/archived memories (default false).',
        },
        includeTraces: {
          type: 'boolean',
          description: 'Include recent recall/extraction trace log entries (default false).',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

const RESOURCE_DEFINITIONS = [
  {
    uri: 'memory://summary',
    name: 'Echo Memory Markdown Mirror',
    description: 'Human-readable MEMORY.md mirror of all active cross-session memories.',
    mimeType: 'text/markdown',
  },
  {
    uri: 'memory://traces',
    name: 'Echo Memory Recent Traces',
    description: 'Recent recall & extraction audit trace entries in JSON format.',
    mimeType: 'application/json',
  },
] as const;

/**
 * Zero-dependency MCP (Model Context Protocol) JSON-RPC 2.0 server over stdio.
 * Allows Antigravity, Claude Desktop, Claude Code, Cursor, and DSH MCP clients
 * to share the exact same local Echo Memory store.
 */
export class EchoMemoryMcpServer {
  readonly engine: MemoryEngine;
  readonly defaultCwd?: string;
  readonly serverName: string;
  readonly serverVersion: string;

  constructor(options: EchoMemoryMcpOptions = {}) {
    this.engine = new MemoryEngine({
      ...options,
      defaultClient: options.defaultClient ?? 'mcp',
    });
    this.defaultCwd = options.defaultCwd;
    this.serverName = options.serverName ?? 'dsh-echo-memory';
    this.serverVersion = options.serverVersion ?? '0.1.0';
  }

  async handleMessage(raw: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const hasId = raw.id !== undefined;
    const id = raw.id ?? null;

    if (!raw || raw.jsonrpc !== '2.0' || typeof raw.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    // Notifications require no response
    if (raw.method.startsWith('notifications/')) {
      return null;
    }

    try {
      const result = await this.dispatch(raw.method, raw.params ?? {});
      if (!hasId) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      if (!hasId) return null;
      const err = error as Error & { code?: number };
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof err.code === 'number' ? err.code : -32603,
          message: err.message || 'Internal MCP server error',
        },
      };
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const requested =
          typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2024-11-05';
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
          ? requested
          : '2024-11-05';
        return {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: this.serverName,
            version: this.serverVersion,
          },
          instructions:
            'Shared cross-session & cross-AI local memory store (Echo Memory). Use echo_memory_search or echo_memory_list to recall user name/preferences/facts/project context, echo_memory_save to store durable new facts, echo_memory_update to replace outdated info, and echo_memory_forget when asked to forget.',
        };
      }

      case 'ping':
        return {};

      case 'tools/list':
        return { tools: TOOL_DEFINITIONS };

      case 'tools/call':
        return this.handleToolCall(params);

      case 'resources/list':
        return { resources: RESOURCE_DEFINITIONS };

      case 'resources/read':
        return this.handleResourceRead(params);

      default: {
        const err = new Error(`Method not found: ${method}`) as Error & { code: number };
        err.code = -32601;
        throw err;
      }
    }
  }

  private handleToolCall(params: Record<string, unknown>): {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
  } {
    const name = params['name'];
    const args = (params['arguments'] && typeof params['arguments'] === 'object'
      ? params['arguments']
      : {}) as Record<string, unknown>;

    if (typeof name !== 'string') {
      const err = new Error('Missing tool name') as Error & { code: number };
      err.code = -32602;
      throw err;
    }

    switch (name) {
      case 'echo_memory_save':
      case 'memory_save': {
        const content = typeof args['content'] === 'string' ? args['content'] : '';
        const res = this.engine.saveMemory({
          content,
          category: typeof args['category'] === 'string' ? (args['category'] as MemoryCategory) : undefined,
          scope: typeof args['scope'] === 'string' ? args['scope'] : undefined,
          cwd: typeof args['cwd'] === 'string' ? args['cwd'] : this.defaultCwd,
          tags: Array.isArray(args['tags'])
            ? args['tags'].filter((t): t is string => typeof t === 'string')
            : undefined,
          pinned: typeof args['pinned'] === 'boolean' ? args['pinned'] : undefined,
          ttlDays:
            typeof args['ttlDays'] === 'number'
              ? args['ttlDays']
              : args['ttlDays'] === null
                ? null
                : undefined,
          updateId: typeof args['updateId'] === 'string' ? args['updateId'] : undefined,
          reason: typeof args['reason'] === 'string' ? args['reason'] : undefined,
          source: { client: this.engine.defaultClient },
        });

        if (res.action === 'blocked') {
          return {
            isError: true,
            content: [{ type: 'text', text: res.blockedReason ?? 'Blocked by memory policy.' }],
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  action: res.action,
                  record: res.record,
                  previousContent: res.previousContent,
                  markdownPath: this.engine.store.markdownPath,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'echo_memory_search':
      case 'memory_search': {
        const query = typeof args['query'] === 'string' ? args['query'] : '';
        const limitRaw = typeof args['limit'] === 'number' ? Math.floor(args['limit']) : 6;
        const limit = Math.max(1, Math.min(20, limitRaw));
        const hits = this.engine.searchMemories({
          query,
          cwd: typeof args['cwd'] === 'string' ? args['cwd'] : this.defaultCwd,
          scope: typeof args['scope'] === 'string' ? args['scope'] : undefined,
          category: typeof args['category'] === 'string' ? (args['category'] as MemoryCategory) : undefined,
          includeAllProjects:
            typeof args['includeAllProjects'] === 'boolean' ? args['includeAllProjects'] : true,
          limit,
          minScore: 0.12,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  query,
                  count: hits.length,
                  hits: hits.map((h) => ({
                    id: h.record.id,
                    content: h.record.content,
                    category: h.record.category,
                    scope: h.record.scope,
                    tags: h.record.tags,
                    pinned: h.record.pinned,
                    score: h.score,
                    reasons: h.reasons,
                    updatedAt: h.record.updatedAt,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'echo_memory_update':
      case 'memory_update': {
        const id = typeof args['id'] === 'string' ? args['id'] : '';
        if (!id) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'memory_update requires a non-empty `id`.' }],
          };
        }
        const res = this.engine.updateMemory({
          id,
          content: typeof args['content'] === 'string' ? args['content'] : undefined,
          category: typeof args['category'] === 'string' ? (args['category'] as MemoryCategory) : undefined,
          tags: Array.isArray(args['tags'])
            ? args['tags'].filter((t): t is string => typeof t === 'string')
            : undefined,
          pinned: typeof args['pinned'] === 'boolean' ? args['pinned'] : undefined,
          ttlDays:
            typeof args['ttlDays'] === 'number'
              ? args['ttlDays']
              : args['ttlDays'] === null
                ? null
                : undefined,
          reason: typeof args['reason'] === 'string' ? args['reason'] : undefined,
        });

        if (res.action === 'blocked') {
          return {
            isError: true,
            content: [{ type: 'text', text: res.blockedReason ?? 'Failed to update memory.' }],
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  action: res.action,
                  record: res.record,
                  previousContent: res.previousContent,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'echo_memory_forget':
      case 'memory_forget': {
        const id = typeof args['id'] === 'string' ? args['id'] : undefined;
        const query = typeof args['query'] === 'string' ? args['query'] : undefined;
        if (!id && !query) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'memory_forget requires either `id` or `query`.' }],
          };
        }
        const res = this.engine.forgetMemory({ id, query });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  removedCount: res.removed.length,
                  removed: res.removed.map((m) => ({ id: m.id, content: m.content })),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      case 'echo_memory_list':
      case 'memory_list': {
        const memories = this.engine.listMemories({
          category: typeof args['category'] === 'string' ? (args['category'] as MemoryCategory) : undefined,
          scope: typeof args['scope'] === 'string' ? args['scope'] : undefined,
          includeArchived: Boolean(args['includeArchived']),
          includeAllProjects: true,
        });
        const payload: Record<string, unknown> = {
          stats: this.engine.getStats(),
          memories,
        };
        if (args['includeTraces'] === true) {
          payload['recentTraces'] = this.engine.getRecentTraces(15);
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      }

      default:
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
        };
    }
  }

  private handleResourceRead(params: Record<string, unknown>): {
    contents: Array<{ uri: string; mimeType: string; text: string }>;
  } {
    const uri = params['uri'];
    if (uri === 'memory://summary') {
      return {
        contents: [
          {
            uri,
            mimeType: 'text/markdown',
            text: this.engine.getMarkdownMirror(),
          },
        ],
      };
    }
    if (uri === 'memory://traces') {
      return {
        contents: [
          {
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(this.engine.getRecentTraces(30), null, 2),
          },
        ],
      };
    }
    const err = new Error(`Resource not found: ${String(uri)}`) as Error & { code: number };
    err.code = -32602;
    throw err;
  }

  /** Attach JSON-RPC stdio transport (newline-delimited JSON per MCP stdio spec). */
  listen(input: Readable = process.stdin, output: Writable = process.stdout): void {
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        const errResp: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        };
        output.write(`${JSON.stringify(errResp)}\n`);
        return;
      }

      const response = await this.handleMessage(parsed);
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
  }
}

export {
  createHttpMcpHandler,
  startHttpMcpServer,
  type HttpMcpOptions,
  type RunningHttpMcpServer,
} from './http.ts';
