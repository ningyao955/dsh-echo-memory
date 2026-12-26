/**
 * Zero-dependency CJK + Latin tokenizer with bigram indexing and compact bilingual concept expansion.
 * Designed so Chinese queries match Chinese/English memories accurately without requiring embeddings.
 */

const STOP_WORDS = new Set([
  // English common stop words
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'be', 'been',
  'to', 'of', 'in', 'on', 'at', 'for', 'with', 'about', 'as', 'by', 'from', 'that',
  'this', 'it', 'its', 'my', 'your', 'our', 'their', 'me', 'you', 'we', 'they',
  'do', 'does', 'did', 'can', 'could', 'will', 'would', 'should', 'have', 'has',
  'had', 'not', 'no', 'yes', 'please', 'just', 'very', 'some', 'any',
  // Chinese high-frequency function words (single-char only; bigrams stay intact)
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '有',
  '和', '与', '就', '都', '也', '还', '很', '把', '被', '给', '让', '吗', '呢',
  '吧', '啊', '呀', '哦', '嗯', '嘛', '么', '个', '一', '下', '上', '里', '去',
  '来', '说', '要', '会', '能', '想', '用', '做', '到', '对', '不',
]);

/**
 * Compact concept equivalence groups for personal/dev memory recall.
 * If a query mentions any term in a group, sibling concepts are added at lower weight.
 */
const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ['名字', '称呼', '叫什么', '怎么称呼', '姓名', '昵称', '名唤', '名讳', '尊号', 'name', 'call', 'nickname', 'title'],
  ['偏好', '喜欢', '习惯', '风格', '倾向', 'prefer', 'preference', 'style', 'habit', 'like'],
  ['界面', '外观', '主题', '配色', '毛玻璃', '深色', '浅色', 'ui', 'theme', 'dark', 'light', 'glass'],
  ['语言', '中文', '英文', '简体', '回复', '回答', 'language', 'chinese', 'english', 'reply', 'tone'],
  ['技术栈', '框架', '编程语言', '依赖', '工具', 'stack', 'framework', 'typescript', 'python', 'node'],
  ['项目', '仓库', '代码库', '工程', '目录', 'project', 'repo', 'repository', 'workspace'],
  ['电脑', '系统', '环境', '终端', '编辑器', 'windows', 'macos', 'linux', 'os', 'env', 'ide'],
  ['插件', '扩展', '记忆', '跨对话', 'plugin', 'extension', 'memory', 'mcp', 'dsh'],
  ['职业', '身份', '工作', '角色', '背景', 'role', 'job', 'work', 'profile', 'identity'],
  ['禁止', '不要', '避免', '忌讳', '别用', 'never', 'avoid', 'forbid', 'dont'],
];

const CONCEPT_LOOKUP = new Map<string, readonly string[]>();
for (const group of CONCEPT_GROUPS) {
  for (const term of group) {
    CONCEPT_LOOKUP.set(term.toLowerCase(), group);
  }
}

export interface WeightedToken {
  term: string;
  weight: number;
}

const CJK_RUN = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const LATIN_RUN = /[a-z0-9][a-z0-9_./+-]*/gi;

/**
 * Tokenize text into weighted terms:
 * - CJK bigrams: weight 1.3 (high precision for Chinese words without external segmenter)
 * - CJK unigrams (non-stopword): weight 0.55 (fallback for single-char words)
 * - Latin/number words (length >= 2, non-stopword): weight 1.2
 */
export function tokenize(text: string): Map<string, number> {
  const weights = new Map<string, number>();
  const normalized = text.normalize('NFKC').toLowerCase();

  const addTerm = (term: string, weight: number): void => {
    const prev = weights.get(term) ?? 0;
    // Saturate sublinearly so repeated words help without dominating
    weights.set(term, prev === 0 ? weight : prev + weight * 0.35);
  };

  // Extract Latin/numeric tokens and also split hyphen/underscore/slash sub-tokens
  for (const match of normalized.matchAll(LATIN_RUN)) {
    const raw = match[0];
    if (raw.length >= 2 && !STOP_WORDS.has(raw)) {
      addTerm(raw, 1.2);
    }
    const parts = raw.split(/[_\-./+]+/).filter((p) => p.length >= 2 && !STOP_WORDS.has(p));
    if (parts.length > 1) {
      for (const part of parts) {
        addTerm(part, 0.9);
      }
    }
  }

  // Extract CJK bigrams and unigrams
  for (const match of normalized.matchAll(CJK_RUN)) {
    const run = match[0];
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i]!;
      if (!STOP_WORDS.has(ch)) {
        addTerm(ch, 0.55);
      }
      if (i + 1 < chars.length) {
        const bigram = `${ch}${chars[i + 1]!}`;
        addTerm(bigram, 1.3);
      }
      if (i + 2 < chars.length) {
        const trigram = `${ch}${chars[i + 1]!}${chars[i + 2]!}`;
        addTerm(trigram, 1.15);
      }
    }
  }

  return weights;
}

/**
 * Tokenize a query and softly expand domain concepts so natural phrasing matches stored memories.
 * Example: "你记得我叫什么名字吗" -> expands concept group including "称呼", "nickname", "name".
 */
export function tokenizeQueryWithExpansion(query: string): Map<string, number> {
  const base = tokenize(query);
  const normalized = query.normalize('NFKC').toLowerCase();
  const expanded = new Map(base);

  const expandGroup = (group: readonly string[]): void => {
    for (const sibling of group) {
      const sibTokens = tokenize(sibling);
      for (const [term, w] of sibTokens) {
        if (!expanded.has(term)) {
          expanded.set(term, w * 0.45);
        }
      }
    }
  };

  // Check multi-char concept triggers directly on normalized query
  for (const [trigger, group] of CONCEPT_LOOKUP) {
    if (normalized.includes(trigger)) {
      expandGroup(group);
    }
  }

  return expanded;
}

/**
 * Compute Jaccard-like weighted token overlap between two short texts (for dedup/similarity checks).
 */
export function textSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;

  let intersection = 0;
  let union = 0;
  const keys = new Set([...ta.keys(), ...tb.keys()]);
  for (const key of keys) {
    const wa = ta.get(key) ?? 0;
    const wb = tb.get(key) ?? 0;
    intersection += Math.min(wa, wb);
    union += Math.max(wa, wb);
  }
  return union === 0 ? 0 : intersection / union;
}
