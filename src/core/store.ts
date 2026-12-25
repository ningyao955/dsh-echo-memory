import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MemoryCategory, MemoryRecord, MemoryStoreFile, RecallTrace } from './types.ts';

const STORE_FILE = 'memories.json';
const BACKUP_FILE = 'memories.json.bak';
const MARKDOWN_FILE = 'MEMORY.md';
const TRACE_FILE = 'traces.jsonl';
const LOCK_FILE = 'memories.lock';
const STALE_LOCK_MS = 5000;
const LOCK_TIMEOUT_MS = 4000;

export function defaultDataDir(): string {
  const fromEnv = process.env['ECHO_MEMORY_DIR']?.trim();
  if (fromEnv) return resolve(fromEnv);
  return join(homedir(), '.echo-memory');
}

export function generateMemoryId(): string {
  return `mem_${randomBytes(4).toString('hex')}`;
}

export function isRecordExpired(record: MemoryRecord, nowMs = Date.now()): boolean {
  if (!record.expiresAt) return false;
  const ts = Date.parse(record.expiresAt);
  return Number.isFinite(ts) && ts <= nowMs;
}

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  profile: '身份画像 (Profile)',
  preference: '个人偏好 (Preferences)',
  project: '项目上下文 (Project Context)',
  decision: '重要决策 (Decisions)',
  fact: '长期事实 (Facts)',
  ephemeral: '短期动态 (Ephemeral / TTL)',
};

const CATEGORY_ORDER: readonly MemoryCategory[] = [
  'profile',
  'preference',
  'decision',
  'project',
  'fact',
  'ephemeral',
];

