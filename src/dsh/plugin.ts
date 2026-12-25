import {
  MEMORY_CATEGORIES,
  MemoryEngine,
  type MemoryCategory,
  type MemoryLlmProvider,
  type TurnMessage,
} from '../core/index.ts';

export interface DshContentBlock {
  type: string;
  text?: string;
}

export interface DshUserMessage {
  readonly id?: string;
  readonly role: 'user';
  readonly content: readonly DshContentBlock[];
  readonly source: { kind: string; [key: string]: unknown };
}

export interface DshSessionEvent {
  type: string;
  seq: number;
  time: number;
  data: Record<string, unknown>;
}

export interface DshSessionLike {
  readonly id: string;
  readonly header?: { readonly cwd?: string };
  snapshotEvents(): readonly DshSessionEvent[];
  requestHeader?(): { config?: { provider?: string; model?: string } } | undefined;
}

export interface DshAgentLike {
  readonly id: string;
  readonly session: DshSessionLike;
}

export interface DshPreparedLlmCall {
  readonly config: Record<string, unknown>;
  stream(options: Record<string, unknown>): AsyncIterable<unknown>;
}

export interface DshLlmRuntimeLike {
  prepareCall(
    config: { provider: string; model: string; maxTokens?: number },
    signal?: AbortSignal,
    configure?: (
      controls: Record<string, unknown>,
      model: { reasoning?: { efforts?: ReadonlyArray<{ id: string }> } },
    ) => Record<string, unknown>,
  ): Promise<DshPreparedLlmCall>;
}

export interface DshContextLike {
  tools: {
    register(definition: unknown): () => void;
  };
  systemPrompt: {
    section(section: {
      name: string;
      order: number;
      text: string | ((context: { agent?: DshAgentLike }) => string);
      interpolate?: boolean;
    }): () => void;
  };
  agents: unknown;
  sessions: {
    get?(id: string): DshSessionLike | undefined;
  };
  llm?: DshLlmRuntimeLike;
  logger?: {
    info?(msg: string): void;
    warn?(msg: string): void;
    debug?(msg: string): void;
  };
  effect(callback: () => void | (() => void | Promise<void>), label?: string): () => void;
  on(event: string, listener: (...args: any[]) => any, options?: { prepend?: boolean }): () => void;
  inject?(deps: readonly string[], callback: (subCtx: DshContextLike) => void): () => void;
}

export interface DshRuntimeHelpers {
  defineTool: (options: any) => unknown;
  createUserMessage: (input: {
    content: readonly DshContentBlock[];
    source: { kind: string; [key: string]: unknown };
  }) => DshUserMessage;
  createBlockAssembler: () => {
    push(chunk: unknown): void;
    blocks(): readonly DshContentBlock[];
    readonly finish: { kind: string; failure?: { message: string; code: string } };
  };
}

export interface DshEchoMemoryConfig {
  dataDir?: string;
  autoInject?: boolean;
  autoExtract?: boolean;
  maxInjectMemories?: number;
  maxInjectChars?: number;
  maxPinnedChars?: number;
  minScore?: number;
  extractTimeoutMs?: number;
  extractMaxOutputTokens?: number;
  extractProvider?: string;
  extractModel?: string;
}

export interface ResolvedDshEchoMemoryConfig {
  dataDir?: string;
  autoInject: boolean;
  autoExtract: boolean;
  maxInjectMemories: number;
  maxInjectChars: number;
  maxPinnedChars: number;
  minScore: number;
  extractTimeoutMs: number;
  extractMaxOutputTokens: number;
  extractProvider?: string;
  extractModel?: string;
}

