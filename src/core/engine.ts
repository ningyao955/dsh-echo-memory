import { isTrivialTurn, runLlmExtraction } from './extractor.ts';
import { retrieveMemories } from './retriever.ts';
import { inspectSecrets } from './secret-guard.ts';
import { MemoryStore, generateMemoryId, isRecordExpired } from './store.ts';
import { textSimilarity } from './tokenizer.ts';
import {
  normalizeProjectScope,
  resolveEffectiveScope,
  type ExtractionOutcome,
  type MemoryCategory,
  type MemoryEngineConfig,
  type MemoryLlmProvider,
  type MemoryRecord,
  type RecallTrace,
  type RetrievalHit,
  type SaveMemoryInput,
  type SaveMemoryResult,
  type SearchMemoriesOptions,
  type TurnMessage,
  type UpdateMemoryInput,
} from './types.ts';

export interface TurnRecallResult {
  text: string;
  hits: RetrievalHit[];
  pinnedRecords: MemoryRecord[];
  trace: RecallTrace;
}

const DEFAULT_EPHEMERAL_TTL_DAYS = 14;

function computeExpiresAt(
  category: MemoryCategory,
  ttlDays: number | null | undefined,
  nowMs: number,
): string | null {
  if (ttlDays === null) return null;
  if (typeof ttlDays === 'number' && Number.isFinite(ttlDays) && ttlDays > 0) {
    return new Date(nowMs + ttlDays * 86_400_000).toISOString();
  }
  if (category === 'ephemeral') {
    return new Date(nowMs + DEFAULT_EPHEMERAL_TTL_DAYS * 86_400_000).toISOString();
  }
  return null;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of tags) {
    const clean = tag.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.slice(0, 8);
}

/**
 * High-level local-first memory engine shared by DSH plugin, MCP server, and DeepSeek CLI Lab.
 */
export class MemoryEngine {
  readonly store: MemoryStore;
  readonly defaultClient: string;
  readonly maxInjectMemories: number;
  readonly maxInjectChars: number;
  readonly maxPinnedChars: number;
  readonly minScore: number;
  readonly maxHistoryPerRecord: number;

  constructor(config: MemoryEngineConfig = {}) {
    this.store = new MemoryStore(config.dataDir, config.maxTraces ?? 100);
    this.defaultClient = config.defaultClient ?? 'echo-memory';
    this.maxInjectMemories = config.maxInjectMemories ?? 6;
    this.maxInjectChars = config.maxInjectChars ?? 2400;
    this.maxPinnedChars = config.maxPinnedChars ?? 1200;
    this.minScore = config.minScore ?? 0.18;
    this.maxHistoryPerRecord = config.maxHistoryPerRecord ?? 5;
  }

  get dataDir(): string {
    return this.store.dataDir;
  }

