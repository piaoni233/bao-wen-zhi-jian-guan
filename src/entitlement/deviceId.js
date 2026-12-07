// @ts-check

/**
 * 设备身份模块（T6；详细设计 04 §1.1、05 §6）
 * - deviceId：首次访问生成 UUID v4，存 localStorage（键 bw:device-id）；刷新不变，清缓存后重新生成
 * - deviceToken：启动时调 POST /api/device/token 换取（HMAC，有效期 24 小时，过期自动续）
 * - bw: 前缀 localStorage 键表（见 STORAGE_KEYS）：credits / unlockedHashes / redeemedTypes
 *   仅作展示缓存，权威记账在服务端 SQLite，见 04 §7
 * - computeContentHash：SHA-256（crypto.subtle；不可用时回退 FNV-1a 64 位，仅作本地去重键，不作安全用途）
 *
 * 本模块不直接调网络：换取 token 的 fetch 由调用方以 fetchToken 回调注入，
 * 避免与 api/backendClient.js 循环依赖。
 */

/** bw: 前缀 localStorage 键表。 */
export const STORAGE_KEYS = Object.freeze({
  deviceId: 'bw:device-id',
  deviceToken: 'bw:device-token',
  deviceTokenExpiresAt: 'bw:device-token-expires-at',
  /** 展示缓存：次卡余量（权威在服务端）。 */
  credits: 'bw:credits',
  /** 展示缓存：已解锁的 contentHash 列表（JSON 数组，权威在服务端）。 */
  unlockedHashes: 'bw:unlocked-hashes',
  /** 展示缓存：已领取的码种列表（JSON 数组，权威在服务端）。 */
  redeemedTypes: 'bw:redeemed-types',
});

/** 设备 Token 有效期（24 小时，与后端 POST /api/device/token 约定一致）。 */
export const DEVICE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Token 续期提前量：过期前 60 秒即视为过期，触发重新换取。 */
export const TOKEN_RENEW_SKEW_MS = 60 * 1000;

/** localStorage 不可用时的进程内内存存储（单例，保证同会话内 deviceId 稳定）。 */
const memoryStorageMap = new Map();
/** @type {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null} */
let memoryStorageSingleton = null;

/**
 * 浏览器存储访问封装（localStorage 不可用时静默降级为内存 Map，不抛错）。
 * @param {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null|undefined} [storage]
 * @returns {Pick<Storage, 'getItem'|'setItem'|'removeItem'>}
 */
export function resolveStorage(storage) {
  if (storage) return storage;
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // 隐私模式等场景 localStorage 可能抛错，降级为内存存储
  }
  if (!memoryStorageSingleton) {
    memoryStorageSingleton = {
      getItem: (k) => (memoryStorageMap.has(k) ? String(memoryStorageMap.get(k)) : null),
      setItem: (k, v) => {
        memoryStorageMap.set(k, String(v));
      },
      removeItem: (k) => {
        memoryStorageMap.delete(k);
      },
    };
  }
  return memoryStorageSingleton;
}

/**
 * 生成 UUID v4（优先 crypto.randomUUID，否则用 getRandomValues / Math.random 拼装）。
 * @returns {string}
 */
export function generateDeviceId() {
  try {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // 忽略，走回退路径
  }
  /** @type {number[]} */
  let bytes;
  try {
    const buf = new Uint8Array(16);
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
      globalThis.crypto.getRandomValues(buf);
      bytes = [...buf];
    } else {
      throw new Error('no crypto');
    }
  } catch {
    bytes = Array.from({ length: 16 }, () => Math.floor(Math.random() * 256));
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 读取或生成持久化 deviceId（刷新不变；清缓存后重新生成）。
 * @param {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null|undefined} [storage]
 * @returns {string}
 */
export function getOrCreateDeviceId(storage) {
  const store = resolveStorage(storage);
  let id = null;
  try {
    id = store.getItem(STORAGE_KEYS.deviceId);
  } catch {
    id = null;
  }
  if (typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id.trim())) {
    return id.trim();
  }
  const fresh = generateDeviceId();
  try {
    store.setItem(STORAGE_KEYS.deviceId, fresh);
  } catch {
    // 存储不可写时返回本次会话 ID，不抛错
  }
  return fresh;
}