export function resolveDshConfig(config: DshEchoMemoryConfig = {}): ResolvedDshEchoMemoryConfig {
  return {
    dataDir: config.dataDir?.trim() || undefined,
    autoInject: config.autoInject ?? true,
    autoExtract: config.autoExtract ?? true,
    maxInjectMemories: config.maxInjectMemories ?? 6,
    maxInjectChars: config.maxInjectChars ?? 2400,
    maxPinnedChars: config.maxPinnedChars ?? 1200,
    minScore: config.minScore ?? 0.18,
    extractTimeoutMs: config.extractTimeoutMs ?? 30_000,
    extractMaxOutputTokens: config.extractMaxOutputTokens ?? 900,
    extractProvider: config.extractProvider?.trim() || undefined,
    extractModel: config.extractModel?.trim() || undefined,
  };
}

function extractTextFromBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter(
      (b): b is { type: 'text'; text: string } =>
        Boolean(b && typeof b === 'object' && (b as DshContentBlock).type === 'text' && typeof (b as DshContentBlock).text === 'string'),
    )
    .map((b) => b.text)
    .join('\n')
    .trim();
}

function extractDirectUserText(messages: readonly DshUserMessage[]): string {
  return messages
    .filter((m) => m.source?.kind === 'user')
    .map((m) => extractTextFromBlocks(m.content))
    .filter((t) => t.length > 0)
    .join('\n')
    .trim();
}

/** Collect user + assistant text messages belonging to one completed turn from the DSH session log. */
export function collectTurnMessages(
  events: readonly DshSessionEvent[],
  turn: number,
): TurnMessage[] {
  let startIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === 'turn/start' && ev.data?.['turn'] === turn) {
      startIdx = i;
      break;
    }
  }
  if (startIdx < 0) return [];

  const result: TurnMessage[] = [];
  for (let i = startIdx + 1; i < events.length; i += 1) {
    const ev = events[i]!;
    if (ev.type === 'turn/end' && ev.data?.['turn'] === turn) break;

    if (ev.type === 'user/message') {
      const source = ev.data?.['source'] as { kind?: string } | undefined;
      if (source?.kind !== 'user') continue;
      const text = extractTextFromBlocks(ev.data?.['content']);
      if (text) result.push({ role: 'user', content: text });
    } else if (ev.type === 'assistant/message') {
      const msg = ev.data?.['message'] as { content?: unknown } | undefined;
      const text = extractTextFromBlocks(msg?.content);
      if (text) result.push({ role: 'assistant', content: text });
    }
  }
  return result;
}

/** Resolve the LLM route for background extraction: explicit config pair or the session's active route. */
function resolveSessionRoute(
  config: ResolvedDshEchoMemoryConfig,
  session: DshSessionLike,
  events: readonly DshSessionEvent[],
): { provider: string; model: string } | undefined {
  if (config.extractProvider && config.extractModel) {
    return { provider: config.extractProvider, model: config.extractModel };
  }
  const fromHeader = session.requestHeader?.()?.config;
  if (fromHeader?.provider && fromHeader?.model) {
    return { provider: fromHeader.provider, model: fromHeader.model };
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]!;
    if (ev.type === 'request/header') {
      const header = ev.data?.['header'] as { config?: { provider?: string; model?: string } } | undefined;
      if (header?.config?.provider && header?.config?.model) {
        return { provider: header.config.provider, model: header.config.model };
      }
    }
  }
  return undefined;
}

function createDshLlmProvider(
  llm: DshLlmRuntimeLike,
  helpers: DshRuntimeHelpers,
  route: { provider: string; model: string },
  sessionId: string,
  maxTokens: number,
): MemoryLlmProvider {
  return {
    async completeJson(systemPrompt: string, userPrompt: string, signal?: AbortSignal): Promise<string> {
      const call = await llm.prepareCall(
        {
          provider: route.provider,
          model: route.model,
          maxTokens,
        },
        signal,
        (controls, model) => {
          const lowestEffort = model?.reasoning?.efforts?.[0]?.id;
          return lowestEffort === undefined
            ? controls
            : { ...controls, reasoningEffort: lowestEffort };
        },
      );

      const userMsg = helpers.createUserMessage({
        content: [{ type: 'text', text: userPrompt }],
        source: { kind: 'echo-memory-extractor' },
      });

      const assembler = helpers.createBlockAssembler();
      for await (const chunk of call.stream({
        ...call.config,
        messages: [userMsg],
        system: systemPrompt,
        sessionId,
        signal,
      })) {
        signal?.throwIfAborted();
        assembler.push(chunk);
      }

      if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
        throw new Error(assembler.finish.failure?.message ?? `LLM extraction ${assembler.finish.kind}`);
      }
      return extractTextFromBlocks(assembler.blocks());
    },
  };
}