  /** Save, reinforce, or conflict-update a memory with mandatory secret protection. */
  saveMemory(input: SaveMemoryInput): SaveMemoryResult {
    const content = input.content.trim();
    if (!content) {
      return {
        action: 'blocked',
        blockedReason: '记忆内容不能为空。',
      };
    }

    const secretCheck = inspectSecrets(content);
    if (!secretCheck.safe) {
      const labels = [...new Set(secretCheck.findings.map((f) => f.label))].join('、');
      return {
        action: 'blocked',
        blockedReason: `安全护栏已拦截：检测到敏感信息（${labels}），禁止写入持久记忆。`,
        findings: secretCheck.findings,
      };
    }

    const scope = resolveEffectiveScope(input.scope, input.cwd);
    const category: MemoryCategory = input.category ?? 'fact';
    const tags = normalizeTags(input.tags);
    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    return this.store.transact<SaveMemoryResult>((memories) => {
      // Explicit update by ID
      if (input.updateId) {
        const existing = memories.find((m) => m.id === input.updateId);
        if (existing) {
          const previousContent = existing.content;
          if (previousContent !== content) {
            existing.history = [
              ...(existing.history ?? []),
              {
                content: previousContent,
                updatedAt: existing.updatedAt,
                reason: input.reason ?? 'updated',
              },
            ].slice(-this.maxHistoryPerRecord);
          }
          existing.content = content;
          if (input.category) existing.category = input.category;
          if (input.scope) existing.scope = scope;
          if (tags.length > 0) existing.tags = normalizeTags([...existing.tags, ...tags]);
          if (input.pinned !== undefined) existing.pinned = input.pinned;
          existing.confidence = Math.min(1, Math.max(existing.confidence, input.confidence ?? 0.9));
          existing.updatedAt = nowIso;
          existing.lastAccessedAt = nowIso;
          existing.archived = false;
          if (input.ttlDays !== undefined) {
            existing.expiresAt = computeExpiresAt(existing.category, input.ttlDays, nowMs);
          }
          return { action: 'updated', record: { ...existing }, previousContent };
        }
      }

      // Automatic deduplication within the same scope
      let bestDuplicate: MemoryRecord | undefined;
      let bestSim = 0;
      for (const record of memories) {
        if (record.archived || isRecordExpired(record, nowMs)) continue;
        if (record.scope !== scope) continue;
        if (record.content.trim().toLowerCase() === content.toLowerCase()) {
          bestDuplicate = record;
          bestSim = 1;
          break;
        }
        const sim = textSimilarity(record.content, content);
        if (sim > bestSim) {
          bestSim = sim;
          bestDuplicate = record;
        }
      }

      if (bestDuplicate && bestSim >= 0.78) {
        const previousContent = bestDuplicate.content;
        const contentChanged = previousContent.trim() !== content;
        if (contentChanged && content.length >= previousContent.length) {
          bestDuplicate.history = [
            ...(bestDuplicate.history ?? []),
            {
              content: previousContent,
              updatedAt: bestDuplicate.updatedAt,
              reason: input.reason ?? 'merged similar memory',
            },
          ].slice(-this.maxHistoryPerRecord);
          bestDuplicate.content = content;
        }
        bestDuplicate.confidence = Number(Math.min(1, bestDuplicate.confidence + 0.05).toFixed(2));
        bestDuplicate.tags = normalizeTags([...bestDuplicate.tags, ...tags]);
        if (input.pinned !== undefined) bestDuplicate.pinned = input.pinned;
        bestDuplicate.updatedAt = nowIso;
        bestDuplicate.lastAccessedAt = nowIso;
        return {
          action: contentChanged && content.length >= previousContent.length ? 'updated' : 'reinforced',
          record: { ...bestDuplicate },
          previousContent,
        };
      }

      const record: MemoryRecord = {
        id: generateMemoryId(),
        content,
        category,
        scope,
        tags,
        pinned: input.pinned ?? (category === 'profile' && scope === 'global'),
        confidence: Math.max(0.1, Math.min(1, input.confidence ?? 0.85)),
        createdAt: nowIso,
        updatedAt: nowIso,
        lastAccessedAt: nowIso,
        accessCount: 0,
        expiresAt: computeExpiresAt(category, input.ttlDays, nowMs),
        source: input.source ?? { client: this.defaultClient },
      };

      memories.push(record);
      return { action: 'added', record: { ...record } };
    });
  }

  /** Explicitly update an existing memory by ID (preserves previous revision in history). */
  updateMemory(input: UpdateMemoryInput): SaveMemoryResult {
    if (input.content !== undefined) {
      const secretCheck = inspectSecrets(input.content);
      if (!secretCheck.safe) {
        const labels = [...new Set(secretCheck.findings.map((f) => f.label))].join('、');
        return {
          action: 'blocked',
          blockedReason: `安全护栏已拦截：检测到敏感信息（${labels}），拒绝更新。`,
          findings: secretCheck.findings,
        };
      }
    }

    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);

