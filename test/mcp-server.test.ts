import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { MemoryEngine } from '../src/core/index.ts';

interface RpcResponse {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: any;
  error?: { code: number; message: string };
}

describe('EchoMemory MCP Server (Real Stdio Subprocess)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'echo-memory-mcp-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves initialize, tools, resources over stdio and shares storage with MemoryEngine', async () => {
    const cliPath = resolve(process.cwd(), 'dist', 'mcp', 'cli.js');
    const child = spawn(process.execPath, [cliPath, '--data-dir', tempDir, '--client', 'claude-mcp'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = createInterface({ input: child.stdout });
    const pending = new Map<number, (resp: RpcResponse) => void>();
    rl.on('line', (line) => {
      const msg = JSON.parse(line) as RpcResponse;
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const resolveFn = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolveFn(msg);
      }
    });

    let seq = 1;
    const call = (method: string, params: Record<string, unknown> = {}): Promise<RpcResponse> =>
      new Promise((resolveFn, rejectFn) => {
        const id = seq++;
        const timer = setTimeout(() => rejectFn(new Error(`Timeout on ${method}`)), 5000);
        pending.set(id, (resp) => {
          clearTimeout(timer);
          resolveFn(resp);
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      // 1. Initialize
      const init = await call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } });
      assert.equal(init.result.protocolVersion, '2025-03-26');
      assert.equal(init.result.serverInfo.name, 'dsh-echo-memory');

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      // 2. List tools
      const tools = await call('tools/list');
      const names = tools.result.tools.map((t: { name: string }) => t.name);
      assert.deepEqual(names, [
        'echo_memory_save',
        'echo_memory_search',
        'echo_memory_update',
        'echo_memory_forget',
        'echo_memory_list',
      ]);

      // 3. Save a memory via MCP
      const saved = await call('tools/call', {
        name: 'echo_memory_save',
        arguments: {
          content: '用户称呼：神君殿下，正在用 DeepSeek Harness 测试跨 AI 共享记忆',
          category: 'profile',
          scope: 'global',
          tags: ['神君殿下', 'DSH', '记忆'],
          pinned: true,
        },
      });
      assert.equal(saved.result.isError, undefined);
      const savedPayload = JSON.parse(saved.result.content[0].text);
      assert.equal(savedPayload.action, 'added');
      const memId: string = savedPayload.record.id;

      // 4. Secret guard blocks sensitive content via MCP
      const blocked = await call('tools/call', {
        name: 'echo_memory_save',
        arguments: { content: 'API key: sk-1234567890abcdef1234567890' },
      });
      assert.equal(blocked.result.isError, true);

      // 5. Cross-AI verification: a separate MemoryEngine (simulating DSH) immediately recalls it!
      const dshEngine = new MemoryEngine({ dataDir: tempDir, defaultClient: 'dsh' });
      const dshHits = dshEngine.searchMemories({ query: '我叫什么名字' });
      assert.ok(dshHits.length >= 1);
      assert.equal(dshHits[0]!.record.id, memId);

      // 6. Read MCP resource memory://summary (MEMORY.md)
      const resource = await call('resources/read', { uri: 'memory://summary' });
      assert.match(resource.result.contents[0].text, /神君殿下/);

      // 7. Forget via MCP
      const forgot = await call('tools/call', {
        name: 'echo_memory_forget',
        arguments: { id: memId },
      });
      const forgotPayload = JSON.parse(forgot.result.content[0].text);
      assert.equal(forgotPayload.removedCount, 1);
    } finally {
      rl.close();
      child.kill();
    }
  });
});
