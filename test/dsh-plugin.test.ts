import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryEngine } from '../src/core/index.ts';
import {
  applyEchoMemoryPlugin,
  type DshContextLike,
  type DshSessionEvent,
  type DshUserMessage,
} from '../src/dsh/plugin.ts';

describe('DSH Cordis Plugin Adapter', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'echo-memory-dsh-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('registers system prompt (interpolate:false), auto-injects on step 1 only, exposes tools, and extracts via ctx.llm on turn/end', async () => {
    const tools = new Map<string, any>();
    const sections: Array<{ name: string; order: number; interpolate?: boolean; text: any }> = [];
    const listeners = new Map<string, Array<(...args: any[]) => any>>();
    const disposers: Array<() => void | Promise<void>> = [];

    const ctx: DshContextLike = {
      tools: {
        register(def: any) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      systemPrompt: {
        section(sec) {
          sections.push(sec);
          return () => {};
        },
      },
      agents: {},
      sessions: {},
      llm: {
        async prepareCall(config) {
          return {
            config,
            async *stream() {
              yield {
                type: 'text',
                text: JSON.stringify({
                  decisions: [
                    {
                      action: 'ADD',
                      content: 'DSH 会话自动提取：用户正在开发双端记忆插件',
                      category: 'project',
                      scope: 'project',
                      tags: ['DSH', '记忆插件'],
                      reason: '自动提取项目目标',
                    },
                  ],
                }),
              };
            },
          };
        },
      },
      effect(cb) {
        const dispose = cb();
        if (typeof dispose === 'function') disposers.push(dispose);
        return () => {};
      },
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
        return () => {};
      },
    };

    const helpers = {
      defineTool: (opt: any) => opt,
      createUserMessage: (input: { content: any; source: any }): DshUserMessage => ({
        id: 'msg_test',
        role: 'user',
        content: input.content,
        source: input.source,
      }),
      createBlockAssembler: () => {
        const blocks: Array<{ type: string; text?: string }> = [];
        return {
          push(chunk: any) {
            if (chunk?.type === 'text') blocks.push(chunk);
          },
          blocks: () => blocks,
          finish: { kind: 'stop' },
        };
      },
    };

    const { engine, drain } = applyEchoMemoryPlugin(ctx, { dataDir: tempDir }, helpers);

    // 1. Verify 5 tools registered
    assert.deepEqual(
      [...tools.keys()],
      ['memory_save', 'memory_search', 'memory_update', 'memory_forget', 'memory_list'],
    );

    // 2. Verify systemPrompt section disables interpolation (protects literal {{var}} memories!)
    assert.equal(sections.length, 1);
    assert.equal(sections[0]!.interpolate, false);

    // Save a pinned memory containing literal {{template}} braces via DSH tool
    const fakeAgent = {
      id: 'sess_1',
      session: {
        id: 'sess_1',
        header: { cwd: join(tempDir, 'my-workspace') },
        snapshotEvents: () => [] as DshSessionEvent[],
        requestHeader: () => ({ config: { provider: 'deepseek', model: 'deepseek-chat' } }),
      },
    };

    await tools.get('memory_save').execute(
      {
        content: '用户称呼：神君殿下，模板变量示例 {{username}}',
        category: 'profile',
        scope: 'global',
        pinned: true,
      },
      { agent: fakeAgent },
    );

    await tools.get('memory_save').execute(
      {
        content: '偏好零原生依赖的 TypeScript 项目结构',
        category: 'preference',
        scope: 'global',
        tags: ['TypeScript', '零依赖'],
        pinned: false,
      },
      { agent: fakeAgent },
    );

    const renderedSys = sections[0]!.text({ agent: fakeAgent });
    assert.match(renderedSys, /神君殿下/);
    assert.match(renderedSys, /\{\{username\}\}/);

    // 3. Verify agent/pre-step injects recalled memory on step === 1 and skips on step === 2
    const preStep = listeners.get('agent/pre-step')![0]!;
    const userMsg: DshUserMessage = {
      role: 'user',
      content: [{ type: 'text', text: '我喜欢什么风格的 TypeScript 项目结构？' }],
      source: { kind: 'user' },
    };

    const step1 = await preStep(
      { agent: fakeAgent, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    );
    assert.equal(step1.messages.length, 2);
    assert.equal(step1.messages[1].source.kind, 'echo-memory');
    assert.equal(step1.messages[1].source.form, 'recall');
    assert.match(step1.messages[1].content[0].text, /零原生依赖/);

    const step2 = await preStep(
      { agent: fakeAgent, turn: 1, step: 2, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    );
    assert.equal(step2.messages.length, 1);

    // 4. Verify turn/end background extraction reuses ctx.llm and shares result with MCP/core
    const sessionEvents: DshSessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
      {
        type: 'user/message',
        seq: 1,
        time: 2,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: '我们这个项目要做双端跨对话记忆插件' }],
        },
      },
      {
        type: 'assistant/message',
        seq: 2,
        time: 3,
        data: {
          message: { content: [{ type: 'text', text: '明白，已为你规划 DSH + MCP 双端架构。' }] },
        },
      },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ];
    fakeAgent.session.snapshotEvents = () => sessionEvents;

    const onSessionEvent = listeners.get('session/event')![0]!;
    onSessionEvent(fakeAgent.session, sessionEvents[3]);
    await drain();

    // Verify extracted memory is immediately visible to an external MCP client reading the same dataDir!
    const externalMcpEngine = new MemoryEngine({ dataDir: tempDir, defaultClient: 'mcp' });
    const hits = externalMcpEngine.searchMemories({
      query: '双端记忆插件',
      includeAllProjects: true,
    });
    assert.ok(hits.length >= 1);
    assert.match(hits[0]!.record.content, /DSH 会话自动提取/);

    // Clean disposal
    for (const d of disposers) await d();
    assert.equal(engine.listMemories().length, 3);
  });
});
