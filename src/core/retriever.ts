import { tokenize, tokenizeQueryWithExpansion } from './tokenizer.ts';
import {
  normalizeProjectScope,
  type MemoryRecord,
  type RetrievalHit,
  type SearchMemoriesOptions,
} from './types.ts';
import { isRecordExpired } from './store.ts';

function isScopeAllowed(
  recordScope: string,
  activeProjectScope: string | null,
  explicitScope: string | undefined,
  includeAllProjects: boolean,
): boolean {
  if (explicitScope) {
    if (explicitScope === 'global') return recordScope === 'global';
    return recordScope === explicitScope || recordScope === 'global';
  }
  if (includeAllProjects) return true;
  if (recordScope === 'global') return true;
  if (activeProjectScope && recordScope === activeProjectScope) return true;
  return false;
}

/**
 * Zero-embedding hybrid retriever optimized for CJK + English memory recall.
 * Combines IDF-weighted bigram/unigram overlap, tag matching, scope affinity,
 * recency decay, confidence, and explainable hit reasons.
 */
export function retrieveMemories(
  allRecords: readonly MemoryRecord[],
  options: SearchMemoriesOptions,
): RetrievalHit[] {
  const nowMs = Date.now();
  const limit = Math.max(1, options.limit ?? 6);
  const minScore = options.minScore ?? 0.16;
  const activeProjectScope = options.cwd ? normalizeProjectScope(options.cwd) : null;
  const explicitScope = options.scope
    ? options.scope === 'project'
      ? (activeProjectScope ?? 'global')
      : options.scope
    : undefined;
  const includeAllProjects = options.includeAllProjects ?? false;

  const candidates = allRecords.filter((record) => {
    if (!options.includeArchived && (record.archived || isRecordExpired(record, nowMs))) {
      return false;
    }
    if (options.excludeIds?.has(record.id)) return false;
    if (options.category && record.category !== options.category) return false;
    return isScopeAllowed(record.scope, activeProjectScope, explicitScope, includeAllProjects);
  });

  if (candidates.length === 0) return [];

  const rawQuery = options.query.trim();
  if (!rawQuery) {
    // Empty query: return most important recent memories
    return candidates
      .map((record) => {
        const ageDays = Math.max(0, (nowMs - Date.parse(record.updatedAt)) / 86_400_000);
        const recency = Math.exp(-ageDays / 90);
        const score =
          (record.pinned ? 0.45 : 0.15) +
          record.confidence * 0.3 +
          recency * 0.2 +
          (activeProjectScope && record.scope === activeProjectScope ? 0.1 : 0);
        const reasons = [
          record.pinned ? '置顶核心记忆' : '按重要度与时效排序',
          record.scope === 'global' ? '全局作用域' : `项目作用域(${record.scope})`,
        ];
        return { record, score: Number(score.toFixed(4)), reasons };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  const queryTerms = tokenizeQueryWithExpansion(rawQuery);
  const directQueryTerms = tokenize(rawQuery);
  if (queryTerms.size === 0) return [];

  // Build document token maps and document frequency (DF) for BM25-style IDF weighting
  const docTokenMaps = candidates.map((record) => {
    const contentTokens = tokenize(record.content);
    const tagTokens = tokenize(record.tags.join(' '));
    const merged = new Map<string, number>(contentTokens);
    for (const [term, weight] of tagTokens) {
      merged.set(term, (merged.get(term) ?? 0) + weight * 1.35);
    }
    return { record, tokens: merged, tagTokens };
  });

  const df = new Map<string, number>();
  for (const doc of docTokenMaps) {
    for (const term of doc.tokens.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const totalDocs = candidates.length;
  const idf = (term: string): number => {
    const count = df.get(term) ?? 0;
    return Math.log(1 + (totalDocs - count + 0.5) / (count + 0.5)) + 0.35;
  };

  let maxPossibleQueryWeight = 0;
  for (const [term, qWeight] of queryTerms) {
    maxPossibleQueryWeight += qWeight * idf(term);
  }
  const normalizer = Math.max(1, maxPossibleQueryWeight);
  const normalizedQuery = rawQuery.normalize('NFKC').toLowerCase();

  const hits: RetrievalHit[] = [];

  for (const { record, tokens, tagTokens } of docTokenMaps) {
    let matchedWeight = 0;
    let directMatchedWeight = 0;
    const matchedDirectTerms: string[] = [];
    const matchedConceptTerms: string[] = [];
    const matchedTags: string[] = [];

    for (const [term, qWeight] of queryTerms) {
      const docWeight = tokens.get(term);
      if (!docWeight) continue;
      const contrib = Math.min(qWeight, docWeight) * idf(term);
      matchedWeight += contrib;
      if (directQueryTerms.has(term)) {
        directMatchedWeight += contrib;
        if (term.length >= 2 && matchedDirectTerms.length < 4) {
          matchedDirectTerms.push(term);
        }
      } else if (term.length >= 2 && matchedConceptTerms.length < 3) {
        matchedConceptTerms.push(term);
      }
      if (tagTokens.has(term) && term.length >= 2 && matchedTags.length < 3) {
        matchedTags.push(term);
      }
    }

    const normalizedContent = record.content.normalize('NFKC').toLowerCase();
    const hasExactPhrase = normalizedQuery.length >= 2 && normalizedContent.includes(normalizedQuery);

    if (matchedWeight === 0 && !hasExactPhrase) continue;

    // Normalize lexical relevance into [0, 1] using sublinear saturation so short memories match long queries well
    const rawRatio = matchedWeight / Math.min(normalizer, 6.5);
    const lexicalScore = Math.min(1, 1 - Math.exp(-rawRatio * 2.1));
    const exactBonus = hasExactPhrase ? 0.25 : 0;
    const directBonus = directMatchedWeight > 0 ? 0.08 : 0;
    const tagBonus = matchedTags.length > 0 ? Math.min(0.12, matchedTags.length * 0.05) : 0;
    const scopeBonus = activeProjectScope && record.scope === activeProjectScope ? 0.1 : 0;
    const pinnedBonus = record.pinned ? 0.06 : 0;

    const ageDays = Math.max(0, (nowMs - Date.parse(record.updatedAt)) / 86_400_000);
    const recencyMultiplier = 0.88 + 0.12 * Math.exp(-ageDays / 90);
    const confidenceMultiplier = 0.85 + 0.15 * Math.max(0, Math.min(1, record.confidence));

    const finalScore =
      (lexicalScore + exactBonus + directBonus + tagBonus + scopeBonus + pinnedBonus) *
      recencyMultiplier *
      confidenceMultiplier;

    if (finalScore < minScore) continue;

    const reasons: string[] = [];
    if (hasExactPhrase) reasons.push('原词精准命中');
    if (matchedDirectTerms.length > 0) reasons.push(`命中关键词: ${matchedDirectTerms.join(', ')}`);
    if (matchedConceptTerms.length > 0) reasons.push(`概念联想: ${matchedConceptTerms.join(', ')}`);
    if (matchedTags.length > 0) reasons.push(`标签命中: ${matchedTags.join(', ')}`);
    if (activeProjectScope && record.scope === activeProjectScope) reasons.push('当前项目作用域');
    if (record.pinned) reasons.push('置顶核心');

    hits.push({
      record,
      score: Number(finalScore.toFixed(4)),
      reasons: reasons.length > 0 ? reasons : ['语义片段匹配'],
    });
  }

  return hits
    .sort((a, b) => b.score - a.score || Date.parse(b.record.updatedAt) - Date.parse(a.record.updatedAt))
    .slice(0, limit);
}
