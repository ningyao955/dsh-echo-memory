import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspectSecrets } from '../src/core/index.ts';

describe('SecretGuard', () => {
  it('blocks API keys, GitHub tokens, JWTs, and explicit passwords', () => {
    const samples = [
      '我的 DeepSeek key 是 sk-1234567890abcdef1234567890',
      'GitHub token ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456',
      'Google key AIzaSyD-1234567890abcdefghijk123456',
      'JWT: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      '服务器密码是 MySuperSecret99',
      'password = hunter2_secret',
    ];

    for (const sample of samples) {
      const result = inspectSecrets(sample);
      assert.equal(result.safe, false, `Expected secret to be blocked: ${sample}`);
      assert.ok(result.findings.length > 0);
      assert.ok(result.redactedText.includes('[REDACTED:'));
    }
  });

  it('blocks Luhn-valid payment cards while allowing ordinary numbers', () => {
    const cardRes = inspectSecrets('我的卡号 4532 0151 1283 0366');
    assert.equal(cardRes.safe, false);

    const benignRes = inspectSecrets('项目本地运行端口 3080，Node 版本 24.20.0，日期 2026-12-25');
    assert.equal(benignRes.safe, true);
    assert.equal(benignRes.findings.length, 0);
  });

  it('allows normal user profile and preference memories', () => {
    const benign = [
      '用户称呼：神君殿下',
      '偏好极简、本地优先的 TypeScript 工具链，回复保持简洁直接。',
      '当前在开发 dsh-echo-memory 跨对话记忆插件，支持 DSH 和 MCP 双形态。',
    ];
    for (const text of benign) {
      const res = inspectSecrets(text);
      assert.equal(res.safe, true, `Unexpectedly flagged benign text: ${text}`);
    }
  });
});
