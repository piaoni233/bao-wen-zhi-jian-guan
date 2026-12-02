// @ts-check
/**
 * orderService + verifyHandler 单元测试（node:test；mock 支付宝网关，不联网）。
 * 运行：node --experimental-sqlite --test server/tests/
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { createOrder, getOrder, SKUS } from '../src/pay/orderService.js';
import { verifyOrder, decodePaymentProof } from '../src/pay/verifyHandler.js';
import { HttpError } from '../src/pay/errors.js';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const HASH = 'a'.repeat(64);

/** 构造一个 Base64 Payment-Proof（官方结构）。 */
function makeProof(tradeNo, paymentProof = 'b'.repeat(64), clientSession = 'sess-1') {
  const obj = { protocol: { payment_proof: paymentProof, trade_no: tradeNo }, method: { client_session: clientSession } };
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

/**
 * mock 网关：按 method 返回预设节点。
 * @param {Record<string, (biz: Record<string, any>) => Record<string, any>>} handlers
 */
function mockGateway(handlers) {
  return {
    configured: true,
    publicKeyConfigured: false, // 沙箱未配支付宝公钥态：verify 降级放行（记审计），sync 拒绝
    isProduction: false,
    async call(method, biz) {
      const fn = handlers[method];
      if (!fn) throw new Error(`no mock handler for ${method}`);
      return { node: fn(biz), signatureVerified: false };
    },
  };
}

describe('createOrder', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  let precreateCalls = 0;
  /** @type {any} */ let gateway;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t8-'));
    db = openDatabase(dir);
    precreateCalls = 0;
    gateway = mockGateway({
      'alipay.aipay.agent.payment.precreate': () => {
        precreateCalls += 1;
        return { code: '10000', msg: 'Success', amt_pre_pay_id: `amt_pre_pay_${precreateCalls}` };
      },
    });
  });
  afterEach(() => {
    try {
      db.close();
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it('建单成功：返回 amtPrePayId，库里 PENDING 且含 amt_pre_pay_id', async () => {
    const order = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-1' });
    assert.equal(order.status, 'PENDING');
    assert.equal(order.amountFen, 290);
    assert.equal(order.amtPrePayId, 'amt_pre_pay_1');
    assert.equal(order.payUrl, null);
    assert.ok(order.expireAt > Date.now());
    const row = db.prepare('SELECT * FROM orders WHERE order_no = ?').get(order.orderNo);
    assert.equal(row.amt_pre_pay_id, 'amt_pre_pay_1');
    assert.equal(row.out_trade_no.startsWith('BW'), true);
    assert.equal(precreateCalls, 1);
  });

  it('重复下单复用同一订单，不重复调 precreate', async () => {
    const first = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-1' });
    const second = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-1' });
    assert.equal(second.orderNo, first.orderNo);
    assert.equal(precreateCalls, 1);
    // 换 clientRequestId 但同一 (device, sku, hash) 也复用
    const third = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-2' });
    assert.equal(third.orderNo, first.orderNo);
    assert.equal(precreateCalls, 1);
  });

  it('非法 SKU / 单次缺 contentHash → 400', async () => {
    await assert.rejects(
      createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'NOPE' }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'INVALID_SKU',
    );
    await assert.rejects(
      createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290' }),
      (e) => e instanceof HttpError && e.code === 'MISSING_HASH',
    );
  });

  it('precreate 失败：订单置 CLOSED，抛 502', async () => {
    const { AlipayError } = await import('../src/pay/errors.js');
    const bad2 = {
      configured: true, publicKeyConfigured: false, isProduction: false,
      async call() {
        throw new AlipayError('ALIPAY_BIZ_ERROR', 'fail', { subCode: 'SYSTEM_ERROR' });
      },
    };
    await assert.rejects(
      createOrder(db, bad2, { deviceId: DEVICE_ID, skuId: 'PACK_5_990', clientRequestId: 'req-x' }),
      (e) => e instanceof HttpError && e.status === 502 && e.code === 'ALIPAY_UNAVAILABLE',
    );
    const row = db.prepare('SELECT status FROM orders WHERE sku_id = ?').get('PACK_5_990');
    assert.equal(row.status, 'CLOSED');
  });

  it('precreate 失败关单后，同一 clientRequestId 重下应建新单（不撞 UNIQUE）', async () => {
    const { AlipayError } = await import('../src/pay/errors.js');
    const bad2 = {
      configured: true, publicKeyConfigured: false, isProduction: false,
      async call() {
        throw new AlipayError('ALIPAY_BIZ_ERROR', 'fail', { subCode: 'SYSTEM_ERROR' });
      },
    };
    await assert.rejects(
      createOrder(db, bad2, { deviceId: DEVICE_ID, skuId: 'PACK_5_990', clientRequestId: 'req-retry' }),
      (e) => e instanceof HttpError && e.status === 502,
    );
    // 同一 clientRequestId 重下：旧单已 CLOSED，不应撞 client_request_id 唯一约束
    const retry = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'PACK_5_990', clientRequestId: 'req-retry' });
    assert.equal(retry.status, 'PENDING');
    assert.equal(retry.amtPrePayId, 'amt_pre_pay_1');
    const rows = db.prepare('SELECT order_no, status FROM orders WHERE sku_id = ?').all('PACK_5_990');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.status).sort(), ['CLOSED', 'PENDING']);
  });
});