/**
 * Core DSH Cordis plugin wiring separated from package-level @deepseek-ai imports
 * so both real DSH deployments and standalone test suites exercise identical code.
 */
export function applyEchoMemoryPlugin(
  ctx: DshContextLike,
  rawConfig: DshEchoMemoryConfig | undefined,
  helpers: DshRuntimeHelpers,
): { engine: MemoryEngine; drain: () => Promise<void> } {
  const config = resolveDshConfig(rawConfig);
  const engine = new MemoryEngine({
    dataDir: config.dataDir,
    defaultClient: 'dsh',
    maxInjectMemories: config.maxInjectMemories,
    maxInjectChars: config.maxInjectChars,
    maxPinnedChars: config.maxPinnedChars,
    minScore: config.minScore,
  });

  const lifetime = new AbortController();
  const inFlight = new Set<Promise<void>>();
  const sessionControllers = new Map<string, AbortController>();

  const drain = async (): Promise<void> => {
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  };

  ctx.effect(() => async () => {
    lifetime.abort(new Error('echo-memory plugin disposed'));
    for (const ctrl of sessionControllers.values()) {
      ctrl.abort(new Error('echo-memory plugin disposed'));
    }
    sessionControllers.clear();
    await drain();
  }, 'echo-memory lifecycle');

  // 1. Standing System Prompt Section (guidance + pinned core memories, interpolate: false for safety)
  ctx.systemPrompt.section({
    name: 'echo-memory:core',
    order: 3150,
    interpolate: false,
    text: (assembleCtx) => {
      const cwd = assembleCtx.agent?.session?.header?.cwd;
      const pinned = engine.renderPinnedPrompt(cwd, config.maxPinnedChars);
      const parts = [
        '## Echo Memory (Cross-Session & Cross-AI Shared Memory)',
        'You have access to a local shared memory store (`memory_save`, `memory_search`, `memory_update`, `memory_forget`, `memory_list`).',
        '- Relevant memories are automatically recalled at the start of each turn; use `memory_search` when you need deeper historical context.',
        '- Call `memory_save` or `memory_update` when the user explicitly asks you to remember/update something or reveals durable preferences/profile/decisions.',
        '- Call `memory_forget` immediately when the user asks you to forget something.',
        '- Never store passwords, API keys, tokens, card numbers, or one-off debug noise.',
      ];
      if (pinned.text) {
        parts.push('', '### Pinned Core Memories', pinned.text);
      }
      return parts.join('\n');
    },
  });

  // 2. Per-turn Automatic Retrieval & Injection (only on step === 1 to avoid multi-tool spam)
  ctx.on(
    'agent/pre-step',
    async (
      payload: {
        agent: DshAgentLike;
        turn: number;
        step: number;
        signal: AbortSignal;
      },
      next: () => Promise<{ kind: string; messages?: DshUserMessage[] }>,
    ) => {
      const decision = await next();
      if (
        !config.autoInject ||
        decision.kind !== 'enter' ||
        !Array.isArray(decision.messages) ||
        payload.signal.aborted ||
        payload.step !== 1
      ) {
        return decision;
      }

      const userText = extractDirectUserText(decision.messages);
      if (!userText) return decision;

      const cwd = payload.agent.session.header?.cwd;
      const pinned = engine.renderPinnedPrompt(cwd, config.maxPinnedChars);
      const recall = engine.buildTurnRecall(userText, {
        cwd,
        client: 'dsh',
        excludeIds: new Set(pinned.pinnedIds),
        maxMemories: config.maxInjectMemories,
        maxChars: config.maxInjectChars,
        minScore: config.minScore,
      });

      if (!recall.text) return decision;

      return {
        ...decision,
        messages: [
          ...decision.messages,
          helpers.createUserMessage({
            content: [{ type: 'text', text: recall.text }],
            source: {
              kind: 'echo-memory',
              form: 'recall',
            },
          }),
        ],
      };
    },
    { prepend: true },
  );

  // 3. Register Native DSH Tools via defineTool
  ctx.tools.register(
    helpers.defineTool({
      name: 'memory_save',
      description:
        'Save a durable fact, user preference, profile detail, or project decision to Echo Memory (shared across DSH and MCP clients). Secrets/keys are automatically blocked.',
      parameters: {
        content: {
          type: 'string',
          required: true,
          description: 'Concise, self-contained memory statement.',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'Category: profile | preference | project | decision | fact | ephemeral.',
        },
        scope: {
          type: 'string',
          description: '"global" (default) or "project" (binds to current workspace cwd).',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional keywords/tags for better recall.',
        },
        pinned: {
          type: 'boolean',
          description: 'Pin as core memory always included in system prompt.',
        },
        ttlDays: {
          type: 'integer',
          description: 'Optional expiration in days for temporary memories.',
        },
        updateId: {
          type: 'string',
          description: 'Optional existing memory ID to overwrite while keeping change history.',
        },
        reason: {
          type: 'string',
          description: 'Short rationale for saving/updating.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true },
            id: { type: 'string' },
            content: { type: 'string' },
            scope: { type: 'string' },
            previousContent: { type: 'string' },
            message: { type: 'string', required: true },
          },
        },
        render: (_args: unknown, value: { message: string }) => [
          { type: 'text', text: value.message },
        ],
      },
      execute: async (
        args: {
          content: string;
          category?: MemoryCategory;
          scope?: string;
          tags?: string[];
          pinned?: boolean;
          ttlDays?: number;
          updateId?: string;
          reason?: string;
        },
        exec: { agent?: DshAgentLike },
      ) => {
        const res = engine.saveMemory({
          content: args.content,
          category: args.category,
          scope: args.scope,
          cwd: exec.agent?.session?.header?.cwd,
          tags: args.tags,
          pinned: args.pinned,
          ttlDays: args.ttlDays,
          updateId: args.updateId,
          reason: args.reason,
          source: {
            client: 'dsh',
            sessionId: exec.agent?.session?.id,
          },
        });

        if (res.action === 'blocked' || !res.record) {
          throw new Error(res.blockedReason ?? 'Blocked by Echo Memory policy.');
        }

        const out: Record<string, unknown> = {
          action: res.action,
          id: res.record.id,
          content: res.record.content,
          scope: res.record.scope,
          message: `[${res.action}] ${res.record.id} (${res.record.category}/${res.record.scope}): ${res.record.content}`,
        };
        if (res.previousContent !== undefined) {
          out['previousContent'] = res.previousContent;
        }
        return out;
      },
      presentCall: (args: { content?: string }) => ({
        card: 'generic',
        title: 'Save Echo Memory',
        kind: 'other',
        rawInput: args.content,
      }),
    }),
  );

  ctx.tools.register(
    helpers.defineTool({
      name: 'memory_search',
      description:
        'Search cross-session & cross-AI memories using CJK-friendly hybrid scoring with transparent hit reasons.',
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Search keywords or natural-language question.',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'Optional category filter.',
        },
        includeAllProjects: {
          type: 'boolean',
          description: 'Search across all projects in addition to global memories (default true).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum results (1-20, default 6).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            count: { type: 'integer', required: true },
            hits: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  id: { type: 'string', required: true },
                  content: { type: 'string', required: true },
                  category: { type: 'string', required: true },
                  scope: { type: 'string', required: true },
                  score: { type: 'number', required: true },
                  reasons: { type: 'array', required: true, items: { type: 'string' } },
                  updatedAt: { type: 'string', required: true },
                },
              },
            },
          },
        },
        render: (
          _args: unknown,
          value: {
            count: number;
            hits: Array<{ id: string; content: string; score: number; reasons: string[] }>;
          },
        ) => {
          if (value.count === 0) {
            return [{ type: 'text', text: 'No matching memories found.' }];
          }
          const lines = value.hits.map(
            (h) => `- ${h.id} (score=${h.score.toFixed(2)}): ${h.content} [${h.reasons.join('; ')}]`,
          );
          return [{ type: 'text', text: `Found ${value.count} memories:\n${lines.join('\n')}` }];
        },
      },
      isConcurrencySafe: () => true,
      execute: async (
        args: { query: string; category?: MemoryCategory; includeAllProjects?: boolean; limit?: number },
        exec: { agent?: DshAgentLike },
      ) => {
        const limit = Math.max(1, Math.min(20, args.limit ?? 6));
        const hits = engine.searchMemories({
          query: args.query,
          cwd: exec.agent?.session?.header?.cwd,
          category: args.category,
          includeAllProjects: args.includeAllProjects ?? true,
          limit,
          minScore: 0.12,
        });
        return {
          count: hits.length,
          hits: hits.map((h) => ({
            id: h.record.id,
            content: h.record.content,
            category: h.record.category,
            scope: h.record.scope,
            score: h.score,
            reasons: h.reasons,
            updatedAt: h.record.updatedAt,
          })),
        };
      },
      presentCall: (args: { query?: string }) => ({
        card: 'generic',
        title: `Search Echo Memory: ${args.query ?? ''}`,
        kind: 'search',
      }),
    }),
  );

  ctx.tools.register(
    helpers.defineTool({
      name: 'memory_update',
      description: 'Update an existing memory by ID while preserving its previous content in revision history.',
      parameters: {
        id: {
          type: 'string',
          required: true,
          description: 'Memory ID to update.',
        },
        content: {
          type: 'string',
          description: 'Updated memory text.',
        },
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
        },
        pinned: {
          type: 'boolean',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
        },
        reason: {
          type: 'string',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true },
            content: { type: 'string', required: true },
            message: { type: 'string', required: true },
          },
        },
        render: (_args: unknown, value: { message: string }) => [
          { type: 'text', text: value.message },
        ],
      },
      execute: async (args: {
        id: string;
        content?: string;
        category?: MemoryCategory;
        pinned?: boolean;
        tags?: string[];
        reason?: string;
      }) => {
        const res = engine.updateMemory(args);
        if (res.action === 'blocked' || !res.record) {
          throw new Error(res.blockedReason ?? `Failed to update memory ${args.id}`);
        }
        return {
          id: res.record.id,
          content: res.record.content,
          message: `Updated ${res.record.id}: ${res.record.content}`,
        };
      },
    }),
  );

  ctx.tools.register(
    helpers.defineTool({
      name: 'memory_forget',
      description: 'Permanently delete a memory by exact ID or matching query.',
      parameters: {
        id: {
          type: 'string',
          description: 'Exact memory ID to forget.',
        },
        query: {
          type: 'string',
          description: 'Query matching memories to forget when ID is unknown.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            removedCount: { type: 'integer', required: true },
            removedIds: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_args: unknown, value: { removedCount: number; removedIds: string[] }) => [
          {
            type: 'text',
            text:
              value.removedCount === 0
                ? 'No matching memories were removed.'
                : `Forgot ${value.removedCount} memory record(s): ${value.removedIds.join(', ')}`,
          },
        ],
      },
      execute: async (args: { id?: string; query?: string }) => {
        if (!args.id && !args.query) {
          throw new Error('memory_forget requires either `id` or `query`.');
        }
        const res = engine.forgetMemory({ id: args.id, query: args.query });
        return {
          removedCount: res.removed.length,
          removedIds: res.removed.map((r) => r.id),
        };
      },
    }),
  );

  ctx.tools.register(
    helpers.defineTool({
      name: 'memory_list',
      description: 'List active memories and inspect the shared Echo Memory store status.',
      parameters: {
        category: {
          type: 'string',
          enum: [...MEMORY_CATEGORIES],
          description: 'Optional category filter.',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            activeCount: { type: 'integer', required: true },
            dataDir: { type: 'string', required: true },
            markdown: { type: 'string', required: true },
          },
        },
        render: (_args: unknown, value: { markdown: string }) => [
          { type: 'text', text: value.markdown },
        ],
      },
      isConcurrencySafe: () => true,
      execute: async (args: { category?: MemoryCategory }) => {
        const list = engine.listMemories({ category: args.category });
        const md = args.category
          ? list.map((m) => `- [${m.id} | ${m.scope}] ${m.content}`).join('\n') || '(empty)'
          : engine.getMarkdownMirror();
        return {
          activeCount: list.length,
          dataDir: engine.dataDir,
          markdown: md,
        };
      },
    }),
  );

  // 4. Background Turn-End Extraction reusing optional ctx.llm (zero extra API key!)
  const attachAutoExtract = (extractCtx: DshContextLike): void => {
    const llm = extractCtx.llm;
    if (!llm) return;

    extractCtx.on('session/disposed', (session: DshSessionLike) => {
      const ctrl = sessionControllers.get(session.id);
      if (ctrl) {
        ctrl.abort(new Error('session disposed'));
        sessionControllers.delete(session.id);
      }
    });

    extractCtx.on('session/event', (session: DshSessionLike, event: DshSessionEvent) => {
      if (!config.autoExtract || lifetime.signal.aborted) return;
      if (event.type !== 'turn/end') return;
      const reason = event.data?.['reason'] as { kind?: string } | undefined;
      if (reason?.kind !== 'completed') return;

      const turn = event.data?.['turn'];
      if (typeof turn !== 'number') return;

      const events = session.snapshotEvents();
      const messages = collectTurnMessages(events, turn);
      if (messages.length === 0) return;

      const route = resolveSessionRoute(config, session, events);
      if (!route) return;

      const prevCtrl = sessionControllers.get(session.id);
      prevCtrl?.abort(new Error('superseded by newer turn'));
      const turnCtrl = new AbortController();
      sessionControllers.set(session.id, turnCtrl);

      const task = (async () => {
        const timeoutSignal = AbortSignal.timeout(config.extractTimeoutMs);
        const signal = AbortSignal.any([lifetime.signal, turnCtrl.signal, timeoutSignal]);
        try {
          const provider = createDshLlmProvider(
            llm,
            helpers,
            route,
            session.id,
            config.extractMaxOutputTokens,
          );
          await engine.extractFromTurn(provider, messages, {
            cwd: session.header?.cwd,
            client: 'dsh',
            sessionId: session.id,
            turn,
            signal,
          });
        } catch (error) {
          if (!signal.aborted) {
            extractCtx.logger?.warn?.(`echo-memory: background extraction failed: ${String(error)}`);
          }
        } finally {
          if (sessionControllers.get(session.id) === turnCtrl) {
            sessionControllers.delete(session.id);
          }
        }
      })();

      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    });
  };

  if (config.autoExtract) {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['llm'], (llmCtx) => attachAutoExtract(llmCtx));
    } else if (ctx.llm) {
      attachAutoExtract(ctx);
    }
  }

  return { engine, drain };
}
