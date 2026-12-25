#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import {
  MemoryEngine,
  type MemoryLlmProvider,
  type TurnMessage,
} from '../core/index.ts';

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface LabConfig {
  dataDir?: string;
  cwd?: string;
  apiKey?: string;
  baseUrl: string;
  model: string;
  mock: boolean;
}

function parseLabArgs(argv: readonly string[]): LabConfig & { help: boolean } {
  let dataDir: string | undefined;
  let cwd: string | undefined = process.cwd();
  let model = process.env['DEEPSEEK_MODEL']?.trim() || 'deepseek-chat';
  let baseUrl = process.env['DEEPSEEK_BASE_URL']?.trim() || 'https://api.deepseek.com';
  let mock = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i];
    } else if (arg === '--cwd' && argv[i + 1]) {
      cwd = argv[++i];
    } else if (arg === '--model' && argv[i + 1]) {
      model = argv[++i]!;
    } else if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i]!;
    } else if (arg === '--mock') {
      mock = true;
    }
  }

  return {
    dataDir,
    cwd,
    apiKey: process.env['DEEPSEEK_API_KEY']?.trim(),
    baseUrl: baseUrl.replace(/\/+$/, ''),
    model,
    mock,
    help,
  };
}

class DeepSeekApiClient implements MemoryLlmProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly model: string;

  constructor(apiKey: string, baseUrl: string, model: string) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.model = model;
  }

  async chat(
    messages: readonly ChatMessage[],
    options: { jsonMode?: boolean; maxTokens?: number; temperature?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        temperature: options.temperature ?? 0.3,
        max_tokens: options.maxTokens ?? 1200,
        ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: options.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`DeepSeek API HTTP ${res.status}: ${body.slice(0, 300)}`);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return data.choices?.[0]?.message?.content?.trim() ?? '';
  }

  async completeJson(
    systemPrompt: string,
    userPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.chat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { jsonMode: true, maxTokens: 900, temperature: 0.1, signal },
    );
  }
}

/**
 * Deterministic offline mock LLM so users can immediately inspect the full 5-step
 * retrieve -> inject -> reply -> extract -> update loop before supplying DEEPSEEK_API_KEY.
 */
class MockLabLlm implements MemoryLlmProvider {
  async chat(messages: readonly ChatMessage[]): Promise<string> {
    const sys = messages.find((m) => m.role === 'system')?.content ?? '';
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const recallMatch = lastUser.match(/<echo-memory-recall>[\s\S]*?<\/echo-memory-recall>/);
    const hasMemory = Boolean(recallMatch || sys.includes('置顶核心记忆'));
    return hasMemory
      ? `[Mock DeepSeek 回复] 已结合注入的跨对话记忆收到你的消息！你刚才说的是：「${lastUser.replace(/<echo-memory-recall>[\s\S]*?<\/echo-memory-recall>/g, '').trim()}」`
      : `[Mock DeepSeek 回复] 收到你的消息（本轮暂无召回记忆）。你可以试着告诉我你的称呼或偏好，再输入 /new 开新对话测试跨对话召回！`;
  }

