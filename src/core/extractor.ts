import {
  MEMORY_CATEGORIES,
  type ExtractionDecision,
  type MemoryCategory,
  type MemoryLlmProvider,
  type MemoryRecord,
  type TurnMessage,
} from './types.ts';

const TRIVIAL_ACK_TOKEN =
  /^(?:好|好的|收到|谢谢|感谢|多谢|明白|明白了|继续|继续吧|可以|行|嗯|嗯嗯|哦|哈哈|哈哈哈|赞|牛|ok|okay|yes|yep|yeah|no|nope|thanks|thank you|thx|cool|nice|great|got it|continue|go ahead)$/i;

export function isTrivialTurn(messages: readonly TurnMessage[]): { trivial: boolean; reason?: string } {
  const userTexts = messages
    .filter((m) => m.role === 'user')
    .map((m) => m.content.trim())
    .filter((t) => t.length > 0);

  if (userTexts.length === 0) {
    return { trivial: true, reason: 'no user message' };
  }

  const combinedUser = userTexts.join('\n').trim();
  if (combinedUser.length === 0) {
    return { trivial: true, reason: 'empty user message' };
  }

  const segments = combinedUser
    .split(/[\s,，。！!？?~～、；;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (segments.length > 0 && segments.every((seg) => TRIVIAL_ACK_TOKEN.test(seg))) {
    return { trivial: true, reason: 'trivial acknowledgement turn' };
  }

  return { trivial: false };
}

export const EXTRACTION_SYSTEM_PROMPT = `你是 Echo Memory 的“记忆策展人（Memory Curator）”。
你的唯一任务是：分析最新一轮对话，对比“已有相关记忆”，决定是否需要新增、更新、强化或遗忘记忆。

严格规则：
1. 只提取用户明确表达、对未来新对话真正有长期价值的信息：
   - profile: 用户称呼、身份、角色、常用系统/环境
   - preference: 沟通风格、语言偏好、代码/UI/工作流偏好、明确忌讳
   - project: 当前项目的架构、目录约定、目标、长期技术选型
   - decision: 明确敲定的重要决定或约束
   - fact: 值得跨对话保留的稳定事实
   - ephemeral: 近期正在做的阶段性任务（必须给 ttlDays，如 7 或 14）
2. 严禁存储：
   - 密码、API Key、Token、私钥、银行卡号、身份证号、验证码等敏感凭据
   - 一次性报错日志、临时代码片段、寒暄废话、AI 自己推测但用户没确认的事
3. 反腐烂合并原则（极其重要）：
   - 如果新信息与某条已有记忆语义重复 -> 用 REINFORCE（传 targetId），绝不重复 ADD
   - 如果新信息更新/推翻了某条已有记忆（例如换了称呼、换了电脑/框架、改了偏好）-> 用 UPDATE（传 targetId 和完整的新 content）
   - 如果用户明确要求“忘掉/删除”某件事 -> 用 FORGET（传 targetId）
   - 如果这轮对话没有值得长期记住的新信息 -> 返回 {"decisions": []}
4. 每条 content 必须简洁、自包含、第三人称/陈述句（不超过 120 字），使用与用户一致的语言。
5. 只返回合法 JSON 对象，不要输出任何额外解释或 Markdown：
{
  "decisions": [
    {
      "action": "ADD" | "UPDATE" | "REINFORCE" | "FORGET",
      "targetId": "已有记忆ID（仅 UPDATE/REINFORCE/FORGET 必填）",
      "content": "简洁完整的记忆陈述（ADD/UPDATE 必填）",
      "category": "profile" | "preference" | "project" | "decision" | "fact" | "ephemeral",
      "scope": "global" | "project",
      "tags": ["关键词1", "关键词2"],
      "pinned": false,
      "ttlDays": null,
      "reason": "简短说明为什么做这个决定"
    }
  ]
}`;

export function buildExtractionUserPrompt(
  messages: readonly TurnMessage[],
  existingCandidates: readonly MemoryRecord[],
  hasProjectScope: boolean,
): string {
  const trimmedMessages = messages.map((m) => ({
    role: m.role,
    content: m.content.length > 1800 ? `${m.content.slice(0, 1800)}...[truncated]` : m.content,
  }));

  const existingSummary = existingCandidates.map((m) => ({
    id: m.id,
    content: m.content,
    category: m.category,
    scope: m.scope === 'global' ? 'global' : 'project',
    tags: m.tags,
    pinned: m.pinned,
    updatedAt: m.updatedAt.slice(0, 10),
  }));

  return JSON.stringify(
    {
      hasProjectScope,
      existingMemories: existingSummary,
      latestTurn: trimmedMessages,
    },
    null,
    2,
  );
}

/** Extract a JSON object even if an LLM wraps it in markdown code fences or brief prose. */
export function parseExtractionResponse(raw: string): ExtractionDecision[] {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let jsonText = cleaned;
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    jsonText = cleaned.slice(firstBrace, lastBrace + 1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }

  if (!parsed || typeof parsed !== 'object') return [];
  const rawList = (parsed as { decisions?: unknown }).decisions;
  if (!Array.isArray(rawList)) return [];

  const validCategories = new Set<string>(MEMORY_CATEGORIES);
  const decisions: ExtractionDecision[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const action = obj['action'];
    if (action !== 'ADD' && action !== 'UPDATE' && action !== 'REINFORCE' && action !== 'FORGET') {
      continue;
    }

    const targetId = typeof obj['targetId'] === 'string' && obj['targetId'].trim() ? obj['targetId'].trim() : undefined;
    const content = typeof obj['content'] === 'string' && obj['content'].trim() ? obj['content'].trim() : undefined;
    const reason = typeof obj['reason'] === 'string' && obj['reason'].trim() ? obj['reason'].trim() : action;

    if ((action === 'ADD' || action === 'UPDATE') && !content) continue;
    if ((action === 'REINFORCE' || action === 'FORGET') && !targetId) continue;

    const rawCat = obj['category'];
    const category: MemoryCategory | undefined =
      typeof rawCat === 'string' && validCategories.has(rawCat) ? (rawCat as MemoryCategory) : undefined;

    const rawScope = obj['scope'];
    const scope = rawScope === 'project' ? 'project' : rawScope === 'global' ? 'global' : undefined;

    const tags = Array.isArray(obj['tags'])
      ? obj['tags']
          .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          .map((t) => t.trim())
          .slice(0, 6)
      : undefined;

    const pinned = typeof obj['pinned'] === 'boolean' ? obj['pinned'] : undefined;
    const rawTtl = obj['ttlDays'];
    const ttlDays =
      typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(365, Math.round(rawTtl))
        : rawTtl === null
          ? null
          : undefined;

    decisions.push({
      action,
      targetId,
      content,
      category,
      scope,
      tags,
      pinned,
      ttlDays,
      reason,
    });
  }

  return decisions.slice(0, 8);
}

export async function runLlmExtraction(
  llm: MemoryLlmProvider,
  messages: readonly TurnMessage[],
  existingCandidates: readonly MemoryRecord[],
  hasProjectScope: boolean,
  signal?: AbortSignal,
): Promise<ExtractionDecision[]> {
  const userPrompt = buildExtractionUserPrompt(messages, existingCandidates, hasProjectScope);
  const raw = await llm.completeJson(EXTRACTION_SYSTEM_PROMPT, userPrompt, signal);
  return parseExtractionResponse(raw);
}
