// Vendored from redeem-code-kit v0.1.0 (MIT, author piaoni233),
// https://github.com/piaoni233/redeem-code-kit — src/index.js, unmodified except this header.
// Reason: tests/unit/paywall.test.js cross-checks code-format compatibility with the kit.
// The kit lives in a sibling workspace dir (~/workspace/redeem-code-kit) that GitHub
// Actions checkout cannot see, so the single file the test needs is vendored here.
// Only used by tests/unit/paywall.test.js; production code does not depend on it.

export const DEFAULT_CHARSET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const DEFAULT_SEPARATOR = '-';

function validateFormatOptions(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }

  const {
    prefix = '',
    segments = 1,
    segmentLength = 5,
    separator = DEFAULT_SEPARATOR,
    charset = DEFAULT_CHARSET,
    checkDigit = false,
    random = null,
  } = options;

  if (typeof separator !== 'string') {
    throw new TypeError('separator must be a string');
  }
  // separator 必须能被归一化完全剥离，否则生成/排版出的码无法通过自身校验。
  if (separator.length > 0 && normalizeCode(separator) !== '') {
    throw new RangeError(
      'separator must consist only of whitespace, "-" or "_" (or be empty)'
    );
  }

  if (typeof prefix !== 'string') {
    throw new TypeError('prefix must be a string');
  }
  if (/\s/.test(prefix)) {
    throw new RangeError('prefix must not contain whitespace');
  }
  // 注意：prefix 允许含 separator（如 'STAR-BOMB'）——DESIGN.md 的示例
  // （generateCode/formatCode 的 'STAR-BOMB' 前缀、CLI 的 PREFIX-TYPE 拼接）
  // 要求它能用；归一化会剥离分隔符，校验在归一化后的字符串上做，无歧义。
  // 空白仍拒绝。

  if (typeof segments !== 'number') {
    throw new TypeError('segments must be an integer >= 1');
  }
  if (!Number.isInteger(segments) || segments < 1) {
    throw new RangeError('segments must be an integer >= 1');
  }

  if (typeof segmentLength !== 'number') {
    throw new TypeError('segmentLength must be an integer >= 1');
  }
  if (!Number.isInteger(segmentLength) || segmentLength < 1) {
    throw new RangeError('segmentLength must be an integer >= 1');
  }

  if (typeof charset !== 'string') {
    throw new TypeError('charset must be a string');
  }
  if (charset.length < 2) {
    throw new RangeError('charset must contain at least 2 characters');
  }
  for (const ch of charset) {
    if (normalizeCode(ch).length !== 1) {
      throw new RangeError(
        `charset must not contain characters altered by normalization (${JSON.stringify(ch)})`
      );
    }
  }
  if (new Set(charset).size !== charset.length) {
    throw new RangeError('charset must not contain duplicate characters');
  }
  if (new Set(charset.toUpperCase()).size !== charset.length) {
    throw new RangeError(
      'charset must not contain characters that collide after uppercasing'
    );
  }

  if (typeof checkDigit !== 'boolean') {
    throw new TypeError('checkDigit must be a boolean');
  }

  const payloadLength = segments * segmentLength;
  if (checkDigit && payloadLength < 2) {
    throw new RangeError('segments * segmentLength must be >= 2 when checkDigit is true');
  }

  if (random !== null && typeof random !== 'function') {
    throw new TypeError('random must be a function or null');
  }

  return {
    prefix,
    normalizedPrefix: normalizeCode(prefix),
    segments,
    segmentLength,
    payloadLength,
    separator,
    charset,
    normalizedCharset: charset.toUpperCase(),
    checkDigit,
    random,
  };
}

function computeCheckDigit(body, charset) {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const index = charset.indexOf(body[i]);
    sum += (index + 1) * (i + 1);
  }
  return charset[sum % charset.length];
}

function pickRandomIndex(max, random) {
  if (random !== null) {
    const value = random();
    if (!Number.isFinite(value)) {
      throw new RangeError('random() must return a finite number');
    }
    return Math.min(max - 1, Math.max(0, Math.floor(value * max)));
  }
  if (
    typeof globalThis.crypto === 'object' &&
    globalThis.crypto !== null &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    const limit = Math.floor(0x100000000 / max) * max;
    const buf = new Uint32Array(1);
    let value;
    do {
      globalThis.crypto.getRandomValues(buf);
      value = buf[0];
    } while (value >= limit);
    return value % max;
  }
  return Math.floor(Math.random() * max);
}