  async completeJson(_systemPrompt: string, userPrompt: string): Promise<string> {
    const payload = JSON.parse(userPrompt) as {
      existingMemories: Array<{ id: string; content: string; category: string }>;
      latestTurn: TurnMessage[];
    };
    const userText = payload.latestTurn
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .join('\n');

    const decisions: Array<Record<string, unknown>> = [];

    const nameMatch = userText.match(/(?:叫我|称呼我(?:为)?|我的名字是|我是)\s*([^\s，。！!？?]{2,12})/);
    if (nameMatch?.[1]) {
      const existingName = payload.existingMemories.find(
        (m) => m.category === 'profile' && /称呼|名字/.test(m.content),
      );
      decisions.push({
        action: existingName ? 'UPDATE' : 'ADD',
        targetId: existingName?.id,
        content: `用户希望被称为「${nameMatch[1]}」`,
        category: 'profile',
        scope: 'global',
        tags: ['称呼', '名字', nameMatch[1]],
        pinned: true,
        ttlDays: null,
        reason: existingName ? '更新用户称呼' : '记录用户称呼',
      });
    }

    const isQuestion = /[?？]|(?:什么|哪个|怎么|吗|呢)/.test(userText);
    const prefMatch =
      !nameMatch && !isQuestion
        ? userText.match(/(?:我喜欢|我偏好|以后(?:请)?|习惯)\s*(.{3,80})/)
        : null;
    if (prefMatch?.[1]) {
      decisions.push({
        action: 'ADD',
        content: `用户偏好：${prefMatch[1].replace(/[。！!]+$/, '')}`,
        category: 'preference',
        scope: 'global',
        tags: ['偏好', '风格'],
        pinned: false,
        ttlDays: null,
        reason: '记录用户明确表达的偏好',
      });
    }

    const rememberMatch = userText.match(/(?:记住|记一下)[:：\s]*(.{3,100})/);
    if (rememberMatch?.[1] && decisions.length === 0) {
      decisions.push({
        action: 'ADD',
        content: rememberMatch[1].trim(),
        category: 'fact',
        scope: 'global',
        tags: ['手动记录'],
        pinned: false,
        ttlDays: null,
        reason: '用户主动要求记住',
      });
    }

    return JSON.stringify({ decisions });
  }
}

