// @ts-check
/**
 * Agent 侧 402 协议单元测试（Path A；node:test；临时 SQLite + mock 支付宝网关 + mock AI，不联网）。
 * 覆盖：
 * - 首调无权益 → payment_required（402 信号），库里 PENDING 且含 amt_pre_pay_id
 * - 首调重复调用复用同一订单，不重复 precreate
 * - 首调有解锁 → 直接改写（200，不建单）
 * - 首调有余量 → 直接改写扣 1 次
 * - 首调入参非法（platform / contentHash / payload）→ 400，且不建单
 * - 重试带假 Payment-Proof → 402 PAYMENT_NOT_CONFIRMED，不履约（TC-SEC-01）
 * - 重试带真 Proof（mock verify 成功）→ 核销 + 履约 + 改写
 * - 重试已 FULFILLED 订单 → 幂等，不重复履约，改写照常
 * - 重试 orderNo 不属于当前设备 → 403；无待核销订单 → 404
 * 运行：node --experimental-sqlite --test server/tests/
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { handleAgentRewrite, findPendingAgentOrder } from '../src/ai/agentRewrite.js';
import { createTrialCode, redeemCode } from '../src/pay/codeService.js';
import { HttpError, AlipayError } from '../src/pay/errors.js';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_DEVICE = '99999999-8888-4777-8666-555555555555';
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

/** 轮询等待后台异步改写落库（默认 5 秒超时）。 */
async function waitForAsyncStatus(db, orderNo, status, timeoutMs = 5000) {
  const start = Date.now();
  for (;;) {
    const row = db.prepare('SELECT status FROM async_rewrites WHERE order_no = ?').get(orderNo);
    if (row && row.status === status) return row;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timeout waiting for async_rewrites ${orderNo} -> ${status}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

function seedUnlock(db, deviceId, contentHash) {
  const now = Date.now();
  const orderNo = `ORD_${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(
    `INSERT INTO orders (order_no, out_trade_no, device_id, sku_id, content_hash, amount_fen, status, created_at, expire_at)
     VALUES (?, ?, ?, 'SINGLE_290', ?, 290, 'FULFILLED', ?, ?)`,
  ).run(orderNo, `OUT_${orderNo}`, deviceId, contentHash, now, now + 60_000);
  db.prepare(
    'INSERT INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(deviceId, contentHash, orderNo, 0, now);
}

describe('handleAgentRewrite', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  /** @type {any} */ let gateway;
  let precreateCalls = 0;
  /** @type {Set<string>} */ let lockSet;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-pa-'));
    db = openDatabase(dir);
    lockSet = new Set();
    precreateCalls = 0;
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
          // 默认：verify 成功（trade_no 与调用方传入一致，金额 2.90）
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

  it('首调无权益 → payment_required，库里 PENDING 且含 amt_pre_pay_id', async () => {
    const res = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(res.kind, 'payment_required');
    if (res.kind !== 'payment_required') throw new Error('unreachable');
    assert.equal(res.skuId, 'SINGLE_290');
    assert.equal(res.amountFen, 290);
    assert.equal(res.amtPrePayId, 'amt_pre_pay_1');
    assert.ok(res.expireAt > Date.now());
    assert.equal(precreateCalls, 1);
    const row = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(res.orderNo);
    assert.equal(row.status, 'PENDING');
    assert.equal(row.amt_pre_pay_id, 'amt_pre_pay_1');
    assert.equal(row.device_id, DEVICE_ID);
  });

  it('首调重复调用复用同一订单，不重复 precreate', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    const second = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    assert.equal(second.kind, 'payment_required');
    if (first.kind !== 'payment_required' || second.kind !== 'payment_required') throw new Error('unreachable');
    assert.equal(second.orderNo, first.orderNo);
    assert.equal(second.amtPrePayId, first.amtPrePayId);
    assert.equal(precreateCalls, 1);
  });

  it('首调有解锁 → 直接改写，不建单', async () => {
    seedUnlock(db, DEVICE_ID, HASH);
    const res = await handleAgentRewrite(
      db, gateway, { deviceId: DEVICE_ID, ...makePayload() },
      { lockSet, proxyFn: async () => makeMockRewrite() },
    );
    assert.equal(res.kind, 'rewrite');
    if (res.kind !== 'rewrite') throw new Error('unreachable');
    assert.equal(res.rewrite.verified, true);
    assert.equal(res.rewrite.titleMatrix.length, 3);
    assert.equal(precreateCalls, 0);
  });

  it('首调有余量（体验码兑换）→ 直接改写扣 1 次，不建单', async () => {
    const code = createTrialCode(db);
    redeemCode(db, { deviceId: DEVICE_ID, code });
    const res = await handleAgentRewrite(
      db, gateway, { deviceId: DEVICE_ID, ...makePayload() },
      { lockSet, proxyFn: async () => makeMockRewrite() },
    );
    assert.equal(res.kind, 'rewrite');
    assert.equal(precreateCalls, 0);
    const credits = db.prepare('SELECT credits FROM entitlements WHERE device_id = ?').get(DEVICE_ID);
    assert.equal(credits.credits, 0); // trial_v1 给 1 次，改写扣 1 次
  });

  it('首调入参非法 → 400，且不建单', async () => {
    await assert.rejects(
      handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, platform: 'weibo', contentHash: HASH, sanitizedPayload: {} }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'INVALID_PLATFORM',
    );
    await assert.rejects(
      handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: '', sanitizedPayload: {} }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'MISSING_HASH',
    );
    await assert.rejects(
      handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: 'nope' }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'INVALID_PAYLOAD',
    );
    assert.equal(precreateCalls, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0);
  });

  it('重试带假 Payment-Proof → 402 PAYMENT_NOT_CONFIRMED，不履约（TC-SEC-01）', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    // mock 网关 verify 抛业务错（凭证无效）
    gateway.call = async (method) => {
      if (method === 'alipay.aipay.agent.payment.precreate') {
        return { node: { code: '10000', amt_pre_pay_id: 'amt_pre_pay_x' }, signatureVerified: false };
      }
      throw new AlipayError('ALIPAY_BIZ_ERROR', 'verify failed', { subCode: 'INVALID_PROOF' });
    };
    await assert.rejects(
      handleAgentRewrite(db, gateway, {
        deviceId: DEVICE_ID, ...makePayload(),
        paymentProof: makeProof('2026120600000000000000000001'),
      }, { lockSet, proxyFn: async () => makeMockRewrite() }),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'PAYMENT_NOT_CONFIRMED',
    );
    const row = db.prepare('SELECT status FROM orders WHERE order_no = ?').get(first.orderNo);
    assert.equal(row.status, 'PENDING');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 0);
  });

  it('重试带真 Proof（mock verify 成功）→ 核销 + 履约 + 异步改写（202 → 后台 done → 重试 200）', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    // verify 需要 out_trade_no：mock 按订单行返回（gateway.call 里没有订单上下文，
    // 这里用一个闭包网关重写 verify 行为）
    const orderRow = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(first.orderNo);
    gateway.call = async (method) => {
      if (method === 'alipay.aipay.agent.payment.verify') {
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
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
      orderNo: first.orderNo,
    };
    const opts = { lockSet, proxyFn: async () => makeMockRewrite() };
    // 首个重试：核销成功，后台启动，立即返回 processing（202 信号）
    const processing = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(processing.kind, 'processing');
    if (processing.kind !== 'processing') throw new Error('unreachable');
    assert.equal(processing.orderNo, first.orderNo);
    assert.equal(processing.retryAfterSeconds, 20);
    const row = db.prepare('SELECT status FROM orders WHERE order_no = ?').get(first.orderNo);
    assert.equal(row.status, 'FULFILLED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 1);
    // 等后台落库 done，再重试一次拿存好的改写
    await waitForAsyncStatus(db, first.orderNo, 'done');
    const res = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(res.kind, 'rewrite');
    if (res.kind !== 'rewrite') throw new Error('unreachable');
    assert.equal(res.rewrite.verified, true);
    assert.equal(res.rewrite.orderNo, first.orderNo);
  });

  it('重试已 FULFILLED 订单 → 幂等，不重复履约，异步改写照常（202 → done → 重试 200）', async () => {
    seedUnlock(db, DEVICE_ID, HASH);
    // seedUnlock 写了一笔 FULFILLED 单次单 + unlocks；重试带 Proof 应先返回 processing
    const retryInput = {
      deviceId: DEVICE_ID, ...makePayload(),
      paymentProof: makeProof('2026120600000000000000000001'),
    };
    const opts = { lockSet, proxyFn: async () => makeMockRewrite() };
    const processing = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(processing.kind, 'processing');
    if (processing.kind !== 'processing') throw new Error('unreachable');
    await waitForAsyncStatus(db, processing.orderNo, 'done');
    const res = await handleAgentRewrite(db, gateway, retryInput, opts);
    assert.equal(res.kind, 'rewrite');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 1);
  });

  it('重试 orderNo 不属于当前设备 → 403；无待核销订单 → 404', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    await assert.rejects(
      handleAgentRewrite(db, gateway, {
        deviceId: OTHER_DEVICE, ...makePayload(),
        paymentProof: makeProof('2026120600000000000000000001'),
        orderNo: first.orderNo,
      }),
      (e) => e instanceof HttpError && e.status === 403 && e.code === 'DEVICE_MISMATCH',
    );
    await assert.rejects(
      handleAgentRewrite(db, gateway, {
        deviceId: OTHER_DEVICE, ...makePayload(),
        paymentProof: makeProof('2026120600000000000000000001'),
      }),
      (e) => e instanceof HttpError && e.status === 404 && e.code === 'ORDER_NOT_FOUND',
    );
  });

  it('findPendingAgentOrder：只返回未过期 PENDING 单次单', async () => {
    const first = await handleAgentRewrite(db, gateway, { deviceId: DEVICE_ID, ...makePayload() });
    assert.equal(first.kind, 'payment_required');
    if (first.kind !== 'payment_required') throw new Error('unreachable');
    const found = findPendingAgentOrder(db, DEVICE_ID, HASH);
    assert.equal(found.order_no, first.orderNo);
    // 过期后查不到
    db.prepare('UPDATE orders SET expire_at = ? WHERE order_no = ?').run(Date.now() - 1000, first.orderNo);
    assert.equal(findPendingAgentOrder(db, DEVICE_ID, HASH), undefined);
  });
});
