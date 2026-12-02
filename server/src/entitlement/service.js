// @ts-check
/**
 * 权益快照查询、原子预扣/退还与单设备改写并发锁（T9；设计 04 §2.2/§4.2、05 §5.4、06 §3.3/§3.4）。
 * - 服务端 SQLite 是权益与解锁的唯一权威，entitlements.credits 由 CHECK (credits >= 0) 兜底。
 * - 进程内按 deviceId 维护改写并发锁，同一设备同时只允许 1 个改写进行，冲突抛 429 RATE_LIMITED。
 */
import { HttpError } from '../pay/errors.js';

/** 进程内默认改写并发锁集合（按 deviceId 维度）。 @type {Set<string>} */
const defaultRewriteLockSet = new Set();

/**
 * 安全解析 entitlements.redeemed_types JSON 数组。
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseRedeemedTypes(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 查询设备当前权益快照（GET /api/entitlements）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @param {string} [contentHash]
 * @returns {{
 *   deviceId: string,
 *   credits: number,
 *   currentUnlocked: boolean,
 *   unlockedHashes: string[],
 *   redeemedTypes: string[],
 * }}
 * @throws {HttpError} 400 INVALID_DEVICE
 */
export function getEntitlementSnapshot(db, deviceId, contentHash) {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
  }
  const cleanDeviceId = deviceId.trim();

  /** @type {Record<string, any>|undefined} */
  const entRow = db
    .prepare('SELECT credits, redeemed_types FROM entitlements WHERE device_id = ?')
    .get(cleanDeviceId);

  const credits = entRow ? Number(entRow.credits) : 0;
  const redeemedTypes = parseRedeemedTypes(entRow?.redeemed_types);

  /** @type {Array<Record<string, any>>} */
  const unlockRows = db
    .prepare(
      'SELECT content_hash FROM unlocks WHERE device_id = ? AND revoked = 0 ORDER BY created_at ASC',
    )
    .all(cleanDeviceId);

  const unlockedHashes = unlockRows.map((r) => String(r.content_hash));
  const cleanHash = typeof contentHash === 'string' && contentHash.trim() ? contentHash.trim() : '';
  const currentUnlocked = Boolean(cleanHash && unlockedHashes.includes(cleanHash));

  return {
    deviceId: cleanDeviceId,
    credits,
    currentUnlocked,
    unlockedHashes,
    redeemedTypes,
  };
}

/**
 * 判断设备对指定 contentHash 是否有未撤销的单次解锁记录。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @param {string} contentHash
 * @returns {boolean}
 */
export function hasActiveUnlock(db, deviceId, contentHash) {
  if (!deviceId || !contentHash) return false;
  const row = db
    .prepare(
      'SELECT 1 AS ok FROM unlocks WHERE device_id = ? AND content_hash = ? AND revoked = 0 LIMIT 1',
    )
    .get(deviceId, contentHash);
  return Boolean(row);
}

/**
 * 查询设备当前次卡余量。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @returns {number}
 */
export function getCredits(db, deviceId) {
  /** @type {Record<string, any>|undefined} */
  const row = db
    .prepare('SELECT credits FROM entitlements WHERE device_id = ?')
    .get(deviceId);
  return row ? Number(row.credits) : 0;
}

/**
 * 在同一 SQLite 事务内原子预扣次卡额度（不足则抛 402 ENTITLEMENT_REQUIRED；数据库 CHECK 约束保底不为负）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @param {number} [amount=1]
 * @returns {{ remainingCredits: number }}
 * @throws {HttpError} 402 ENTITLEMENT_REQUIRED
 */
export function reserveCredit(db, deviceId, amount = 1) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('reserveCredit amount must be a positive integer');
  }
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const updateRes = db
      .prepare(
        `UPDATE entitlements
         SET credits = credits - ?, updated_at = ?
         WHERE device_id = ? AND credits >= ?`,
      )
      .run(amount, now, deviceId, amount);

    if (Number(updateRes.changes) !== 1) {
      throw new HttpError(
        402,
        'ENTITLEMENT_REQUIRED',
        '本篇改写尚未解锁：请先支付单次解锁或兑换次卡 / 体验码。',
        false,
      );
    }

    /** @type {Record<string, any>|undefined} */
    const row = db
      .prepare('SELECT credits FROM entitlements WHERE device_id = ?')
      .get(deviceId);
    const remainingCredits = Number(row?.credits ?? 0);

    db.exec('COMMIT');
    return { remainingCredits };
  } catch (/** @type {any} */ err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚或无事务 */
    }
    throw err;
  }
}

/**
 * 在同一 SQLite 事务内退还预扣的次卡额度。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @param {number} [amount=1]
 * @returns {{ remainingCredits: number }}
 */
export function refundCredit(db, deviceId, amount = 1) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('refundCredit amount must be a positive integer');
  }
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO entitlements (device_id, credits, redeemed_types, updated_at)
       VALUES (?, ?, '[]', ?)
       ON CONFLICT(device_id) DO UPDATE SET
         credits = credits + excluded.credits,
         updated_at = excluded.updated_at`,
    ).run(deviceId, amount, now);

    /** @type {Record<string, any>|undefined} */
    const row = db
      .prepare('SELECT credits FROM entitlements WHERE device_id = ?')
      .get(deviceId);
    const remainingCredits = Number(row?.credits ?? amount);

    db.exec('COMMIT');
    return { remainingCredits };
  } catch (/** @type {any} */ err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚或无事务 */
    }
    throw err;
  }
}

/**
 * 获取单设备改写并发锁；若该设备已有改写进行中则抛 429 RATE_LIMITED。
 * 返回幂等释放函数。
 * @param {string} deviceId
 * @param {Set<string>} [lockSet=defaultRewriteLockSet]
 * @returns {() => void}
 * @throws {HttpError} 429 RATE_LIMITED
 */
export function acquireDeviceRewriteLock(deviceId, lockSet = defaultRewriteLockSet) {
  if (lockSet.has(deviceId)) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      '请求过于频繁，当前设备已有改写任务进行中，请稍后再试；本次未扣减额度。',
      true,
    );
  }
  lockSet.add(deviceId);
  let released = false;
  return () => {
    if (!released) {
      released = true;
      lockSet.delete(deviceId);
    }
  };
}

/**
 * 在单设备改写并发锁保护下执行异步任务，无论成功或异常均自动释放锁。
 * @template T
 * @param {string} deviceId
 * @param {() => Promise<T>} fn
 * @param {Set<string>} [lockSet=defaultRewriteLockSet]
 * @returns {Promise<T>}
 */
export async function withDeviceRewriteLock(deviceId, fn, lockSet = defaultRewriteLockSet) {
  const release = acquireDeviceRewriteLock(deviceId, lockSet);
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * 查询设备当前是否处于改写锁定状态（测试/诊断用）。
 * @param {string} deviceId
 * @param {Set<string>} [lockSet=defaultRewriteLockSet]
 * @returns {boolean}
 */
export function isDeviceRewriteLocked(deviceId, lockSet = defaultRewriteLockSet) {
  return lockSet.has(deviceId);
}