/**
 * 判断缓存的 Token 是否已过期（含 60 秒续期提前量）。
 * @param {number|string|null|undefined} expiresAtMs
 * @param {number} [nowMs=Date.now()]
 * @returns {boolean}
 */
export function isTokenExpired(expiresAtMs, nowMs = Date.now()) {
  const exp = typeof expiresAtMs === 'string' ? Number(expiresAtMs) : expiresAtMs;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return true;
  return nowMs + TOKEN_RENEW_SKEW_MS >= exp;
}

/**
 * 校验缓存 Token 的形状与绑定（复用前最后一道关；前端无法验 HMAC 签名，
 * 但能排除「格式上就不可能通过后端 verifyDeviceToken」的坏 Token）。
 *
 * 后端 Token 格式（server/src/pay/deviceAuth.js）：
 * `<deviceId>.<expiresAtMs>.<base64url(HMAC-SHA256(deviceId.expiresAtMs))>`。
 * 以下任一不符即不可用，必须重新换取：
 * - 不是 3 段点号分隔（Mock 客户端发的 `mock-token-xxxxxxxx` 只有 1 段，
 *   B1 切生产后端前已缓存在浏览器里，凭时间戳复用会 401 到过期）；
 * - 第 1 段不是当前 deviceId（deviceId 重生成后旧 Token 仍在缓存里时）；
 * - 第 2 段不是纯数字过期时间戳；第 3 段不是 base64url 签名。
 * @param {string} token
 * @param {string} deviceId
 * @returns {boolean}
 */
export function isUsableDeviceToken(token, deviceId) {
  if (typeof token !== 'string') return false;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return false;
  const [tokenDeviceId, expStr, sig] = parts;
  if (tokenDeviceId !== deviceId) return false;
  if (!/^\d+$/.test(expStr)) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(sig)) return false;
  return true;
}

/**
 * FNV-1a 64 位哈希回退（仅在 crypto.subtle 不可用时用于内容去重键，不作安全用途）。
 * @param {string} text
 * @returns {string}
 */
function fnv1a64Hex(text) {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK = (1n << 64n) - 1n;
  let hash = FNV_OFFSET;
  const bytes = new TextEncoder().encode(text);
  for (const b of bytes) {
    hash ^= BigInt(b);
    hash = (hash * FNV_PRIME) & MASK;
  }
  return `fnv1a64-${hash.toString(16).padStart(16, '0')}`;
}

/**
 * 计算内容哈希（平台 + 原始文本 → SHA-256 hex；用于单次解锁绑定与去重）。
 * @param {import('../types.js').Platform} platform
 * @param {string} rawText
 * @returns {Promise<string>}
 */
export async function computeContentHash(platform, rawText) {
  const input = `${platform}\n${String(rawText || '')}`;
  try {
    if (
      typeof globalThis.crypto !== 'undefined' &&
      globalThis.crypto.subtle &&
      typeof globalThis.crypto.subtle.digest === 'function'
    ) {
      const digest = await globalThis.crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(input),
      );
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // 回退到 FNV-1a
  }
  return fnv1a64Hex(input);
}

/**
 * 获取设备身份：{ deviceId, deviceToken }。
 * Token 有缓存且未过期时直接复用；缺失、过期或形状/绑定不可用时调 fetchToken 换取并缓存。
 * forceRefresh=true 时先清除缓存 Token 再换取（后端 401 后的恢复路径；换取失败不留脏缓存）。
 * @param {{
 *   fetchToken: (deviceId: string) => Promise<{ deviceToken: string, expiresAt: string|number }>,
 *   storage?: Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null,
 *   nowFn?: () => number,
 *   forceRefresh?: boolean
 * }} params
 * @returns {Promise<{ deviceId: string, deviceToken: string }>}
 */
