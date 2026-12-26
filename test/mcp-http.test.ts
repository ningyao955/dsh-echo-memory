import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryEngine } from '../src/core/index.ts';
import { startHttpMcpServer, type RunningHttpMcpServer } from '../src/mcp/http.ts';

describe('EchoMemory Streamable HTTP MCP Server (Doubao & HTTP Clients)', () => {
  let tempDir: string;
  let running: RunningHttpMcpServer;
  const token = 'test-secret-bearer-token';

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'echo-memory-http-'));
    running = await startHttpMcpServer({
      dataDir: tempDir,
      defaultClient: 'doubao',
      host: '127.0.0.1',
      port: 0,
      token,
    });
  });

  afterEach(async () => {
    await running.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves /health, enforces Bearer token auth, handles Streamable HTTP MCP, and shares memory with DSH', async () => {
    // 1. Health check works without auth
    const healthRes = await fetch(running.healthUrl);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string; authRequired: boolean };
    assert.equal(health.status, 'ok');
    assert.equal(health.authRequired, true);

    // 2. Unauthorized POST /mcp is rejected with 401
    const unauth = await fetch(running.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauth.status, 401);

    const authHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    };

    // 3. Initialize session and capture Mcp-Session-Id
    const initRes = await fetch(running.url, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', clientInfo: { name: 'doubao-desktop', version: '1.0' } },
      }),
    });
    assert.equal(initRes.status, 200);
    const sessionId = initRes.headers.get('mcp-session-id');
    assert.ok(sessionId, 'Expected Mcp-Session-Id response header');
    const initBody = (await initRes.json()) as { result: { serverInfo: { name: string } } };
    assert.equal(initBody.result.serverInfo.name, 'dsh-echo-memory');

    // 4. Notification returns 202 Accepted
    const notifRes = await fetch(running.url, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notifRes.status, 202);

    // 5. Save memory from Doubao HTTP MCP
    const saveRes = await fetch(running.url, {
      method: 'POST',
      headers: { ...authHeaders, 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'echo_memory_save',
          arguments: {
            content: '用户称呼：神君殿下，同时使用 DSH 和豆包电脑版',
            category: 'profile',
            scope: 'global',
            tags: ['神君殿下', '豆包', 'DSH'],
            pinned: true,
          },
        },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveBody = (await saveRes.json()) as { result: { content: Array<{ text: string }> } };
    const saved = JSON.parse(saveBody.result.content[0]!.text);
    assert.equal(saved.action, 'added');

    // 6. SSE-only Accept header returns text/event-stream framing
    const sseRes = await fetch(running.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'X-API-Key': token,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'echo_memory_search', arguments: { query: '我叫什么名字' } },
      }),
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseText = await sseRes.text();
    assert.match(sseText, /^event: message\ndata: /);
    assert.match(sseText, /神君殿下/);

    // 7. Cross-AI verification: DSH MemoryEngine reads the memory written by Doubao immediately!
    const dshEngine = new MemoryEngine({ dataDir: tempDir, defaultClient: 'dsh' });
    const dshHits = dshEngine.searchMemories({ query: '豆包电脑版' });
    assert.ok(dshHits.length >= 1);
    assert.equal(dshHits[0]!.record.source.client, 'doubao');

    // 8. DELETE closes session cleanly
    const delRes = await fetch(running.url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}`, 'Mcp-Session-Id': sessionId },
    });
    assert.equal(delRes.status, 204);
  });
});