describe('verifyOrder（mock 网关）', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  /** @type {any} */ let gateway;
  /** @type {string} */ let orderNo;
  /** @type {string|null} */ let verifyOutTradeNo = null;
  const TRADE_NO = '20261202000000000000000000000001';

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t8-'));
    db = openDatabase(dir);
    verifyOutTradeNo = null;
    gateway = mockGateway({
      'alipay.aipay.agent.payment.precreate': () => ({ code: '10000', amt_pre_pay_id: 'amt_pre_pay_1' }),
      'alipay.aipay.agent.payment.verify': (biz) => ({
        code: '10000',
        msg: 'Success',
        trade_no: TRADE_NO,
        amount: '2.90',
        active: true,
        out_trade_no: biz.out_trade_no ?? undefined,
      }),
    });
    // 注意：mock verify 需要返回订单的 out_trade_no；用闭包在调用时查库
    const realCall = gateway.call.bind(gateway);
    gateway.call = async (method, biz) => {
      if (method === 'alipay.aipay.agent.payment.verify') {
        const outTradeNo = verifyOutTradeNo ?? db.prepare('SELECT out_trade_no FROM orders WHERE order_no = ?').get(orderNo).out_trade_no;
        const row = db.prepare('SELECT amount_fen FROM orders WHERE out_trade_no = ?').get(outTradeNo);
        return { node: { code: '10000', msg: 'Success', trade_no: TRADE_NO, amount: (row.amount_fen / 100).toFixed(2), active: true, out_trade_no: outTradeNo }, signatureVerified: false };
      }
      return realCall(method, biz);
    };
    const order = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-v' });
    orderNo = order.orderNo;
  });
  afterEach(() => {
    try {
      db.close();
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it('核销成功：FULFILLED，unlocks 写入；重复核销幂等（同一结果，不重复写）', async () => {
    const proof = makeProof(TRADE_NO);
    const first = await verifyOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, paymentProof: proof });
    assert.equal(first.status, 'FULFILLED');
    assert.equal(first.issuedCode, undefined);
    const unlocks = db.prepare('SELECT * FROM unlocks WHERE device_id = ? AND content_hash = ?').all(DEVICE_ID, HASH);
    assert.equal(unlocks.length, 1);
    const second = await verifyOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, paymentProof: proof });
    assert.equal(second.status, 'FULFILLED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 1);
    assert.equal(db.prepare("SELECT status FROM orders WHERE order_no = ?").get(orderNo).status, 'FULFILLED');
  });

  it('次卡核销：发码，issuedCode 格式正确且只发一次', async () => {
    const pack = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'PACK_5_990', clientRequestId: 'req-pack' });
    verifyOutTradeNo = db.prepare('SELECT out_trade_no FROM orders WHERE order_no = ?').get(pack.orderNo).out_trade_no;
    const proof = makeProof(TRADE_NO);
    const res = await verifyOrder(db, gateway, { orderNo: pack.orderNo, deviceId: DEVICE_ID, paymentProof: proof });
    assert.equal(res.status, 'FULFILLED');
    assert.match(res.issuedCode, /^BW-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const codes = db.prepare('SELECT * FROM codes WHERE order_no = ?').all(pack.orderNo);
    assert.equal(codes.length, 1);
    assert.equal(codes[0].type, 'pack_5');
    assert.equal(codes[0].credits, 5);
    assert.equal(codes[0].status, 'UNUSED');
    const again = await verifyOrder(db, gateway, { orderNo: pack.orderNo, deviceId: DEVICE_ID, paymentProof: proof });
    assert.equal(again.issuedCode, res.issuedCode);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM codes').get().n, 1);
  });

  it('金额不一致：409 AMOUNT_MISMATCH，订单置 CLOSED，不履约', async () => {
    gateway.call = async (method, biz) => {
      if (method === 'alipay.aipay.agent.payment.verify') {
        const row = db.prepare('SELECT out_trade_no FROM orders WHERE order_no = ?').get(orderNo);
        return { node: { code: '10000', trade_no: TRADE_NO, amount: '9.90', active: true, out_trade_no: row.out_trade_no }, signatureVerified: false };
      }
      return { node: { code: '10000', amt_pre_pay_id: 'amt_1' }, signatureVerified: false };
    };
    await assert.rejects(
      verifyOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, paymentProof: makeProof(TRADE_NO) }),
      (e) => e instanceof HttpError && e.status === 409 && e.code === 'AMOUNT_MISMATCH',
    );
    assert.equal(db.prepare("SELECT status FROM orders WHERE order_no = ?").get(orderNo).status, 'CLOSED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 0);
  });

  it('active=false：402 PAYMENT_NOT_CONFIRMED，订单保持 PENDING', async () => {
    gateway.call = async (method) => {
      if (method === 'alipay.aipay.agent.payment.verify') {
        const row = db.prepare('SELECT out_trade_no FROM orders WHERE order_no = ?').get(orderNo);
        return { node: { code: '10000', trade_no: TRADE_NO, amount: '2.90', active: false, out_trade_no: row.out_trade_no }, signatureVerified: false };
      }
      return { node: { code: '10000', amt_pre_pay_id: 'amt_1' }, signatureVerified: false };
    };
    await assert.rejects(
      verifyOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, paymentProof: makeProof(TRADE_NO) }),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'PAYMENT_NOT_CONFIRMED',
    );
    assert.equal(db.prepare("SELECT status FROM orders WHERE order_no = ?").get(orderNo).status, 'PENDING');
  });

  it('无效凭证：400 INVALID_PROOF；他人设备：403 DEVICE_MISMATCH；不存在的订单：404', async () => {
    await assert.rejects(
      verifyOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, paymentProof: 'not-a-proof' }),
      (e) => e instanceof HttpError && e.code === 'INVALID_PROOF',
    );
    await assert.rejects(
      verifyOrder(db, gateway, { orderNo, deviceId: '22222222-3333-4444-8555-666666666666', paymentProof: makeProof(TRADE_NO) }),
      (e) => e instanceof HttpError && e.code === 'DEVICE_MISMATCH',
    );
    await assert.rejects(
      verifyOrder(db, gateway, { orderNo: 'BWNOPE', deviceId: DEVICE_ID, paymentProof: makeProof(TRADE_NO) }),
      (e) => e instanceof HttpError && e.code === 'ORDER_NOT_FOUND',
    );
  });
});