function splitSegments(payload, segments, segmentLength) {
  const result = [];
  for (let i = 0; i < segments; i++) {
    const start = i * segmentLength;
    result.push(payload.slice(start, start + segmentLength));
  }
  return result;
}

function formatFromParts(prefix, segments, separator) {
  return prefix.length > 0
    ? `${prefix}${separator}${segments.join(separator)}`
    : segments.join(separator);
}

function generateCodeFromConfig(cfg) {
  const randomLength = cfg.checkDigit ? cfg.payloadLength - 1 : cfg.payloadLength;
  let payload = '';
  for (let i = 0; i < randomLength; i++) {
    payload += cfg.charset[pickRandomIndex(cfg.charset.length, cfg.random)];
  }
  if (cfg.checkDigit) {
    payload += computeCheckDigit(payload, cfg.charset);
  }
  const segs = splitSegments(payload, cfg.segments, cfg.segmentLength);
  return formatFromParts(cfg.prefix, segs, cfg.separator);
}

function validateWithConfig(code, cfg) {
  const normalized = normalizeCode(code);
  if (normalized.length === 0) {
    return { valid: false, code: '', reason: 'empty' };
  }

  const expectedLength = cfg.normalizedPrefix.length + cfg.payloadLength;
  if (
    normalized.length !== expectedLength ||
    !normalized.startsWith(cfg.normalizedPrefix)
  ) {
    return { valid: false, code: normalized, reason: 'invalid-format' };
  }

  const payload = normalized.slice(cfg.normalizedPrefix.length);
  for (let i = 0; i < payload.length; i++) {
    if (cfg.normalizedCharset.indexOf(payload[i]) === -1) {
      return { valid: false, code: normalized, reason: 'invalid-format' };
    }
  }

  if (cfg.checkDigit) {
    const expectedCheck = computeCheckDigit(
      payload.slice(0, -1),
      cfg.normalizedCharset
    );
    if (payload[payload.length - 1] !== expectedCheck) {
      return { valid: false, code: normalized, reason: 'bad-checksum' };
    }
  }

  return {
    valid: true,
    code: normalized,
    prefix: cfg.normalizedPrefix,
    payload,
  };
}

function buildCodeLookup(codes) {
  if (typeof codes === 'function') {
    return codes;
  }
  if (codes === null || typeof codes !== 'object' || Array.isArray(codes)) {
    throw new TypeError('codes must be a plain object, a Map, or a function');
  }
  // 用 toStringTag 判别而非 instanceof / 原型比较，以便接受跨 realm（vm/iframe）的 Map 与对象。
  // 仍拒绝 Set、Date 等内置非码表对象。
  const tag = Object.prototype.toString.call(codes);
  let entries;
  if (tag === '[object Map]') {
    entries = Array.from(codes.entries());
  } else if (tag === '[object Object]') {
    entries = Object.entries(codes);
  } else {
    throw new TypeError('codes must be a plain object, a Map, or a function');
  }
  const map = new Map();
  for (const [key, value] of entries) {
    assertCodeEntry(value, key);
    const normalized = normalizeCode(key);
    if (map.has(normalized)) {
      throw new TypeError(
        `codes contains keys that collide after normalization (${JSON.stringify(key)} -> ${normalized})`
      );
    }
    map.set(normalized, value);
  }
  return (normalized) => map.get(normalized);
}

function assertCodeEntry(entry, key) {
  if (
    entry === null ||
    typeof entry !== 'object' ||
    typeof entry.type !== 'string' ||
    entry.type.length === 0
  ) {
    throw new TypeError(
      `code entry for ${JSON.stringify(key)} must be an object with a non-empty string "type"`
    );
  }
}

export function normalizeCode(code) {
  if (typeof code !== 'string') {
    throw new TypeError('code must be a string');
  }
  return code.replace(/[\s\-_]+/g, '').toUpperCase();
}

export function generateCode(options = {}) {
  const cfg = validateFormatOptions(options);
  return generateCodeFromConfig(cfg);
}

export function generateBatch(count, options = {}) {
  if (typeof count !== 'number') {
    throw new TypeError('count must be an integer >= 1');
  }
  if (!Number.isInteger(count) || count < 1) {
    throw new RangeError('count must be an integer >= 1');
  }

  const cfg = validateFormatOptions(options);
  const effectiveLength = cfg.checkDigit ? cfg.payloadLength - 1 : cfg.payloadLength;
  const maxSpace = Math.pow(cfg.charset.length, effectiveLength);
  if (count > maxSpace) {
    throw new RangeError(
      `count (${count}) exceeds available code space (${maxSpace})`
    );
  }

  const results = [];
  const seen = new Set();
  const maxAttempts = count * 100;
  let attempts = 0;

  while (results.length < count) {
    if (attempts >= maxAttempts) {
      throw new Error(
        `Unable to generate ${count} unique codes within ${maxAttempts} attempts`
      );
    }
    attempts++;
    const code = generateCodeFromConfig(cfg);
    const normalized = normalizeCode(code);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      results.push(code);
    }
  }

  return results;
}