    return this.store.transact<SaveMemoryResult>((memories) => {
      const target = memories.find((m) => m.id === input.id);
      if (!target) {
        return { action: 'blocked', blockedReason: `未找到记忆 ID: ${input.id}` };
      }

      const previousContent = target.content;
      if (input.content !== undefined) {
        const nextContent = input.content.trim();
        if (!nextContent) {
          return { action: 'blocked', blockedReason: '更新后的记忆内容不能为空。' };
        }
        if (nextContent !== previousContent) {
          target.history = [
            ...(target.history ?? []),
            {
              content: previousContent,
              updatedAt: target.updatedAt,
              reason: input.reason ?? 'manual update',
            },
          ].slice(-this.maxHistoryPerRecord);
          target.content = nextContent;
        }
      }

      if (input.category) target.category = input.category;
      if (input.scope) target.scope = resolveEffectiveScope(input.scope);
      if (input.tags) target.tags = normalizeTags(input.tags);
      if (input.pinned !== undefined) target.pinned = input.pinned;
      if (input.confidence !== undefined) {
        target.confidence = Math.max(0.1, Math.min(1, input.confidence));
      }
      if (input.ttlDays !== undefined) {
        target.expiresAt = computeExpiresAt(target.category, input.ttlDays, nowMs);
      }
      target.updatedAt = nowIso;
      target.lastAccessedAt = nowIso;
      target.archived = false;

      return { action: 'updated', record: { ...target }, previousContent };
    });
  }

  /** Reinforce an existing memory's confidence and recency without duplicating it. */
  reinforceMemory(id: string): SaveMemoryResult {
    const nowIso = new Date().toISOString();
    return this.store.transact<SaveMemoryResult>((memories) => {
      const target = memories.find((m) => m.id === id);
      if (!target) {
        return { action: 'blocked', blockedReason: `未找到记忆 ID: ${id}` };
      }
      target.confidence = Number(Math.min(1, target.confidence + 0.05).toFixed(2));
      target.updatedAt = nowIso;
      target.lastAccessedAt = nowIso;
      target.archived = false;
      return { action: 'reinforced', record: { ...target } };
    });
  }

  /** Permanently forget a memory by exact ID, or by matching query when `id` is omitted. */
  forgetMemory(options: { id?: string; query?: string }): { removed: MemoryRecord[] } {
    return this.store.transact<{ removed: MemoryRecord[] }>((memories) => {
      const removed: MemoryRecord[] = [];
      if (options.id) {
        const idx = memories.findIndex((m) => m.id === options.id);
        if (idx >= 0) {
          removed.push(...memories.splice(idx, 1));
        }
        return { removed };
      }

      if (options.query && options.query.trim()) {
        const hits = retrieveMemories(memories, {
          query: options.query,
          includeAllProjects: true,
          includeArchived: true,
          limit: 5,
          minScore: 0.35,
        });
        const hitIds = new Set(hits.map((h) => h.record.id));
        for (let i = memories.length - 1; i >= 0; i -= 1) {
          if (hitIds.has(memories[i]!.id)) {
            removed.push(...memories.splice(i, 1));
          }
        }
      }
      return { removed };
    });
  }

  searchMemories(options: SearchMemoriesOptions): RetrievalHit[] {
    const records = this.store.list(options.includeArchived ?? false);
    return retrieveMemories(records, options);
  }

  listMemories(options?: {
    cwd?: string;
    scope?: string;
    category?: MemoryCategory;
    includeArchived?: boolean;
    includeAllProjects?: boolean;
  }): MemoryRecord[] {
    const records = this.store.list(options?.includeArchived ?? false);
    const activeProject = options?.cwd ? normalizeProjectScope(options.cwd) : null;
    const includeAll = options?.includeAllProjects ?? true;
    return records
      .filter((m) => {
        if (options?.category && m.category !== options.category) return false;
        if (options?.scope) {
          const resolved = resolveEffectiveScope(options.scope, options.cwd);
          return m.scope === resolved;
        }
        if (!includeAll && m.scope !== 'global' && m.scope !== activeProject) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }

  /**
   * Render standing pinned memories for system prompt injection.
   * Bounded by `maxPinnedChars`; safe literal text (caller sets `interpolate: false` in DSH).
   */
  renderPinnedPrompt(cwd?: string, maxChars = this.maxPinnedChars): {
    text: string;
    pinnedIds: string[];
  } {
    const projectScope = cwd ? normalizeProjectScope(cwd) : null;
    const pinned = this.store
      .list(false)
      .filter((m) => m.pinned && (m.scope === 'global' || (projectScope !== null && m.scope === projectScope)))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    if (pinned.length === 0) return { text: '', pinnedIds: [] };

    const lines: string[] = [];
    const pinnedIds: string[] = [];
    let usedChars = 0;

    for (const m of pinned) {
      const scopeTag = m.scope === 'global' ? 'global' : 'project';
      const line = `- [${m.id} | ${m.category} | ${scopeTag} | ${m.updatedAt.slice(0, 10)}] ${m.content}`;
      if (usedChars + line.length + 1 > maxChars && lines.length > 0) break;
      lines.push(line);
      pinnedIds.push(m.id);
      usedChars += line.length + 1;
    }

    return {
      text: lines.join('\n'),
      pinnedIds,
    };
  }

  /**
   * Build the per-turn recalled memory snippet for application-layer injection.
   * Fast, lock-free read + diagnostic trace append.
   */
  buildTurnRecall(
    userInput: string,
    options: {
      cwd?: string;
      client?: string;
      excludeIds?: ReadonlySet<string>;
      includePinned?: boolean;
      maxMemories?: number;
      maxChars?: number;
      minScore?: number;
      recordTrace?: boolean;
    } = {},
  ): TurnRecallResult {
    const maxMemories = options.maxMemories ?? this.maxInjectMemories;
    const maxChars = options.maxChars ?? this.maxInjectChars;
    const minScore = options.minScore ?? this.minScore;
    const projectScope = options.cwd ? normalizeProjectScope(options.cwd) : null;
    const client = options.client ?? this.defaultClient;

    const active = this.store.list(false);
    const pinnedRecords = options.includePinned
      ? active.filter(
          (m) =>
            m.pinned &&
            !options.excludeIds?.has(m.id) &&
            (m.scope === 'global' || (projectScope !== null && m.scope === projectScope)),
        )
      : [];

    const excludeSet = new Set<string>(options.excludeIds ?? []);
    for (const p of pinnedRecords) excludeSet.add(p.id);

    const hits = retrieveMemories(active, {
      query: userInput,
      cwd: options.cwd,
      includeAllProjects: false,
      limit: maxMemories,
      minScore,
      excludeIds: excludeSet,
    });

    const lines: string[] = [];
    let usedChars = 0;
    const header =
      '<echo-memory-recall>\n以下是从本地长期记忆库自动召回的相关背景（仅供自然参考，若用户当前发言与旧记忆冲突，以用户最新表述为准）：';
    const footer = '</echo-memory-recall>';

    const includedPinned: MemoryRecord[] = [];
    const includedHits: RetrievalHit[] = [];

    for (const record of pinnedRecords) {
      const line = `- [核心/${record.id} | ${record.category} | ${record.updatedAt.slice(0, 10)}] ${record.content}`;
      if (usedChars + line.length + 1 > maxChars && lines.length > 0) break;
      lines.push(line);
      includedPinned.push(record);
      usedChars += line.length + 1;
    }

    for (const hit of hits) {
      const scopeLabel = hit.record.scope === 'global' ? '全局' : '本项目';
      const line = `- [${hit.record.id} | ${hit.record.category} | ${scopeLabel} | score:${hit.score.toFixed(2)} | ${hit.record.updatedAt.slice(0, 10)}] ${hit.record.content}`;
      if (usedChars + line.length + 1 > maxChars && lines.length > 0) break;
      lines.push(line);
      includedHits.push(hit);
      usedChars += line.length + 1;
    }

    const text = lines.length > 0 ? `${header}\n${lines.join('\n')}\n${footer}` : '';

    const trace: RecallTrace = {
      kind: 'recall',
      timestamp: new Date().toISOString(),
      client,
      scope: projectScope ?? 'global',
      query: userInput.slice(0, 200),
      pinnedIds: includedPinned.map((m) => m.id),
      hits: includedHits.map((h) => ({
        id: h.record.id,
        content: h.record.content,
        score: h.score,
        reasons: h.reasons,
      })),
      injectedChars: text.length,
    };

    if (options.recordTrace !== false) {
      this.store.appendTrace(trace);
    }

    return {
      text,
      hits: includedHits,
      pinnedRecords: includedPinned,
      trace,
    };
  }

  /**
   * Run the full Extraction + Anti-Rot Merge step for a completed conversation turn.
   */
  async extractFromTurn(
    llm: MemoryLlmProvider,
    messages: readonly TurnMessage[],
    options: {
      cwd?: string;
      client?: string;
      sessionId?: string;
      turn?: number;
      signal?: AbortSignal;
      recordTrace?: boolean;
    } = {},
  ): Promise<ExtractionOutcome> {
    const check = isTrivialTurn(messages);
    if (check.trivial) {
      return {
        skipped: true,
        skipReason: check.reason,
        decisions: [],
        applied: [],
        forgottenIds: [],
      };
    }

    const client = options.client ?? this.defaultClient;
    const projectScope = options.cwd ? normalizeProjectScope(options.cwd) : null;
    const active = this.store.list(false);

    // Gather existing candidates: all scoped pinned + top 12 lexical matches for conflict comparison
    const userCombined = messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .join('\n');

    const candidateMap = new Map<string, MemoryRecord>();
    for (const m of active) {
      if (m.pinned && (m.scope === 'global' || m.scope === projectScope)) {
        candidateMap.set(m.id, m);
      }
    }
    const related = retrieveMemories(active, {
      query: userCombined,
      cwd: options.cwd,
      includeAllProjects: false,
      limit: 12,
      minScore: 0.08,
    });
    for (const hit of related) {
      candidateMap.set(hit.record.id, hit.record);
    }
    // Also add latest 6 memories so recent context can be updated even when wording shifts
    const recent = [...active]
      .filter((m) => m.scope === 'global' || m.scope === projectScope)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, 6);
    for (const m of recent) {
      candidateMap.set(m.id, m);
    }

    const decisions = await runLlmExtraction(
      llm,
      messages,
      [...candidateMap.values()],
      Boolean(projectScope),
      options.signal,
    );

    const applied: SaveMemoryResult[] = [];
    const forgottenIds: string[] = [];

    for (const decision of decisions) {
      if (decision.action === 'FORGET' && decision.targetId) {
        const res = this.forgetMemory({ id: decision.targetId });
        for (const r of res.removed) forgottenIds.push(r.id);
        continue;
      }

      if (decision.action === 'REINFORCE' && decision.targetId) {
        applied.push(this.reinforceMemory(decision.targetId));
        continue;
      }

      if ((decision.action === 'ADD' || decision.action === 'UPDATE') && decision.content) {
        const result = this.saveMemory({
          content: decision.content,
          category: decision.category,
          scope: decision.scope === 'project' ? 'project' : 'global',
          cwd: options.cwd,
          tags: decision.tags,
          pinned: decision.pinned,
          ttlDays: decision.ttlDays,
          updateId: decision.action === 'UPDATE' ? decision.targetId : undefined,
          reason: decision.reason,
          source: {
            client,
            sessionId: options.sessionId,
            turn: options.turn,
          },
        });
        applied.push(result);
      }
    }

    if (options.recordTrace !== false && (applied.length > 0 || forgottenIds.length > 0)) {
      this.store.appendTrace({
        kind: 'extract',
        timestamp: new Date().toISOString(),
        client,
        scope: projectScope ?? 'global',
        extractionActions: [
          ...applied.map((r) => ({
            action: r.action,
            id: r.record?.id,
            content: r.record?.content ?? r.blockedReason,
            reason: r.previousContent ? `updated from: ${r.previousContent}` : r.action,
          })),
          ...forgottenIds.map((id) => ({
            action: 'forgotten',
            id,
            reason: 'user requested forget',
          })),
        ],
      });
    }

    return {
      skipped: false,
      decisions,
      applied,
      forgottenIds,
    };
  }

  getMarkdownMirror(): string {
    return this.store.renderMarkdown();
  }

  getRecentTraces(limit = 20): RecallTrace[] {
    return this.store.readRecentTraces(limit);
  }

  getStats(): {
    dataDir: string;
    total: number;
    active: number;
    archived: number;
    pinned: number;
    byCategory: Record<string, number>;
    byScope: Record<string, number>;
  } {
    const all = this.store.list(true);
    const nowMs = Date.now();
    const active = all.filter((m) => !m.archived && !isRecordExpired(m, nowMs));
    const byCategory: Record<string, number> = {};
    const byScope: Record<string, number> = {};
    let pinned = 0;

    for (const m of active) {
      if (m.pinned) pinned += 1;
      byCategory[m.category] = (byCategory[m.category] ?? 0) + 1;
      byScope[m.scope] = (byScope[m.scope] ?? 0) + 1;
    }

    return {
      dataDir: this.store.dataDir,
      total: all.length,
      active: active.length,
      archived: all.length - active.length,
      pinned,
      byCategory,
      byScope,
    };
  }
}
