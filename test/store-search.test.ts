import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryEngine } from '../src/core/index.ts';

describe('MemoryEngine Store, CJK Retrieval, Scope Isolation & Anti-Rot', () => {
  let tempDir: string;
  let engine: MemoryEngine;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'echo-memory-store-'));
    engine = new MemoryEngine({ dataDir: tempDir, defaultClient: 'test' });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('recalls Chinese memories accurately with concept expansion without embeddings', () => {
    const saved = engine.saveMemory({
      content: '用户称呼：神君殿下',
      category: 'profile',
      scope: 'global',
      tags: ['称呼', '神君殿下'],
      pinned: true,
    });
    assert.equal(saved.action, 'added');

    engine.saveMemory({
      content: 'UI 偏好柔光无硬边毛玻璃质感，深浅色双模式协调',
      category: 'preference',
      scope: 'global',
      tags: ['UI', '毛玻璃'],
      pinned: false,
    });

    // Natural Chinese phrasing ("名字") should recall "称呼" via concept expansion
    const nameHits = engine.searchMemories({ query: '你记得我叫什么名字吗', limit: 3 });
    assert.ok(nameHits.length >= 1);
    assert.match(nameHits[0]!.record.content, /神君殿下/);
    assert.ok(nameHits[0]!.reasons.length > 0);

    // UI style query should hit glassmorphism preference
    const uiHits = engine.searchMemories({ query: '我喜欢什么风格的界面主题', limit: 3 });
    assert.ok(uiHits.length >= 1);
    assert.match(uiHits[0]!.record.content, /毛玻璃/);
  });

  it('isolates project memories across workspaces while sharing global memories', () => {
    const repoA = join(tempDir, 'repo-alpha');
    const repoB = join(tempDir, 'repo-beta');

    engine.saveMemory({
      content: '全局偏好：使用中文简洁回复',
      category: 'preference',
      scope: 'global',
    });
    engine.saveMemory({
      content: 'Alpha 项目使用 Rust 和 PostgreSQL 后端',
      category: 'project',
      scope: 'project',
      cwd: repoA,
      tags: ['Alpha', 'Rust'],
    });
    engine.saveMemory({
      content: 'Beta 项目使用 Next.js 和 Cloudflare Workers',
      category: 'project',
      scope: 'project',
      cwd: repoB,
      tags: ['Beta', 'Cloudflare'],
    });

    const recallA = engine.buildTurnRecall('项目的技术栈和后端是什么', { cwd: repoA });
    assert.ok(recallA.hits.some((h) => h.record.content.includes('Alpha')));
    assert.ok(!recallA.hits.some((h) => h.record.content.includes('Beta')));

    const recallB = engine.buildTurnRecall('项目用什么框架部署', { cwd: repoB });
    assert.ok(recallB.hits.some((h) => h.record.content.includes('Beta')));
    assert.ok(!recallB.hits.some((h) => h.record.content.includes('Alpha')));
  });

  it('deduplicates similar saves, preserves revision history on update, and syncs MEMORY.md', () => {
    const first = engine.saveMemory({
      content: '开发环境目前是 Windows 11 + PowerShell',
      category: 'profile',
      scope: 'global',
      pinned: false,
    });
    assert.equal(first.action, 'added');
    const id = first.record!.id;

    // Duplicate reinforcement
    const dup = engine.saveMemory({
      content: '开发环境目前是 Windows 11 + PowerShell',
      category: 'profile',
      scope: 'global',
    });
    assert.equal(dup.action, 'reinforced');
    assert.equal(dup.record!.id, id);
    assert.equal(engine.listMemories().length, 1);

    // Conflict update with history
    const updated = engine.updateMemory({
      id,
      content: '开发环境已切换到 macOS + zsh',
      reason: '用户更换了主力电脑',
    });
    assert.equal(updated.action, 'updated');
    assert.equal(updated.record!.history?.length, 1);
    assert.equal(updated.record!.history![0]!.content, '开发环境目前是 Windows 11 + PowerShell');

    // Verify human-readable MEMORY.md mirror exists and contains latest content
    assert.equal(existsSync(engine.store.markdownPath), true);
    const md = readFileSync(engine.store.markdownPath, 'utf8');
    assert.match(md, /macOS \+ zsh/);
    assert.match(md, /revisions:1/);
  });

  it('automatically expires TTL ephemeral memories and blocks secret writes', () => {
    const blocked = engine.saveMemory({
      content: '我的 key 是 sk-abcdefghijklmnopqrstuvwxyz1234',
      category: 'fact',
    });
    assert.equal(blocked.action, 'blocked');
    assert.equal(engine.listMemories().length, 0);

    // Save ephemeral memory and manually backdate its expiresAt
    const temp = engine.saveMemory({
      content: '今天正在排查 DSH 插件打包问题',
      category: 'ephemeral',
      ttlDays: 7,
    });
    assert.equal(temp.action, 'added');

    engine.store.transact((memories) => {
      memories[0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    });

    assert.equal(engine.listMemories(undefined).length, 0);
    assert.equal(engine.listMemories({ includeArchived: true }).length, 1);
  });
});