async function main(): Promise<void> {
  const cfg = parseLabArgs(process.argv.slice(2));
  if (cfg.help) {
    stdout.write(
      [
        'echo-memory-lab — Interactive DeepSeek Verification Lab for Echo Memory',
        '',
        'Usage: echo-memory-lab [options]',
        '',
        'Environment:',
        '  DEEPSEEK_API_KEY    DeepSeek API key (or run with --mock offline)',
        '  DEEPSEEK_MODEL      Model name (default: deepseek-chat)',
        '  DEEPSEEK_BASE_URL   API base URL (default: https://api.deepseek.com)',
        '  ECHO_MEMORY_DIR     Shared memory directory (default: ~/.echo-memory)',
        '',
        'Options:',
        '  --mock              Run offline deterministic mock LLM (no API key required)',
        '  --data-dir <path>   Override memory storage directory',
        '  --cwd <path>        Set active project scope directory',
        '  --model <name>      Override model name',
        '  -h, --help          Show help',
        '',
      ].join('\n'),
    );
    return;
  }

  const useMock = cfg.mock || !cfg.apiKey;
  if (!cfg.mock && !cfg.apiKey) {
    stdout.write(
      '⚠ 未检测到环境变量 DEEPSEEK_API_KEY，已自动切换到 --mock 离线演练模式。\n' +
        '  如需连接真实 DeepSeek API，请设置 $env:DEEPSEEK_API_KEY="sk-..." 后重新运行。\n\n',
    );
  }

  const engine = new MemoryEngine({
    dataDir: cfg.dataDir,
    defaultClient: useMock ? 'deepseek-lab-mock' : 'deepseek-lab',
  });

  const llm = useMock
    ? new MockLabLlm()
    : new DeepSeekApiClient(cfg.apiKey!, cfg.baseUrl, cfg.model);

  let sessionNum = 1;
  let history: ChatMessage[] = [];

  stdout.write('============================================================\n');
  stdout.write('  Echo Memory · DeepSeek 跨对话记忆透明验证台\n');
  stdout.write(`  模式: ${useMock ? 'Offline Mock' : `DeepSeek API (${cfg.model})`}\n`);
  stdout.write(`  记忆库: ${engine.dataDir}\n`);
  stdout.write(`  命令: /new(开新对话) /memories /search <词> /forget <id> /pin <id> /md /traces /quit\n`);
  stdout.write('============================================================\n\n');

  const isInteractive = Boolean(stdin.isTTY);
  const rl = createInterface({ input: stdin, output: isInteractive ? stdout : undefined });
  const queuedLines: string[] = [];
  let closed = false;
  let waitingResolve: ((line: string | null) => void) | null = null;

  if (!isInteractive) {
    rl.on('line', (line) => {
      if (waitingResolve) {
        const resolveFn = waitingResolve;
        waitingResolve = null;
        resolveFn(line);
      } else {
        queuedLines.push(line);
      }
    });
    rl.on('close', () => {
      closed = true;
      if (waitingResolve) {
        const resolveFn = waitingResolve;
        waitingResolve = null;
        resolveFn(null);
      }
    });
  }

  const nextLine = async (): Promise<string | null> => {
    if (isInteractive) {
      try {
        return await rl.question(`[会话#${sessionNum}] 你 > `);
      } catch {
        return null;
      }
    }
    if (queuedLines.length > 0) {
      const line = queuedLines.shift()!;
      stdout.write(`[会话#${sessionNum}] 你 > ${line}\n`);
      return line;
    }
    if (closed) return null;
    const line = await new Promise<string | null>((resolveFn) => {
      waitingResolve = resolveFn;
    });
    if (line !== null) {
      stdout.write(`[会话#${sessionNum}] 你 > ${line}\n`);
    }
    return line;
  };
  try {
    while (true) {
      const raw = await nextLine();
      if (raw === null) break;
      const input = raw.trim();
      if (!input) continue;

      if (input === '/quit' || input === '/exit') break;

      if (input === '/new') {
        sessionNum += 1;
        history = [];
        stdout.write(`\n--- ✨ 已开启全新会话 #${sessionNum}（历史聊天已清空，测试跨对话记忆召回）---\n\n`);
        continue;
      }

      if (input === '/memories') {
        const list = engine.listMemories();
        stdout.write(`\n📚 当前活跃记忆（共 ${list.length} 条）：\n`);
        for (const m of list) {
          const pinMark = m.pinned ? '📌 ' : '   ';
          const rev = m.history?.length ? ` [历史修订:${m.history.length}]` : '';
          const ttl = m.expiresAt ? ` [过期:${m.expiresAt.slice(0, 10)}]` : '';
          stdout.write(
            `${pinMark}${m.id} (${m.category} | ${m.scope} | conf:${m.confidence.toFixed(2)})${rev}${ttl}\n     ${m.content}\n`,
          );
        }
        stdout.write('\n');
        continue;
      }

      if (input.startsWith('/search ')) {
        const q = input.slice(8).trim();
        const hits = engine.searchMemories({ query: q, cwd: cfg.cwd, includeAllProjects: true, limit: 8 });
        stdout.write(`\n🔍 检索「${q}」命中 ${hits.length} 条：\n`);
        for (const h of hits) {
          stdout.write(
            `  - ${h.record.id} [score=${h.score.toFixed(2)}] ${h.record.content}\n    原因: ${h.reasons.join(' | ')}\n`,
          );
        }
        stdout.write('\n');
        continue;
      }

      if (input.startsWith('/forget ')) {
        const target = input.slice(8).trim();
        const res = target.startsWith('mem_')
          ? engine.forgetMemory({ id: target })
          : engine.forgetMemory({ query: target });
        stdout.write(`\n🗑 已遗忘 ${res.removed.length} 条记忆。\n\n`);
        continue;
      }

      if (input.startsWith('/pin ') || input.startsWith('/unpin ')) {
        const pinned = input.startsWith('/pin ');
        const id = input.replace(/^\/(?:un)?pin\s+/, '').trim();
        const res = engine.updateMemory({ id, pinned, reason: pinned ? 'user pinned' : 'user unpinned' });
        stdout.write(
          res.action === 'blocked'
            ? `\n❌ ${res.blockedReason}\n\n`
            : `\n✅ 已${pinned ? '置顶' : '取消置顶'} ${id}\n\n`,
        );
        continue;
      }

      if (input === '/md') {
        stdout.write(`\n${engine.getMarkdownMirror()}\n`);
        continue;
      }

      if (input === '/traces') {
        const traces = engine.getRecentTraces(10);
        stdout.write(`\n🧾 最近 ${traces.length} 条溯源记录：\n${JSON.stringify(traces, null, 2)}\n\n`);
        continue;
      }

      // === STEP 1 & 2: RETRIEVE + INJECT ===
      const pinned = engine.renderPinnedPrompt(cfg.cwd);
      const recall = engine.buildTurnRecall(input, {
        cwd: cfg.cwd,
        excludeIds: new Set(pinned.pinnedIds),
      });

      stdout.write('\n┌─ [1. 检索与注入溯源]\n');
      stdout.write(`│ 置顶核心记忆: ${pinned.pinnedIds.length} 条\n`);
      if (recall.hits.length === 0) {
        stdout.write('│ 动态召回命中: 0 条\n');
      } else {
        for (const hit of recall.hits) {
          stdout.write(
            `│ 命中 ${hit.record.id} (score=${hit.score.toFixed(2)}): ${hit.record.content}\n│   └─ ${hit.reasons.join(' · ')}\n`,
          );
        }
      }
      stdout.write('└────────────────────────────────────────\n');

      const systemParts = [
        '你是一个有跨对话长期记忆的中文 AI 助手。请自然地运用记忆背景，不要生硬背诵标签或 ID。',
      ];
      if (pinned.text) {
        systemParts.push(`\n## 置顶核心记忆\n${pinned.text}`);
      }

      const modelUserContent = recall.text ? `${recall.text}\n\n${input}` : input;
      const requestMessages: ChatMessage[] = [
        { role: 'system', content: systemParts.join('\n') },
        ...history,
        { role: 'user', content: modelUserContent },
      ];

      // === STEP 3: CHAT COMPLETION ===
      let reply: string;
      try {
        reply = await llm.chat(requestMessages);
      } catch (error) {
        stdout.write(`\n❌ 调用模型失败: ${(error as Error).message}\n\n`);
        continue;
      }

      history.push({ role: 'user', content: input });
      history.push({ role: 'assistant', content: reply });
      if (history.length > 20) history = history.slice(-20);

      stdout.write(`\nAI > ${reply}\n`);

      // === STEP 4 & 5: EXTRACT & ANTI-ROT UPDATE ===
      try {
        const outcome = await engine.extractFromTurn(
          llm,
          [
            { role: 'user', content: input },
            { role: 'assistant', content: reply },
          ],
          { cwd: cfg.cwd, sessionId: `lab-${sessionNum}` },
        );

        stdout.write('\n┌─ [2. 本轮提取与合并结果]\n');
        if (outcome.skipped) {
          stdout.write(`│ 跳过提取 (${outcome.skipReason})\n`);
        } else if (outcome.applied.length === 0 && outcome.forgottenIds.length === 0) {
          stdout.write('│ 无新增或变更的长期记忆\n');
        } else {
          for (const item of outcome.applied) {
            if (item.action === 'blocked') {
              stdout.write(`│ 🛡 拦截: ${item.blockedReason}\n`);
            } else if (item.action === 'updated') {
              stdout.write(
                `│ ♻ 更新 ${item.record?.id}: "${item.previousContent}" -> "${item.record?.content}"\n`,
              );
            } else if (item.action === 'reinforced') {
              stdout.write(
                `│ 💪 强化 ${item.record?.id} (conf=${item.record?.confidence}): ${item.record?.content}\n`,
              );
            } else {
              stdout.write(
                `│ ➕ 新增 ${item.record?.id} [${item.record?.category}/${item.record?.scope}]: ${item.record?.content}\n`,
              );
            }
          }
          for (const id of outcome.forgottenIds) {
            stdout.write(`│ 🗑 遗忘 ${id}\n`);
          }
        }
        stdout.write('└────────────────────────────────────────\n\n');
      } catch (error) {
        stdout.write(`\n⚠ 记忆提取异常（不影响对话）: ${(error as Error).message}\n\n`);
      }
    }
  } finally {
    rl.close();
  }
}

const isEntrypoint =
  process.argv[1] &&
  (process.argv[1].endsWith('deepseek-cli.js') || process.argv[1].endsWith('deepseek-cli.ts'));

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${String(err)}\n`);
    process.exit(1);
  });
}

export { DeepSeekApiClient, MockLabLlm };
