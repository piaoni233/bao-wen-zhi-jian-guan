// @ts-check
/**
 * AI 改写异步化单元测试（node:test；临时 SQLite + mock 支付宝网关 + mock AI，不联网）。
 * 覆盖（Agent 付费重试 ② 分支）：
 * - 迁移 v3：async_rewrites 表随 openDatabase 建出，重复打开幂等
 * - 首调 processing：无记录 → 建 processing + 后台启动（proxy 超时 120_000）+ 返回 202 信号
 * - processing 期间重试不重复启动 AI，且不重复扣费（余量只扣 1 次）
 * - done 后重试返回存好的改写（200，内容与 result_json 一致，且不再调 AI）
 * - failed 后重试重新启动（failed → processing → done）
 * - 后台成功落库（done + result_json）与后台失败落库（failed + error_code，余量退还）
 * - 核销幂等：processing 期间重试不再调支付宝 verify（网关 verify 只被调 1 次）
 * 运行：node --experimental-sqlite --test server/tests/
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASYNC_REWRITE_STALE_MS, openDatabase, getAsyncRewrite } from '../src/db.js';
import {
  ASYNC_REWRITE_TIMEOUT_MS,
  ASYNC_RETRY_AFTER_SECONDS,
  handleAgentRewrite,
} from '../src/ai/agentRewrite.js';
import { createTrialCode, redeemCode } from '../src/pay/codeService.js';
import { HttpError } from '../src/pay/errors.js';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const HASH = 'd'.repeat(64);

/** 构造一个 Base64 Payment-Proof（官方结构）。 */
function makeProof(tradeNo, paymentProof = 'b'.repeat(64), clientSession = 'sess-1') {
  const obj = { protocol: { payment_proof: paymentProof, trade_no: tradeNo }, method: { client_session: clientSession } };
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

function makePayload() {
  return {
    platform: 'zhihu',
    contentHash: HASH,
    sanitizedPayload: {
      mode: 'rewrite',
      contentHash: HASH,
      maskedOriginalText: '<draft>\n先说结论：测试草稿。\n</draft>',
      diagnosis: { score: 68, tier: 'good', coreIssues: ['开头铺垫太长'] },
    },
  };
}

function makeMockRewrite() {
  return {
    rewrite: {
      fullRewrite: '先说结论：测试改写结果。' + '改写正文内容。'.repeat(20),
      titleMatrix: ['标题一', '标题二', '标题三'],
      coverPrompts: ['封面提示一', '封面提示二'],
      changeNotes: ['改动一'],
    },
    verified: /** @type {const} */ (true),
    attempts: 1,
    usage: { promptTokens: 500, completionTokens: 250 },
  };
}

/** 可手动放行的 Promise（模拟耗时 AI）。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** 轮询等待 async_rewrites 到达指定状态（默认 5 秒超时）。 */
async function waitForAsyncStatus(db, orderNo, status, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const row = getAsyncRewrite(db, orderNo);
    if (row && row.status === status) return row;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for async_rewrites ${orderNo} -> ${status}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 直接插一笔 FULFILLED 单次单（不带 unlocks 行，用于余量扣费场景）。 */
function seedFulfilledOrderNoUnlock(db, deviceId, contentHash) {
  const now = Date.now();
  const orderNo = `ORD_${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(
    `INSERT INTO orders (order_no, out_trade_no, device_id, sku_id, content_hash, amount_fen, status, created_at, expire_at, paid_at)
     VALUES (?, ?, ?, 'SINGLE_290', ?, 290, 'FULFILLED', ?, ?, ?)`,
  ).run(orderNo, `OUT_${orderNo}`, deviceId, contentHash, now, now + 60_000, now);
  return orderNo;
}

describe('async rewrite (agentRewrite ② 分支异步化)', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  /** @type {any} */ let gateway;
  let precreateCalls = 0;
  let verifyCalls = 0;
  /** @type {Set<string>} */ let lockSet;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-async-'));
    db = openDatabase(dir);
    lockSet = new Set();
    precreateCalls = 0;
    verifyCalls = 0;
    gateway = {
      configured: true,
      publicKeyConfigured: false,
      isProduction: false,
      async call(method, biz) {
        if (method === 'alipay.aipay.agent.payment.precreate') {
          precreateCalls += 1;
          return { node: { code: '10000', msg: 'Success', amt_pre_pay_id: `amt_pre_pay_${precreateCalls}` }, signatureVerified: false };
        }
        if (method === 'alipay.aipay.agent.payment.verify') {
          verifyCalls += 1;
          return {
            node: {
              code: '10000', msg: 'Success', active: true,
              out_trade_no: biz.out_trade_no ?? 'BW-UNKNOWN',
              trade_no: biz.trade_no,
              amount: '2.90',
            },
            signatureVerified: false,
          };
        }
        throw new Error(`no mock handler for ${method}`);
      },
    };
  });
  afterEach(() => {
    try {
      db.close();
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  /** 首调建单后把网关 verify 改写为按订单行返回正确 out_trade_no 的版本。 */
  function armVerifyForOrder(orderNo) {
    const orderRow = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(orderNo);
    gateway.call = async (method) => {
      if (method === 'alipay.aipay.agent.payment.verify') {
        verifyCalls += 1;
        return {
          node: {
            code: '10000', msg: 'Success', active: true,
            out_trade_no: orderRow.out_trade_no,
            trade_no: '2026120600000000000000000001',
            amount: '2.90',
          },
          signatureVerified: false,
        };
      }
      throw new Error(`no mock handler for ${method}`);
    };
  }

  it('迁移 v3：async_rewrites 表随 openDatabase 建出，重复打开幂等', async () => {
    const table = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'async_rewrites'`,
    ).get();
    assert.equal(table.name, 'async_rewrites');
    const cols = db.prepare('PRAGMA table_info(async_rewrites)').all().map((c) => c.name);
    assert.deepEqual(cols, ['order_no', 'status', 'result_json', 'error_code', 'created_at', 'updated_at']);
    const version = db.prepare('SELECT MAX(version) AS v FROM schema_version').get();
    assert.ok(version.v >= 3);
    // 重复打开同一库：迁移不重复执行、不报错，表仍在
    db.close();
    db = openDatabase(dir);
    const again = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'async_rewrites'`,
    ).get();
    assert.equal(again.name, 'async_rewrites');
    const versions = db.prepare('SELECT version FROM schema_version ORDER BY version').all().map((r) => r.version);
    assert.equal(new Set(versions).size, versions.length);
    assert.ok(versions.includes(3));
  });

  it('首调 processing：无记录 → 建 processing + 后台启动（超时 120 秒）+ 返回 202 信号', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    armVerifyForOrder(first.orderNo);

    let proxyCalls = 0;
    /** @type {any} */ let seenProxyOptions;
    const gate = deferred();
    const res = await handleAgentRewrite(db, gateway, {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
      orderNo: first.orderNo,
    }, {
      lockSet,
      proxyFn: async (_db, _input, proxyOptions) => {
        proxyCalls += 1;
        seenProxyOptions = proxyOptions;
        await gate.promise;
        return makeMockRewrite();
      },
    });
    // 立即返回 202 信号，不等 AI
    assert.equal(res.kind, 'processing');
    if (res.kind !== 'processing') throw new Error('unreachable');
    assert.equal(res.orderNo, first.orderNo);
    assert.equal(res.retryAfterSeconds, ASYNC_RETRY_AFTER_SECONDS);
    assert.equal(res.retryAfterSeconds, 20);
    // 记录已建 processing，后台 AI 已启动一次，且超时放宽到 120 秒
    const row = getAsyncRewrite(db, first.orderNo);
    assert.equal(row.status, 'processing');
    assert.equal(row.result_json, null);
    assert.equal(proxyCalls, 1);
    assert.equal(seenProxyOptions.timeoutMs, ASYNC_REWRITE_TIMEOUT_MS);
    assert.equal(seenProxyOptions.timeoutMs, 120_000);
    // 放行后台，落库 done
    gate.resolve();
    await waitForAsyncStatus(db, first.orderNo, 'done');
    assert.equal(proxyCalls, 1);
  });

  it('processing 期间重试不重复启动 AI，且不重复扣费（余量只扣 1 次）', async () => {
    // 已 FULFILLED 但无 unlock：后台改写走余量扣费（trial 码给 1 次）
    const orderNo = seedFulfilledOrderNoUnlock(db, DEVICE_ID, HASH);
    const code = createTrialCode(db);
    redeemCode(db, { deviceId: DEVICE_ID, code });
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 1);

    let proxyCalls = 0;
    const gate = deferred();
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
    };
    const opts = {
      lockSet,
      proxyFn: async () => {
        proxyCalls += 1;
        await gate.promise;
        return makeMockRewrite();
      },
    };
    const first = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(first.kind, 'processing');
    // 后台已预扣 1 次（余量 1 → 0）
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 0);
    assert.equal(proxyCalls, 1);
    // processing 期间重试：仍 202，不调 AI、不再扣费、不撞锁（不抛 429）
    const second = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(second.kind, 'processing');
    if (second.kind !== 'processing') throw new Error('unreachable');
    assert.equal(second.orderNo, orderNo);
    assert.equal(proxyCalls, 1);
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM audit_log WHERE event = 'credit_deducted'`).get().n, 1);
    // 放行后台完成，done 后重试拿结果且不再调 AI
    gate.resolve();
    await waitForAsyncStatus(db, orderNo, 'done');
    const third = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(third.kind, 'rewrite');
    assert.equal(proxyCalls, 1);
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 0);
  });

  it('D1：过期 processing 行可被接管重启（服务崩溃后重试不再永久卡 202）', async () => {
    // 已 FULFILLED 且带 unlock（真实付费单场景：verifyOrder 已建解锁，后台改写
    // 走解锁不扣余量；崩溃重启后解锁仍在库里，第二个后台任务可继续用它）
    const orderNo = seedFulfilledOrderNoUnlock(db, DEVICE_ID, HASH);
    db.prepare(
      `INSERT INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, 0, ?)`,
    ).run(DEVICE_ID, HASH, orderNo, Date.now());

    // 第一次调用：后台任务启动后“崩溃”（gate 永远不放行，模拟进程死掉）
    let proxyCalls1 = 0;
    const gate1 = deferred();
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
    };
    const opts1 = {
      lockSet,
      proxyFn: async () => {
        proxyCalls1 += 1;
        await gate1.promise;
        return makeMockRewrite();
      },
    };
    const first = await handleAgentRewrite(db, gateway, retryInput, opts1);
    assert.equal(first.kind, 'processing');
    assert.equal(proxyCalls1, 1);
    assert.equal(getAsyncRewrite(db, orderNo).status, 'processing');

    // 模拟崩溃后时间流逝：把 processing 行的 updated_at 推到过期阈值之外
    db.prepare(`UPDATE async_rewrites SET updated_at = ? WHERE order_no = ?`).run(
      Date.now() - ASYNC_REWRITE_STALE_MS - 1000,
      orderNo,
    );
    // 新进程的锁集合是空的（重启后内存锁清空），用新 lockSet 模拟重启
    let proxyCalls2 = 0;
    const opts2 = {
      lockSet: new Set(),
      proxyFn: async () => {
        proxyCalls2 += 1;
        return makeMockRewrite();
      },
    };
    // 重试：过期 processing 不再直接返 202，而是接管并重启后台任务
    const second = await handleAgentRewrite(db, gateway, retryInput, opts2);
    assert.equal(second.kind, 'processing');
    assert.equal(proxyCalls2, 1, '过期 processing 应重启后台任务，而不是只返 202');
    // 接管后 updated_at 被刷新为当前时间
    const after = getAsyncRewrite(db, orderNo);
    assert.equal(after.status, 'processing');
    assert.ok(Date.now() - Number(after.updated_at) < ASYNC_REWRITE_STALE_MS);
    // 新后台任务完成，done 后重试拿结果
    await waitForAsyncStatus(db, orderNo, 'done');
    const third = await handleAgentRewrite(db, gateway, retryInput, opts2);
    assert.equal(third.kind, 'rewrite');
    assert.equal(proxyCalls2, 1);
  });

  it('done 后重试返回存好的改写（内容与 result_json 一致）', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    armVerifyForOrder(first.orderNo);
    let proxyCalls = 0;
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
      orderNo: first.orderNo,
    };
    const opts = {
      lockSet,
      proxyFn: async () => { proxyCalls += 1; return makeMockRewrite(); },
    };
    const processing = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(processing.kind, 'processing');
    const doneRow = await waitForAsyncStatus(db, first.orderNo, 'done');
    assert.ok(doneRow.result_json);
    const stored = JSON.parse(doneRow.result_json);
    assert.equal(stored.verified, true);
    assert.equal(stored.orderNo, first.orderNo);
    // done 后重试：直接返回存好的改写，不再调 AI
    const res = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(res.kind, 'rewrite');
    if (res.kind !== 'rewrite') throw new Error('unreachable');
    assert.deepEqual(res.rewrite, stored);
    assert.equal(res.rewrite.fullRewrite, makeMockRewrite().rewrite.fullRewrite);
    assert.equal(proxyCalls, 1);
  });

  it('failed 后重试重新启动：后台失败落库 failed + error_code、余量退还，再重试可成功', async () => {
    const orderNo = seedFulfilledOrderNoUnlock(db, DEVICE_ID, HASH);
    const code = createTrialCode(db);
    redeemCode(db, { deviceId: DEVICE_ID, code });
    let proxyCalls = 0;
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
    };
    const opts = {
      lockSet,
      proxyFn: async () => {
        proxyCalls += 1;
        if (proxyCalls === 1) {
          throw new HttpError(504, 'AI_TIMEOUT', 'AI 超时', true);
        }
        return makeMockRewrite();
      },
    };
    const first = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(first.kind, 'processing');
    // 后台失败落库：failed + error_code，预扣的余量已退还（1 → 0 → 1）
    const failedRow = await waitForAsyncStatus(db, orderNo, 'failed');
    assert.equal(failedRow.error_code, 'AI_TIMEOUT');
    assert.equal(failedRow.result_json, null);
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 1);
    // failed 后重试：重新建 processing、重新启动后台（第 2 次 AI 调用）
    const second = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(second.kind, 'processing');
    await waitForAsyncStatus(db, orderNo, 'done');
    assert.equal(proxyCalls, 2);
    // 再重试拿存好的改写
    const third = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(third.kind, 'rewrite');
    if (third.kind !== 'rewrite') throw new Error('unreachable');
    assert.equal(third.rewrite.verified, true);
    assert.equal(db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID).credits, 0);
  });

  it('核销幂等：processing 期间重试不再调支付宝 verify', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    armVerifyForOrder(first.orderNo);
    const gate = deferred();
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
      orderNo: first.orderNo,
    };
    const opts = {
      lockSet,
      proxyFn: async () => { await gate.promise; return makeMockRewrite(); },
    };
    await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(verifyCalls, 1); // 首个重试核销调 1 次 verify
    // processing 期间重试：verifyOrder 走已 FULFILLED 幂等分支，不再调网关
    const second = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(second.kind, 'processing');
    assert.equal(verifyCalls, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 1);
    gate.resolve();
    await waitForAsyncStatus(db, first.orderNo, 'done');
    const third = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(third.kind, 'rewrite');
    assert.equal(verifyCalls, 1);
  });

  it('后台任务异常不抛到请求里：首个重试仍返回 processing（不 reject）', async () => {
    const orderNo = seedFulfilledOrderNoUnlock(db, DEVICE_ID, HASH);
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
    };
    // 无余量、无解锁：后台 handleRewrite 会因 402 ENTITLEMENT_REQUIRED 失败
    const res = await handleAgentRewrite(db, gateway, retryInput, {
      lockSet,
      proxyFn: async () => makeMockRewrite(),
    });
    assert.equal(res.kind, 'processing');
    const failedRow = await waitForAsyncStatus(db, orderNo, 'failed');
    assert.equal(failedRow.error_code, 'ENTITLEMENT_REQUIRED');
  });
});