export async function getDeviceIdentity({ storage, fetchToken, nowFn = () => Date.now(), forceRefresh = false }) {
  const store = resolveStorage(storage);
  const deviceId = getOrCreateDeviceId(store);

  if (forceRefresh) {
    // 先清坏缓存：换取失败时不留旧 Token，避免下次请求继续拿它 401。
    try {
      store.removeItem(STORAGE_KEYS.deviceToken);
      store.removeItem(STORAGE_KEYS.deviceTokenExpiresAt);
    } catch {
      // 忽略
    }
  } else {
    let cachedToken = null;
    let cachedExpires = null;
    try {
      cachedToken = store.getItem(STORAGE_KEYS.deviceToken);
      cachedExpires = store.getItem(STORAGE_KEYS.deviceTokenExpiresAt);
    } catch {
      cachedToken = null;
      cachedExpires = null;
    }
    if (
      typeof cachedToken === 'string' &&
      cachedToken.trim() &&
      !isTokenExpired(cachedExpires, nowFn()) &&
      isUsableDeviceToken(cachedToken.trim(), deviceId)
    ) {
      return { deviceId, deviceToken: cachedToken.trim() };
    }
  }

  const { deviceToken, expiresAt } = await fetchToken(deviceId);
  const token = String(deviceToken || '').trim();
  if (!token) {
    throw new Error('换取设备 Token 失败：服务端未返回 Token');
  }
  const expiresMs = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number(expiresAt);
  try {
    store.setItem(STORAGE_KEYS.deviceToken, token);
    store.setItem(
      STORAGE_KEYS.deviceTokenExpiresAt,
      String(Number.isFinite(expiresMs) ? expiresMs : nowFn() + DEVICE_TOKEN_TTL_MS),
    );
  } catch {
    // 缓存写失败不阻断本次使用
  }
  return { deviceId, deviceToken: token };
}

/**
 * 清除本设备身份与展示缓存（换设备 / 测试用；服务端权益不受影响，凭兑换码找回）。
 * @param {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null|undefined} [storage]
 */
export function clearDeviceIdentity(storage) {
  const store = resolveStorage(storage);
  for (const key of Object.values(STORAGE_KEYS)) {
    try {
      store.removeItem(key);
    } catch {
      // 忽略
    }
  }
}

/**
 * 读取展示用权益缓存（仅展示；权威在服务端 GET /api/entitlements）。
 * @param {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null|undefined} [storage]
 * @returns {{ credits: number, unlockedHashes: string[], redeemedTypes: string[] }}
 */
export function readDisplayEntitlementCache(storage) {
  const store = resolveStorage(storage);
  /** @param {string} key @returns {string[]} */
  const readList = (key) => {
    try {
      const raw = store.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  let credits = 0;
  try {
    credits = Number(store.getItem(STORAGE_KEYS.credits) || 0) || 0;
  } catch {
    credits = 0;
  }
  return {
    credits: Math.max(0, Math.floor(credits)),
    unlockedHashes: readList(STORAGE_KEYS.unlockedHashes),
    redeemedTypes: readList(STORAGE_KEYS.redeemedTypes),
  };
}

/**
 * 写入展示用权益缓存（仅展示；服务端返回后由调用方同步）。
 * @param {Pick<Storage, 'getItem'|'setItem'|'removeItem'>|null|undefined} [storage]
 * @param {{ credits?: number, unlockedHashes?: string[], redeemedTypes?: string[] }} [patch]
 */
export function writeDisplayEntitlementCache(storage, patch = {}) {
  const store = resolveStorage(storage);
  try {
    if (typeof patch.credits === 'number') {
      store.setItem(STORAGE_KEYS.credits, String(Math.max(0, Math.floor(patch.credits))));
    }
    if (Array.isArray(patch.unlockedHashes)) {
      store.setItem(STORAGE_KEYS.unlockedHashes, JSON.stringify(patch.unlockedHashes));
    }
    if (Array.isArray(patch.redeemedTypes)) {
      store.setItem(STORAGE_KEYS.redeemedTypes, JSON.stringify(patch.redeemedTypes));
    }
  } catch {
    // 展示缓存写失败不阻断
  }
}