describe('decodePaymentProof', () => {
  it('解码官方 Base64 结构', () => {
    const proof = makeProof('20260000000000000000000000000001', 'c'.repeat(64), 'sess-9');
    const d = decodePaymentProof(proof);
    assert.equal(d.tradeNo, '20260000000000000000000000000001');
    assert.equal(d.paymentProof, 'c'.repeat(64));
    assert.equal(d.clientSession, 'sess-9');
  });
  it('裸 64 位凭证 + 另传 tradeNo', () => {
    const d = decodePaymentProof('d'.repeat(64), { tradeNo: '20260000000000000000000000000002' });
    assert.equal(d.paymentProof, 'd'.repeat(64));
  });
  it('垃圾输入抛 400', () => {
    assert.throws(() => decodePaymentProof('garbage'), (e) => e instanceof HttpError && e.code === 'INVALID_PROOF');
    assert.throws(() => decodePaymentProof(''), (e) => e instanceof HttpError && e.code === 'INVALID_PROOF');
  });
});

describe('getOrder / sync（mock trade.query）', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  /** @type {any} */ let gateway;
  /** @type {string} */ let orderNo;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t8-'));
    db = openDatabase(dir);
    gateway = mockGateway({
      'alipay.aipay.agent.payment.precreate': () => ({ code: '10000', amt_pre_pay_id: 'amt_1' }),
      'alipay.trade.query': () => ({ code: '10000', trade_status: 'WAIT_BUYER_PAY', total_amount: '2.90' }),
    });
    gateway.publicKeyConfigured = true; // sync 要求已配公钥
    const order = await createOrder(db, gateway, { deviceId: DEVICE_ID, skuId: 'SINGLE_290', contentHash: HASH, clientRequestId: 'req-s' });
    orderNo = order.orderNo;
  });
  afterEach(() => {
    try {
      db.close();
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it('不带 sync：只读，不调网关', async () => {
    const row = await getOrder(db, gateway, { orderNo, deviceId: DEVICE_ID });
    assert.equal(row.status, 'PENDING');
  });

  it('sync 且 WAIT_BUYER_PAY：保持 PENDING', async () => {
    const row = await getOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, sync: true });
    assert.equal(row.status, 'PENDING');
  });

  it('sync 且 TRADE_SUCCESS：履约到 FULFILLED', async () => {
    gateway.call = async (method) => {
      if (method === 'alipay.trade.query') {
        const row = db.prepare('SELECT out_trade_no FROM orders WHERE order_no = ?').get(orderNo);
        return { node: { code: '10000', trade_status: 'TRADE_SUCCESS', total_amount: '2.90', trade_no: '20261202000000000000000000000002', out_trade_no: row.out_trade_no }, signatureVerified: true };
      }
      return { node: { code: '10000', amt_pre_pay_id: 'amt_1' }, signatureVerified: true };
    };
    const row = await getOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, sync: true });
    assert.equal(row.status, 'FULFILLED');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM unlocks').get().n, 1);
  });

  it('sync 但未配公钥：502 SYNC_UNAVAILABLE，不履约', async () => {
    gateway.publicKeyConfigured = false;
    await assert.rejects(
      getOrder(db, gateway, { orderNo, deviceId: DEVICE_ID, sync: true }),
      (e) => e instanceof HttpError && e.code === 'SYNC_UNAVAILABLE',
    );
    assert.equal(db.prepare("SELECT status FROM orders WHERE order_no = ?").get(orderNo).status, 'PENDING');
  });

  it('查单设备不符：403；订单不存在：404', async () => {
    await assert.rejects(
      getOrder(db, gateway, { orderNo, deviceId: '22222222-3333-4444-8555-666666666666' }),
      (e) => e instanceof HttpError && e.code === 'DEVICE_MISMATCH',
    );
    await assert.rejects(
      getOrder(db, gateway, { orderNo: 'BWNOPE', deviceId: DEVICE_ID }),
      (e) => e instanceof HttpError && e.code === 'ORDER_NOT_FOUND',
    );
  });
});

describe('SKU 表', () => {
  it('三个 SKU 金额与 service_id 与 04 §4.3 一致', () => {
    assert.equal(SKUS.SINGLE_290.amountFen, 290);
    assert.equal(SKUS.SINGLE_290.serviceId, 'API_67686F8EAD9940C6');
    assert.equal(SKUS.PACK_5_990.amountFen, 990);
    assert.equal(SKUS.PACK_5_990.serviceId, 'API_463968E46C884FCD');
    assert.equal(SKUS.PACK_20_2990.amountFen, 2990);
    assert.equal(SKUS.PACK_20_2990.serviceId, 'API_0F5002F416A343D9');
  });
});
