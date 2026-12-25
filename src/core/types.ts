import { createHash } from 'node:crypto';
import { basename, resolve } from 'node:path';

export type MemoryCategory =
  | 'profile'
  | 'preference'
  | 'project'
  | 'decision'
  | 'fact'
  | 'ephemeral';

export const MEMORY_CATEGORIES: readonly MemoryCategory[] = [
  'profile',
  'preference',
  'project',
  'decision',
  'fact',
  'ephemeral',
] as const;

export interface MemoryHistoryEntry {
  content: string;
  updatedAt: string;
  reason?: string;
}

export interface MemorySourceInfo {
  client: string;
  sessionId?: string;
  turn?: number;
}

export interface MemoryRecord {
  id: string;
  content: string;
  category: MemoryCategory;
  /** Either `'global'` or `'project:<slug>-<hash>'`. */
  scope: string;
  tags: string[];
  pinned: boolean;
  confidence: number;
  createdAt: string;
  updatedAt: string;
  lastAccessedAt: string;
  accessCount: number;
  /** ISO timestamp after which the record auto-expires; null/undefined means permanent. */
  expiresAt?: string | null;
  source: MemorySourceInfo;
  history?: MemoryHistoryEntry[];
  archived?: boolean;
}

export interface MemoryStoreFile {
  version: 1;
  updatedAt: string;
  memories: MemoryRecord[];
}

export interface SaveMemoryInput {
  content: string;
  category?: MemoryCategory;
  /** `'global'`, a `'project:...'` key, or a workspace directory path (converted automatically when `cwd` is provided). */
  scope?: string;
  cwd?: string;
  tags?: string[];
  pinned?: boolean;
  confidence?: number;
  ttlDays?: number | null;
  source?: MemorySourceInfo;
  /** When set, explicitly updates the given record ID instead of adding a new record. */
  updateId?: string;
  reason?: string;
}

export interface SaveMemoryResult {
  action: 'added' | 'updated' | 'reinforced' | 'blocked';
  record?: MemoryRecord;
  previousContent?: string;
  blockedReason?: string;
  findings?: SecretFinding[];
}

export interface UpdateMemoryInput {
  id: string;
  content?: string;
  category?: MemoryCategory;
  scope?: string;
  tags?: string[];
  pinned?: boolean;
  confidence?: number;
  ttlDays?: number | null;
  reason?: string;
}

export interface SearchMemoriesOptions {
  query: string;
  cwd?: string;
  scope?: string;
  includeAllProjects?: boolean;
  includeArchived?: boolean;
  category?: MemoryCategory;
  limit?: number;
  minScore?: number;
  excludeIds?: ReadonlySet<string>;
}

export interface RetrievalHit {
  record: MemoryRecord;
  score: number;
  reasons: string[];
}

export interface SecretFinding {
  rule: string;
  label: string;
  preview: string;
}

export interface SecretInspectionResult {
  safe: boolean;
  findings: SecretFinding[];
  redactedText: string;
}

export interface RecallTrace {
  kind: 'recall' | 'extract';
  timestamp: string;
  client: string;
  scope: string;
  query?: string;
  hits?: Array<{
    id: string;
    content: string;
    score: number;
    reasons: string[];
  }>;
  pinnedIds?: string[];
  injectedChars?: number;
  extractionActions?: Array<{
    action: string;
    id?: string;
    content?: string;
    reason: string;
  }>;
}

export interface TurnMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ExtractionDecision {
  action: 'ADD' | 'UPDATE' | 'REINFORCE' | 'FORGET';
  targetId?: string;
  content?: string;
  category?: MemoryCategory;
  scope?: 'global' | 'project';
  tags?: string[];
  pinned?: boolean;
  ttlDays?: number | null;
  reason: string;
}

export interface ExtractionOutcome {
  skipped: boolean;
  skipReason?: string;
  decisions: ExtractionDecision[];
  applied: SaveMemoryResult[];
  forgottenIds: string[];
}

export interface MemoryLlmProvider {
  completeJson(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<string>;
}

export interface MemoryEngineConfig {
  dataDir?: string;
  defaultClient?: string;
  maxInjectMemories?: number;
  maxInjectChars?: number;
  maxPinnedChars?: number;
  minScore?: number;
  maxHistoryPerRecord?: number;
  maxTraces?: number;
}

/**
 * Convert a filesystem directory path into a stable, cross-platform project scope key.
 * Example: `C:\Projects\dsh-echo-memory` -> `project:dsh-echo-memory-3f8a1c`
 */
export function normalizeProjectScope(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return 'global';
  if (trimmed === 'global' || trimmed.startsWith('project:')) return trimmed;
  const resolved = resolve(trimmed);
  const canonical =
    process.platform === 'win32'
      ? resolved.replace(/\\/g, '/').toLowerCase()
      : resolved;
  const rawName = basename(resolved) || 'workspace';
  const slug = rawName
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'workspace';
  const shortHash = createHash('sha1').update(canonical).digest('hex').slice(0, 6);
  return `project:${slug}-${shortHash}`;
}

export function resolveEffectiveScope(scope?: string, cwd?: string): string {
  if (scope === 'global') return 'global';
  if (scope === 'project') {
    return cwd ? normalizeProjectScope(cwd) : 'global';
  }
  if (scope && scope.startsWith('project:')) return scope;
  if (scope && scope.trim().length > 0) return normalizeProjectScope(scope);
  return 'global';
}
