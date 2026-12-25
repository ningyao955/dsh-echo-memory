import type { SecretFinding, SecretInspectionResult } from './types.ts';

interface SecretRule {
  id: string;
  label: string;
  pattern: RegExp;
  validate?: (match: string) => boolean;
}

/** Standard Luhn checksum to avoid false positives on non-card digit strings. */
function passesLuhn(raw: string): boolean {
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/** Validates 18-digit Mainland China Resident ID checksum. */
function isValidChineseId(raw: string): boolean {
  const s = raw.toUpperCase();
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dX]$/.test(s)) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkMap = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let total = 0;
  for (let i = 0; i < 17; i += 1) {
    total += Number(s[i]) * weights[i]!;
  }
  return checkMap[total % 11] === s[17];
}

function maskPreview(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= 8) return '***';
  return `${clean.slice(0, 4)}***${clean.slice(-3)}`;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    id: 'private-key',
    label: 'Private Key PEM Block',
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    id: 'openai-deepseek-key',
    label: 'API Secret Key (sk-*)',
    pattern: /\bsk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
  },
  {
    id: 'github-token',
    label: 'GitHub Access Token',
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  },
  {
    id: 'google-api-key',
    label: 'Google API Key',
    pattern: /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key ID',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: 'slack-token',
    label: 'Slack Token',
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
  },
  {
    id: 'jwt-token',
    label: 'JWT / Bearer Token',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    id: 'credential-assignment',
    label: 'Explicit Password / Secret Assignment',
    pattern:
      /(?:密码|口令|登录密码|支付密码|银行卡密码|秘钥|密钥|password|passwd|pwd|api[_-]?key|access[_-]?token|secret[_-]?key)\s*(?:是|为|:|：|=)\s*['"`]?([^\s,'"`，。；;]{4,})/gi,
  },
  {
    id: 'payment-card',
    label: 'Bank / Payment Card Number',
    pattern: /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g,
    validate: (match) => {
      const digits = match.replace(/[^0-9]/g, '');
      // Avoid matching dates/timestamps/repeated zeros
      if (/^0+$/.test(digits)) return false;
      return passesLuhn(digits);
    },
  },
  {
    id: 'cn-resident-id',
    label: 'Chinese Resident ID Number',
    pattern: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    validate: isValidChineseId,
  },
];

/**
 * Inspect text for credentials, API keys, payment cards, or sensitive IDs.
 * Never returns raw unmasked secrets in findings so logs/errors remain safe.
 */
export function inspectSecrets(text: string): SecretInspectionResult {
  const findings: SecretFinding[] = [];
  let redactedText = text;

  for (const rule of SECRET_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const matched = match[0];
      if (rule.validate && !rule.validate(matched)) continue;
      findings.push({
        rule: rule.id,
        label: rule.label,
        preview: maskPreview(matched),
      });
    }

    redactedText = redactedText.replace(
      new RegExp(rule.pattern.source, rule.pattern.flags),
      (matched) => {
        if (rule.validate && !rule.validate(matched)) return matched;
        return `[REDACTED:${rule.id}]`;
      },
    );
  }

  return {
    safe: findings.length === 0,
    findings,
    redactedText,
  };
}