function sleepSync(ms: number): void {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * Atomic JSON store with cross-process lockfile safety, rolling backup,
 * human-readable MEMORY.md mirror, and bounded trace log.
 */
export class MemoryStore {
  readonly dataDir: string;
  readonly storePath: string;
  readonly backupPath: string;
  readonly markdownPath: string;
  readonly tracePath: string;
  readonly lockPath: string;
  private readonly maxTraces: number;

  constructor(dataDir?: string, maxTraces = 100) {
    this.dataDir = resolve(dataDir ?? defaultDataDir());
    this.storePath = join(this.dataDir, STORE_FILE);
    this.backupPath = join(this.dataDir, BACKUP_FILE);
    this.markdownPath = join(this.dataDir, MARKDOWN_FILE);
    this.tracePath = join(this.dataDir, TRACE_FILE);
    this.lockPath = join(this.dataDir, LOCK_FILE);
    this.maxTraces = maxTraces;
  }

  ensureDir(): void {
    mkdirSync(this.dataDir, { recursive: true });
  }

  /** Acquire an advisory lockfile so multiple AI clients (DSH + MCP) never corrupt the JSON store. */
  withLock<T>(fn: () => T): T {
    this.ensureDir();
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    let fd: number | null = null;

    while (fd === null) {
      try {
        fd = openSync(this.lockPath, 'wx');
        writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw error;

        // Clear stale lock left behind by a crashed process
        try {
          const info = statSync(this.lockPath);
          if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
            unlinkSync(this.lockPath);
            continue;
          }
        } catch {
          continue;
        }

        if (Date.now() >= deadline) {
          throw new Error(`echo-memory: timed out waiting for store lock at ${this.lockPath}`);
        }
        sleepSync(20 + Math.floor(Math.random() * 25));
      }
    }

    try {
      return fn();
    } finally {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(this.lockPath);
      } catch {
        // ignore
      }
    }
  }

  loadRaw(): MemoryStoreFile {
    if (!existsSync(this.storePath)) {
      return {
        version: 1,
        updatedAt: new Date().toISOString(),
        memories: [],
      };
    }
    const raw = readFileSync(this.storePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<MemoryStoreFile>;
    if (!parsed || !Array.isArray(parsed.memories)) {
      throw new Error(`echo-memory: invalid store format in ${this.storePath}`);
    }
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      memories: parsed.memories,
    };
  }

  /** Read active (non-archived, non-expired) memories, or all records when `includeInactive` is true. */
  list(includeInactive = false): MemoryRecord[] {
    const file = this.loadRaw();
    if (includeInactive) return file.memories;
    const now = Date.now();
    return file.memories.filter((m) => !m.archived && !isRecordExpired(m, now));
  }

  /** Atomically mutate the store under cross-process lock and regenerate MEMORY.md. */
  transact<T>(mutator: (memories: MemoryRecord[]) => T): T {
    return this.withLock(() => {
      const store = this.loadRaw();
      const now = Date.now();
      // Lazily mark expired ephemeral records as archived
      for (const m of store.memories) {
        if (!m.archived && isRecordExpired(m, now)) {
          m.archived = true;
        }
      }

      const result = mutator(store.memories);
      store.updatedAt = new Date().toISOString();
      this.writeStoreAtomic(store);
      this.writeMarkdownMirror(store);
      return result;
    });
  }

  private writeStoreAtomic(store: MemoryStoreFile): void {
    this.ensureDir();
    if (existsSync(this.storePath)) {
      try {
        copyFileSync(this.storePath, this.backupPath);
      } catch {
        // best-effort backup
      }
    }
    const tmpPath = join(
      this.dataDir,
      `${STORE_FILE}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`,
    );
    writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, this.storePath);
  }

  renderMarkdown(store?: MemoryStoreFile): string {
    const data = store ?? this.loadRaw();
    const now = Date.now();
    const active = data.memories.filter((m) => !m.archived && !isRecordExpired(m, now));
    const archivedCount = data.memories.length - active.length;

    const lines: string[] = [
      '# Echo Memory — 全局跨对话记忆镜像',
      '',
      `> 存储路径：\`${this.dataDir}\`  `,
      `> 活跃记忆：**${active.length}** 条｜已归档/过期：**${archivedCount}** 条｜更新时间：\`${data.updatedAt}\``,
      '',
    ];

    if (active.length === 0) {
      lines.push('_当前暂无记忆。在任意接入的 AI 中对话或调用 `memory_save` 即可开始积累。_', '');
      return lines.join('\n');
    }

    const pinned = active.filter((m) => m.pinned);
    if (pinned.length > 0) {
      lines.push('## 📌 置顶核心记忆 (Pinned)', '');
      for (const m of pinned) {
        lines.push(this.formatMarkdownRecord(m));
      }
      lines.push('');
    }

    for (const category of CATEGORY_ORDER) {
      const items = active
        .filter((m) => !m.pinned && m.category === category)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      if (items.length === 0) continue;
      lines.push(`## ${CATEGORY_LABELS[category]}`, '');
      for (const m of items) {
        lines.push(this.formatMarkdownRecord(m));
      }
      lines.push('');
    }

    return lines.join('\n');
  }

  private formatMarkdownRecord(m: MemoryRecord): string {
    const meta: string[] = [
      `id:\`${m.id}\``,
      `scope:\`${m.scope}\``,
      `conf:${m.confidence.toFixed(2)}`,
      `date:${m.updatedAt.slice(0, 10)}`,
    ];
    if (m.tags.length > 0) {
      meta.push(`tags:${m.tags.join(',')}`);
    }
    if (m.expiresAt) {
      meta.push(`expires:${m.expiresAt.slice(0, 10)}`);
    }
    if (m.history && m.history.length > 0) {
      meta.push(`revisions:${m.history.length}`);
    }
    return `- ${m.content}  \n  <sub>${meta.join(' · ')}</sub>`;
  }

  private writeMarkdownMirror(store: MemoryStoreFile): void {
    const md = this.renderMarkdown(store);
    const tmpPath = join(
      this.dataDir,
      `${MARKDOWN_FILE}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`,
    );
    writeFileSync(tmpPath, md, 'utf8');
    renameSync(tmpPath, this.markdownPath);
  }

  appendTrace(trace: RecallTrace): void {
    try {
      this.ensureDir();
      appendFileSync(this.tracePath, `${JSON.stringify(trace)}\n`, 'utf8');
      this.trimTracesIfNeeded();
    } catch {
      // Trace logging is diagnostic only and must never fail a turn.
    }
  }

  readRecentTraces(limit = 20): RecallTrace[] {
    if (!existsSync(this.tracePath)) return [];
    const lines = readFileSync(this.tracePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    const slice = lines.slice(-Math.max(1, limit));
    const traces: RecallTrace[] = [];
    for (const line of slice) {
      try {
        traces.push(JSON.parse(line) as RecallTrace);
      } catch {
        // skip malformed line
      }
    }
    return traces;
  }

  private trimTracesIfNeeded(): void {
    if (!existsSync(this.tracePath)) return;
    const lines = readFileSync(this.tracePath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    if (lines.length <= this.maxTraces * 2) return;
    const trimmed = `${lines.slice(-this.maxTraces).join('\n')}\n`;
    writeFileSync(this.tracePath, trimmed, 'utf8');
  }
}