export function validateCode(code, options = {}) {
  const cfg = validateFormatOptions(options);
  return validateWithConfig(code, cfg);
}

export function formatCode(code, options = {}) {
  const cfg = validateFormatOptions(options);
  const result = validateWithConfig(code, cfg);
  if (!result.valid) {
    throw new Error(`Cannot format invalid code (${result.reason})`);
  }
  const segs = splitSegments(result.payload, cfg.segments, cfg.segmentLength);
  return formatFromParts(cfg.prefix, segs, cfg.separator);
}

export function parseCode(code, options = {}) {
  const cfg = validateFormatOptions(options);
  const result = validateWithConfig(code, cfg);
  if (!result.valid) {
    return null;
  }
  const segs = splitSegments(result.payload, cfg.segments, cfg.segmentLength);
  return {
    prefix: result.prefix,
    payload: result.payload,
    segments: segs,
  };
}

export function createMemoryStore() {
  const map = new Map();
  return {
    has(key) {
      return map.has(String(key));
    },
    get(key) {
      return map.get(String(key));
    },
    set(key, value) {
      map.set(String(key), String(value));
    },
  };
}

export function createLocalStorageStore(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  const { prefix = 'rck:', storage } = options;
  if (typeof prefix !== 'string') {
    throw new TypeError('prefix must be a string');
  }

  let target = storage;
  if (target === undefined) {
    try {
      target = globalThis.localStorage;
    } catch {
      target = undefined;
    }
  }

  if (
    !target ||
    typeof target.getItem !== 'function' ||
    typeof target.setItem !== 'function'
  ) {
    throw new Error(
      'localStorage is not available in this environment; provide a custom storage implementing getItem and setItem'
    );
  }

  return {
    has(key) {
      const val = target.getItem(prefix + String(key));
      return val !== null && val !== undefined;
    },
    get(key) {
      const val = target.getItem(prefix + String(key));
      return val === null || val === undefined ? undefined : String(val);
    },
    set(key, value) {
      target.setItem(prefix + String(key), String(value));
    },
  };
}

export class Redeemer {
  #lookup;
  #store;
  #format;
  #keyPrefix;

  constructor(options) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('Redeemer options must be an object');
    }

    const { codes, store, format = {}, keyPrefix = 'rck:' } = options;

    if (
      !store ||
      typeof store !== 'object' ||
      typeof store.has !== 'function' ||
      typeof store.get !== 'function' ||
      typeof store.set !== 'function'
    ) {
      throw new TypeError('store must be an object with has, get, and set methods');
    }

    if (typeof keyPrefix !== 'string') {
      throw new TypeError('keyPrefix must be a string');
    }

    let validatedFormat;
    try {
      validatedFormat = validateFormatOptions(format);
    } catch (err) {
      throw new TypeError(err.message);
    }

    this.#lookup = buildCodeLookup(codes);
    this.#store = store;
    this.#format = validatedFormat;
    this.#keyPrefix = keyPrefix;
  }

  redeem(rawCode) {
    if (rawCode === null || rawCode === undefined) {
      return { ok: false, code: '', reason: 'empty' };
    }

    const validation = validateWithConfig(rawCode, this.#format);
    if (!validation.valid) {
      return { ok: false, code: validation.code, reason: validation.reason };
    }

    const normalized = validation.code;
    const entry = this.#lookup(normalized);
    if (entry === undefined || entry === null) {
      return { ok: false, code: normalized, reason: 'unknown-code' };
    }
    assertCodeEntry(entry, normalized);

    const { type, reward } = entry;
    const codeKey = `${this.#keyPrefix}code:${normalized}`;
    if (this.#store.has(codeKey)) {
      return { ok: false, code: normalized, reason: 'already-redeemed' };
    }

    const typeKey = `${this.#keyPrefix}type:${type}`;
    if (this.#store.has(typeKey)) {
      return { ok: false, code: normalized, reason: 'type-already-claimed' };
    }

    this.#store.set(codeKey, '1');
    this.#store.set(typeKey, '1');

    return {
      ok: true,
      code: normalized,
      type,
      reward,
    };
  }
}
