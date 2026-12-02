// @ts-check
/**
 * entitlement/service 单元测试（node:test；临时 SQLite）。
 * 覆盖：权益快照查询（含 unlocks revoked 过滤）、事务预扣/退还（不可为负）、单设备并发锁 429。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import {
  getEntitlementSnapshot,
  hasActiveUnlock,
  getCredits,
  reserveCredit,
  refundCredit,
  acquireDeviceRewriteLock,
  withDeviceRewriteLock,
  isDeviceRewriteLocked,
} from '../src/entitlement/service.js';
import { HttpError } from '../src/pay/errors.js';

const DEVICE_A = '11111111-2222-4333-8444-555555555555';
const DEVICE_B = '22222222-3333-4444-8555-666666666666';
const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

/** 插入一条测试用订单以满足 unlocks 外键约束。 */
function seedOrder(db, orderNo, deviceId, contentHash) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO orders (order_no, out_trade_no, device_id, sku_id, content_hash, amount_fen, status, created_at, expire_at)
     VALUES (?, ?, ?, 'SINGLE_290', ?, 290, 'FULFILLED', ?, ?)`,
  ).run(orderNo, `OUT_${orderNo}`, deviceId, contentHash, now, now + 60_000);
}

describe('entitlement/service', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t9-ent-'));
    db = openDatabase(dir);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('新设备权益快照：credits=0，currentUnlocked=false，空数组', () => {
    const snap = getEntitlementSnapshot(db, DEVICE_A, HASH_1);
    assert.deepEqual(snap, {
      deviceId: DEVICE_A,
      credits: 0,
      currentUnlocked: false,
      unlockedHashes: [],
      redeemedTypes: [],
    });
  });

  it('单次解锁快照只计 revoked=0，已撤销记录不计入 currentUnlocked 与 unlockedHashes', () => {
    seedOrder(db, 'ORD1', DEVICE_A, HASH_1);
    seedOrder(db, 'ORD2', DEVICE_A, HASH_2);
    const now = Date.now();
    db.prepare(
      'INSERT INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, 0, ?)',
    ).run(DEVICE_A, HASH_1, 'ORD1', now);
    db.prepare(
      'INSERT INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, 1, ?)',
    ).run(DEVICE_A, HASH_2, 'ORD2', now + 1);

    const snap1 = getEntitlementSnapshot(db, DEVICE_A, HASH_1);
    assert.equal(snap1.currentUnlocked, true);
    assert.deepEqual(snap1.unlockedHashes, [HASH_1]);

    const snap2 = getEntitlementSnapshot(db, DEVICE_A, HASH_2);
    assert.equal(snap2.currentUnlocked, false);
    assert.deepEqual(snap2.unlockedHashes, [HASH_1]);

    assert.equal(hasActiveUnlock(db, DEVICE_A, HASH_1), true);
    assert.equal(hasActiveUnlock(db, DEVICE_A, HASH_2), false);
  });

  it('reserveCredit 原子预扣与 refundCredit 退还；余量不足抛 402 ENTITLEMENT_REQUIRED', () => {
    // 0 余量不可扣
    assert.throws(
      () => reserveCredit(db, DEVICE_A, 1),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'ENTITLEMENT_REQUIRED',
    );
    assert.equal(getCredits(db, DEVICE_A), 0);

    // 充入 2 次
    const added = refundCredit(db, DEVICE_A, 2);
    assert.equal(added.remainingCredits, 2);

    // 扣 1 次 → 剩 1
    assert.equal(reserveCredit(db, DEVICE_A, 1).remainingCredits, 1);
    // 再扣 1 次 → 剩 0
    assert.equal(reserveCredit(db, DEVICE_A, 1).remainingCredits, 0);
    // 再扣 1 次 → 402 且不产生负数
    assert.throws(
      () => reserveCredit(db, DEVICE_A, 1),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'ENTITLEMENT_REQUIRED',
    );
    assert.equal(getCredits(db, DEVICE_A), 0);

    // 退还 1 次 → 恢复到 1
    assert.equal(refundCredit(db, DEVICE_A, 1).remainingCredits, 1);
    assert.equal(getCredits(db, DEVICE_A), 1);
  });

  it('设备改写并发锁：同设备冲突抛 429 RATE_LIMITED，不同设备互不影响，异常后自动释放', async () => {
    /** @type {Set<string>} */
    const lockSet = new Set();

    const releaseA = acquireDeviceRewriteLock(DEVICE_A, lockSet);
    assert.equal(isDeviceRewriteLocked(DEVICE_A, lockSet), true);

    // 同设备再次获取抛 429
    assert.throws(
      () => acquireDeviceRewriteLock(DEVICE_A, lockSet),
      (e) => e instanceof HttpError && e.status === 429 && e.code === 'RATE_LIMITED',
    );

    // 不同设备可正常获取
    const releaseB = acquireDeviceRewriteLock(DEVICE_B, lockSet);
    assert.equal(isDeviceRewriteLocked(DEVICE_B, lockSet), true);
    releaseB();
    assert.equal(isDeviceRewriteLocked(DEVICE_B, lockSet), false);

    // 释放 A（幂等）
    releaseA();
    releaseA();
    assert.equal(isDeviceRewriteLocked(DEVICE_A, lockSet), false);

    // withDeviceRewriteLock 内部抛错时也必然释放锁
    await assert.rejects(
      withDeviceRewriteLock(
        DEVICE_A,
        async () => {
          assert.equal(isDeviceRewriteLocked(DEVICE_A, lockSet), true);
          throw new Error('boom');
        },
        lockSet,
      ),
      /boom/,
    );
    assert.equal(isDeviceRewriteLocked(DEVICE_A, lockSet), false);
  });
});
