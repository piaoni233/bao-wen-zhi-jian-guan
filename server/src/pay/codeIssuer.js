// @ts-check
/**
 * 服务端兑换码生成（T8 履约时发码用；T9 codeService 复用）。
 * 与前端 src/entitlement/codeFormat.js、redeem-code-kit@0.1.0 完全一致：
 * 前缀 BW、2 段 × 4 字符、末位校验位；字符集 31 字符（排除 I/L/O/0/1）。
 * 校验位：sum += (index + 1) * (i + 1)，取 charset[sum % 31]。
 */
import { randomInt } from 'node:crypto';

export const CODE_FORMAT = Object.freeze({
  prefix: 'BW',
  segments: 2,
  segmentLength: 4,
  separator: '-',
  checkDigit: true,
});

export const CODE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** @param {string} body 不含校验位的 payload（7 字符） @returns {string} */
export function computeCheckDigit(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    sum += (CODE_CHARSET.indexOf(body[i]) + 1) * (i + 1);
  }
  return CODE_CHARSET[sum % CODE_CHARSET.length];
}

/** 归一化：去空白/分隔符，转大写。 */
export function normalizeCode(code) {
  return String(code || '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
}

/**
 * 校验格式与校验位（与前端 validateCodeFormat 一致）。
 * @param {string} code
 * @returns {{ valid: boolean, reason: 'empty'|'invalid-format'|'bad-checksum'|null, normalized: string }}
 */
export function validateCodeFormat(code) {
  const normalized = normalizeCode(code);
  if (normalized.length === 0) {
    return { valid: false, reason: 'empty', normalized };
  }
  const expectedLength = CODE_FORMAT.prefix.length + CODE_FORMAT.segments * CODE_FORMAT.segmentLength;
  if (normalized.length !== expectedLength || !normalized.startsWith(CODE_FORMAT.prefix)) {
    return { valid: false, reason: 'invalid-format', normalized };
  }
  const payload = normalized.slice(CODE_FORMAT.prefix.length);
  for (const ch of payload) {
    if (!CODE_CHARSET.includes(ch)) {
      return { valid: false, reason: 'invalid-format', normalized };
    }
  }
  if (CODE_FORMAT.checkDigit) {
    const expected = computeCheckDigit(payload.slice(0, -1));
    if (payload[payload.length - 1] !== expected) {
      return { valid: false, reason: 'bad-checksum', normalized };
    }
  }
  return { valid: true, reason: null, normalized };
}

/**
 * 生成一张码。
 * @returns {{ code: string, displayCode: string }} code 为归一化码（BWXXXXXXXX），displayCode 为展示格式（BW-XXXX-XXXX）
 */
export function generateCode() {
  const bodyLen = CODE_FORMAT.segments * CODE_FORMAT.segmentLength - 1; // 7
  let body = '';
  for (let i = 0; i < bodyLen; i += 1) {
    body += CODE_CHARSET[randomInt(CODE_CHARSET.length)];
  }
  const payload = body + computeCheckDigit(body);
  const code = CODE_FORMAT.prefix + payload;
  const displayCode =
    `${CODE_FORMAT.prefix}-${payload.slice(0, 4)}-${payload.slice(4)}`;
  return { code, displayCode };
}
