import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryEngine, type MemoryLlmProvider } from '../src/core/index.ts';

describe('5-Step Cross-Session Extraction & Anti-Rot Loop', () => {
  let tempDir: string;
  let engine: MemoryEngine;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'echo-memory-extract-'));
    engine = new MemoryEngine({ dataDir: tempDir, defaultClient: 'deepseek-lab' });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('skips trivial acknowledgement turns without invoking LLM', async () => {
    let called = 0;
    const llm: MemoryLlmProvider = {
      async completeJson() {
        called += 1;
        return '{"decisions": []}';
      },
    };

    const res = await engine.extractFromTurn(llm, [
      { role: 'user', content: '好的，谢谢！' },
      { role: 'assistant', content: '不客气！' },
    ]);
    assert.equal(res.skipped, true);
    assert.equal(called, 0);
  });

  it('executes ADD -> Recall in new session -> UPDATE conflict -> FORGET end-to-end', async () => {
    // Session 1: ADD user profile & preference
    const llmAdd: MemoryLlmProvider = {
      async completeJson() {
        return JSON.stringify({
          decisions: [
            {
              action: 'ADD',
              content: '用户称呼：神君殿下',
              category: 'profile',
              scope: 'global',
              tags: ['称呼', '神君殿下'],
              pinned: true,
              ttlDays: null,
              reason: '用户明确指定称呼',
            },
            {
              action: 'ADD',
              content: '默认前端技术栈偏好 React + Tailwind',
              category: 'preference',
              scope: 'global',
              tags: ['前端', 'React', 'Tailwind'],
              pinned: false,
              ttlDays: null,
              reason: '长期技术栈偏好',
            },
          ],
        });
      },
    };

    const out1 = await engine.extractFromTurn(llmAdd, [
      { role: 'user', content: '以后叫我神君殿下，我写前端偏好 React 和 Tailwind' },
      { role: 'assistant', content: '记住了，神君殿下！' },
    ]);
    assert.equal(out1.skipped, false);
    assert.equal(out1.applied.length, 2);
    const prefRecord = out1.applied.find((r) => r.record?.category === 'preference')!.record!;

    // Session 2 (brand new conversation): recall preference
    const recall2 = engine.buildTurnRecall('帮我初始化一个前端项目，用我常用的框架');
    assert.ok(recall2.text.includes('React + Tailwind'));

    // Session 2: user switches preference -> UPDATE replaces old entry instead of duplicating
    const llmUpdate: MemoryLlmProvider = {
      async completeJson(_sys, userPrompt) {
        assert.ok(userPrompt.includes(prefRecord.id), 'Extractor must receive existing candidate ID');
        return JSON.stringify({
          decisions: [
            {
              action: 'UPDATE',
              targetId: prefRecord.id,
              content: '默认前端技术栈已改为 Vue 3 + UnoCSS',
              category: 'preference',
              scope: 'global',
              tags: ['前端', 'Vue', 'UnoCSS'],
              reason: '用户更换了前端技术栈偏好',
            },
          ],
        });
      },
    };

    const out2 = await engine.extractFromTurn(llmUpdate, [
      { role: 'user', content: '最近前端我已经改用 Vue 3 + UnoCSS 了，不用 React 了' },
      { role: 'assistant', content: '好的，已更新您的前端偏好。' },
    ]);
    assert.equal(out2.applied[0]!.action, 'updated');
    assert.equal(engine.listMemories().length, 2);
    assert.equal(out2.applied[0]!.record!.history?.length, 1);

    // Session 3: user asks to forget the preference -> FORGET removes it cleanly
    const llmForget: MemoryLlmProvider = {
      async completeJson() {
        return JSON.stringify({
          decisions: [
            {
              action: 'FORGET',
              targetId: prefRecord.id,
              reason: '用户要求忘记前端偏好',
            },
          ],
        });
      },
    };

    const out3 = await engine.extractFromTurn(llmForget, [
      { role: 'user', content: '忘掉我的前端技术栈偏好吧' },
      { role: 'assistant', content: '已为您遗忘。' },
    ]);
    assert.deepEqual(out3.forgottenIds, [prefRecord.id]);
    assert.equal(engine.listMemories().length, 1);
  });
});
