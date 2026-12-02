// @ts-check

/**
 * 兑换码格式模块（T5；详细设计 05 §5.1）
 * 码格式与 redeem-code-kit@0.1.0 完全一致（前缀 BW、2 段 × 4 字符、校验位），
 * 本模块是前端预检的轻量镜像：只校验格式与校验位，不查库、不发码。
 * 权威核销在服务端 SQLite 事务（05 §5.3），前端结果一律以后端返回为准。
 * generateCode 仅供 Mock 后端与本地测试使用，生产发码走服务端 codeService。
 */

/** 全系统统一码格式（05 §5.1）。 */
export const CODE_FORMAT = Object.freeze({
  prefix: 'BW',
  segments: 2,
  segmentLength: 4,
  separator: '-',
  checkDigit: true,
});

/** 码字符集（31 字符，排除易混淆的 I/L/O/0/1，与 kit 的 DEFAULT_CHARSET 一致）。 */
export const CODE_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * 归一化兑换码：去空白/分隔符，转大写（与 kit 的 normalizeCode 一致）。
 * @param {string} code
 * @returns {string}
 */
export function normalizeCode(code) {
  return String(code || '')
    .replace(/[\s\-_]+/g, '')
    .toUpperCase();
}

/**
 * 计算校验位：sum += (index + 1) * (i + 1)，取 charset[sum % 31]（与 kit 一致）。
 * @param {string} body 不含校验位的 payload
 * @returns {string}
 */
export function computeCheckDigit(body) {
  let sum = 0;
  for (let i = 0; i < body.length; i += 1) {
    sum += (CODE_CHARSET.indexOf(body[i]) + 1) * (i + 1);
  }
  return CODE_CHARSET[sum % CODE_CHARSET.length];
}

/**
 * 前端格式预检。
 * @param {string} code 用户输入的兑换码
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
 * 把归一化码排版为 BW-XXXX-XXXX 展示格式（无效码抛错）。
 * @param {string} code
 * @returns {string}
 */
export function formatCodeDisplay(code) {
  const result = validateCodeFormat(code);
  if (!result.valid) {
    throw new Error(`无法排版无效兑换码（${result.reason}）`);
  }
  const payload = result.normalized.slice(CODE_FORMAT.prefix.length);
  const segs = [];
  for (let i = 0; i < CODE_FORMAT.segments; i += 1) {
    segs.push(payload.slice(i * CODE_FORMAT.segmentLength, (i + 1) * CODE_FORMAT.segmentLength));
  }
  return `${CODE_FORMAT.prefix}${CODE_FORMAT.separator}${segs.join(CODE_FORMAT.separator)}`;
}

/**
 * 生成一枚格式有效的兑换码（仅 Mock 后端与本地测试使用；生产发码走服务端）。
 * @returns {string}
 */
export function generateCode() {
  const randomLength = CODE_FORMAT.segments * CODE_FORMAT.segmentLength - 1;
  let payload = '';
  const buf = new Uint8Array(randomLength);
  try {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(buf);
      for (const b of buf) payload += CODE_CHARSET[b % CODE_CHARSET.length];
    } else {
      throw new Error('no crypto');
    }
  } catch {
    for (let i = 0; i < randomLength; i += 1) {
      payload += CODE_CHARSET[Math.floor(Math.random() * CODE_CHARSET.length)];
    }
  }
  payload += computeCheckDigit(payload);
  return formatCodeDisplay(`${CODE_FORMAT.prefix}${payload}`);
}

/**
 * 预检失败原因对应的用户可见文案（与 04 §6 异常矩阵一致）。
 * @param {'empty'|'invalid-format'|'bad-checksum'} reason
 * @returns {string}
 */
export function codeFormatErrorMessage(reason) {
  if (reason === 'empty') return '请输入兑换码。';
  if (reason === 'bad-checksum') return '兑换码校验位不正确，请检查是否输错字符。';
  return '兑换码无效，请检查是否多输或漏输字符。';
}
