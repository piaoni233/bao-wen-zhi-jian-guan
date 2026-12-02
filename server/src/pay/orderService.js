// @ts-check
/**
 * 支付订单服务（T8；设计 04 §2.2/§4.1/§4.3、05 §4）。
 * AI按量付费 402 流程：precreate → 402 + AmtPrePayId → 用户在支付宝支付 →
 * verify + Payment-Proof 核销 → 同一事务内履约（写 unlocks / 发码）→ FULFILLED。
 * 本流程无 notify 异步回调；支付确认只走 verify 与主动查单（trade.query 兜底）两条路。
 *
 * 注意：04 §2.2 把 expireAt 写作 string，但前端（paywall.js 与 Mock 后端）实际按
 * 毫秒时间戳使用（expireAt - Date.now()），故本服务返回数字毫秒时间戳。
 */
import { randomInt } from 'node:crypto';
import { callAlipayApi, payBeforeIso } from './alipayClient.js';
import { HttpError, AlipayError } from './errors.js';
import { generateCode } from './codeIssuer.js';
import { audit } from '../db.js';

/** 预创建凭证有效期：15 分钟（04 §5 暂定值；AmtPrePayId 实际有效期待沙箱实测后修正）。 */
export const PRECREATE_TTL_MS = 15 * 60 * 1000;

/** SKU 表（服务端定价；金额必须等于 AI按量付费注册单价，精确到分）。 */
export const SKUS = Object.freeze({
  SINGLE_290: Object.freeze({
    skuId: 'SINGLE_290',
    amountFen: 290,
    serviceId: 'API_67686F8EAD9940C6',
    goodsName: '爆文质检官·单次改写解锁',
    credits: 0,
    codeType: null,
  }),
  PACK_5_990: Object.freeze({
    skuId: 'PACK_5_990',
    amountFen: 990,
    serviceId: 'API_463968E46C884FCD',
    goodsName: '爆文质检官·次卡5次',
    credits: 5,
    codeType: 'pack_5',
  }),
  PACK_20_2990: Object.freeze({
    skuId: 'PACK_20_2990',
    amountFen: 2990,
    serviceId: 'API_0F5002F416A343D9',
    goodsName: '爆文质检官·次卡20次',
    credits: 20,
    codeType: 'pack_20',
  }),
});

/** 分转元字符串（支付宝金额字段，单位元）。 */
export function fenToYuan(amountFen) {
  return (amountFen / 100).toFixed(2);
}

/** 元字符串转分（严格校验，避免浮点误差）。 */
export function yuanToFen(amount) {
  const s = String(amount ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [int, frac = ''] = s.split('.');
  return Number(int) * 100 + Number((frac + '00').slice(0, 2));
}

/** 内部订单号：BW + 36 进制毫秒时间戳 + 6 位随机。 */
export function newOrderNo() {
  const rand = Array.from({ length: 6 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'[randomInt(31)]).join('');
  return `BW${Date.now().toString(36).toUpperCase()}${rand}`;
}

/** 商户订单号：BW + 日期 + 12 位随机（≤32 字符，唯一约束）。 */
export function newOutTradeNo() {
  const d = new Date();
  const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  let rand = '';
  for (let i = 0; i < 12; i += 1) rand += String(randomInt(10));
  return `BW${ymd}${rand}`;
}

/**
 * 支付宝网关适配器（由入口按 config 构造；测试可注入 mock）。
 * @param {{ gateway: string, appId: string, privateKeyPem: string, alipayPublicKeyPem: string, isProduction: boolean, fetchImpl?: typeof fetch }} cfg
 */
export function createGateway(cfg) {
  return {
    configured: Boolean(cfg.appId) && Boolean(cfg.privateKeyPem),
    publicKeyConfigured: Boolean(cfg.alipayPublicKeyPem),
    isProduction: cfg.isProduction,
    /**
     * @param {string} method
     * @param {Record<string, unknown>} bizContent
     * @returns {Promise<{ node: Record<string, any>, signatureVerified: boolean }>}
     */
    call(method, bizContent) {
      return callAlipayApi({
        gateway: cfg.gateway,
        appId: cfg.appId,
        privateKeyPem: cfg.privateKeyPem,
        alipayPublicKeyPem: cfg.alipayPublicKeyPem,
        method,
        bizContent,
        fetchImpl: cfg.fetchImpl,
      });
    },
  };
}

/** @typedef {ReturnType<typeof createGateway>} Gateway */

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} orderNo
 * @returns {Record<string, any>|undefined}
 */
export function loadOrder(db, orderNo) {
  return db.prepare('SELECT * FROM orders WHERE order_no = ?').get(orderNo);
}

/** 订单行 → 对外响应（不含 out_trade_no、amt_pre_pay_id 以外的内部字段）。 */
export function serializeOrder(row) {
  return {
    orderNo: row.order_no,
    skuId: row.sku_id,
    status: row.status,
    amountFen: row.amount_fen,
    amtPrePayId: row.amt_pre_pay_id ?? null,
    payUrl: row.pay_url ?? null,
    expireAt: row.expire_at,
    issuedCode: row.issued_code ?? undefined,
    paidAt: row.paid_at ? new Date(row.paid_at).toISOString() : undefined,
  };
}

/**
 * 创建订单并调 precreate。
 * 幂等：同一 clientRequestId（未关闭订单）或同一 (deviceId, skuId, contentHash) 未过期
 * PENDING 订单直接复用，不重复调 precreate。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Gateway} gateway
 * @param {{ deviceId: string, skuId: string, contentHash?: string|null, clientRequestId?: string|null }} input
 * @returns {Promise<ReturnType<typeof serializeOrder> & { payHint: string }>}
 * @throws {HttpError}
 */
export async function createOrder(db, gateway, input) {
  const { deviceId, skuId, contentHash = null, clientRequestId = null } = input;
  const sku = SKUS[/** @type {keyof typeof SKUS} */ (skuId)];
  if (!sku) throw new HttpError(400, 'INVALID_SKU', '商品不存在', false);
  if (skuId === 'SINGLE_290' && !contentHash) {
    throw new HttpError(400, 'MISSING_HASH', '单次解锁需要指定改写篇目', false);
  }
  if (!gateway.configured) {
    throw new HttpError(503, 'NOT_CONFIGURED', '支付服务尚未配置', false);
  }
  const now = Date.now();
  const hash = contentHash || null;

  // 1) clientRequestId 幂等复用（仅未关闭订单；CLOSED 的不复用，允许重下）
  if (clientRequestId) {
    const prev = db
      .prepare('SELECT * FROM orders WHERE client_request_id = ? AND status != ?')
      .get(clientRequestId, 'CLOSED');
    if (prev) return { ...serializeOrder(prev), payHint: '请打开支付宝完成支付' };
  }
  // 2) (deviceId, skuId, contentHash) 未过期 PENDING 复用
  const dup = db
    .prepare(
      `SELECT * FROM orders WHERE device_id = ? AND sku_id = ? AND content_hash IS ? AND status = 'PENDING' AND expire_at > ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(deviceId, skuId, hash, now);
  if (dup) return { ...serializeOrder(dup), payHint: '请打开支付宝完成支付' };

  // 3) 建单（先落库再调网关；precreate 失败则置 CLOSED，前端可重下）
  const orderNo = newOrderNo();
  let outTradeNo = newOutTradeNo();
  const expireAt = now + PRECREATE_TTL_MS;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      db.prepare(
        `INSERT INTO orders (order_no, out_trade_no, trade_no, device_id, sku_id, content_hash, amount_fen, status, client_request_id, qr_code_url, issued_code, created_at, expire_at, paid_at, refunded_at, amt_pre_pay_id, pay_url)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 'PENDING', ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL)`,
      ).run(orderNo, outTradeNo, deviceId, skuId, hash, sku.amountFen, clientRequestId, now, expireAt);
      break;
    } catch (/** @type {any} */ err) {
      if (err?.code === 'ERR_SQLITE_ERROR' && String(err.message).includes('orders.out_trade_no')) {
        outTradeNo = newOutTradeNo();
        continue;
      }
      if (
        err?.code === 'ERR_SQLITE_ERROR' &&
        String(err.message).includes('orders.client_request_id')
      ) {
        // client_request_id 列有 UNIQUE 约束；已关闭订单仍占着该值时会撞库。
        // 并发下若已有未关闭订单则复用它，否则清掉已关闭订单的占用再重试。
        const existing = db
          .prepare('SELECT * FROM orders WHERE client_request_id = ? AND status != ?')
          .get(clientRequestId, 'CLOSED');
        if (existing) return { ...serializeOrder(existing), payHint: '请打开支付宝完成支付' };
        db.prepare(`UPDATE orders SET client_request_id = NULL WHERE client_request_id = ? AND status = 'CLOSED'`).run(
          clientRequestId,
        );
        continue;
      }
      throw err;
    }
  }

  // 4) 调 precreate（金额必须等于注册单价；pay_before 与订单过期时间一致）
  let amtPrePayId;
  try {
    const { node } = await gateway.call('alipay.aipay.agent.payment.precreate', {
      out_trade_no: outTradeNo,
      service_id: sku.serviceId,
      goods_name: sku.goodsName,
      amount: fenToYuan(sku.amountFen),
      pay_before: payBeforeIso(new Date(expireAt)),
      currency: 'CNY',
      memo: skuId,
    });
    amtPrePayId = node.amt_pre_pay_id;
    if (typeof amtPrePayId !== 'string' || !amtPrePayId) {
      throw new AlipayError('BAD_GATEWAY_RESPONSE', 'precreate 未返回 amt_pre_pay_id');
    }
  } catch (/** @type {any} */ err) {
    db.prepare(`UPDATE orders SET status = 'CLOSED' WHERE order_no = ?`).run(orderNo);
    audit(db, 'order_precreate_failed', deviceId, orderNo, JSON.stringify({ skuId, gatewayCode: err?.code ?? null, subCode: err?.subCode ?? null }));
    if (err instanceof AlipayError) {
      throw new HttpError(502, 'ALIPAY_UNAVAILABLE', '支付宝服务暂时不可用，请稍后重试', true);
    }
    throw err;
  }
  db.prepare(`UPDATE orders SET amt_pre_pay_id = ? WHERE order_no = ?`).run(amtPrePayId, orderNo);
  audit(db, 'order_created', deviceId, orderNo, JSON.stringify({ skuId, amountFen: sku.amountFen }));
  const row = loadOrder(db, orderNo);
  return { ...serializeOrder(row), payHint: '请打开支付宝完成支付' };
}

/**
 * 履约（同一 SQLite 事务内：PAID → 写 unlocks / 发码 → FULFILLED）。
 * 幂等：已 FULFILLED 直接返回已履约结果，不重复发码、不重复写解锁表。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Record<string, any>} order 订单行
 * @param {{ tradeNo: string, paidAtMs: number }} proof
 * @returns {{ orderNo: string, status: 'FULFILLED', issuedCode?: string, paidAt: string }}
 */
export function fulfillOrder(db, order, proof) {
  const sku = SKUS[/** @type {keyof typeof SKUS} */ (order.sku_id)];
  if (!sku) throw new HttpError(500, 'UNKNOWN_ERROR', '订单商品未知', false);
  db.exec('BEGIN IMMEDIATE');
  try {
    const fresh = loadOrder(db, order.order_no);
    if (!fresh) throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在', false);
    if (fresh.status === 'FULFILLED') {
      db.exec('COMMIT');
      return {
        orderNo: fresh.order_no,
        status: 'FULFILLED',
        issuedCode: fresh.issued_code ?? undefined,
        paidAt: new Date(fresh.paid_at).toISOString(),
      };
    }
    if (fresh.status !== 'PENDING' && fresh.status !== 'PAID') {
      throw new HttpError(409, 'ORDER_NOT_FULFILLABLE', '订单当前状态不可履约', false);
    }
    db.prepare(`UPDATE orders SET status = 'PAID', trade_no = ?, paid_at = ? WHERE order_no = ?`).run(
      proof.tradeNo,
      proof.paidAtMs,
      order.order_no,
    );
    /** @type {string|undefined} */
    let issuedCode;
    if (sku.codeType) {
      // 次卡：发码（码唯一约束冲突时重试，最多 5 次）
      let codeRow = null;
      for (let attempt = 0; attempt < 5 && !codeRow; attempt += 1) {
        const { code, displayCode } = generateCode();
        try {
          db.prepare(
            `INSERT INTO codes (code, display_code, type, credits, status, order_no, redeemed_by, redeemed_at, created_at)
             VALUES (?, ?, ?, ?, 'UNUSED', ?, NULL, NULL, ?)`,
          ).run(code, displayCode, sku.codeType, sku.credits, order.order_no, Date.now());
          codeRow = { code, displayCode };
        } catch (/** @type {any} */ err) {
          if (err?.code === 'ERR_SQLITE_ERROR' && String(err.message).includes('codes.code')) continue;
          throw err;
        }
      }
      if (!codeRow) throw new Error('CODE_ISSUE_FAILED');
      issuedCode = codeRow.displayCode;
      db.prepare(`UPDATE orders SET issued_code = ? WHERE order_no = ?`).run(issuedCode, order.order_no);
    } else {
      // 单次：写 unlocks（绑定 deviceId + contentHash；重复写用 IGNORE 兜底）
      db.prepare(
        `INSERT OR IGNORE INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, 0, ?)`,
      ).run(order.device_id, order.content_hash, order.order_no, Date.now());
    }
    db.prepare(`UPDATE orders SET status = 'FULFILLED' WHERE order_no = ?`).run(order.order_no);
    audit(db, 'order_fulfilled', order.device_id, order.order_no, JSON.stringify({ skuId: order.sku_id, tradeNo: proof.tradeNo }));
    db.exec('COMMIT');
    return {
      orderNo: order.order_no,
      status: 'FULFILLED',
      issuedCode,
      paidAt: new Date(proof.paidAtMs).toISOString(),
    };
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
 * 查单（GET /api/orders/:orderNo；sync=true 时调支付宝主动查单兜底）。
 * 注意：过期 PENDING 订单不在读路径自动置 CLOSED——支付可能在 pay_before 前已完成、
 * 核销在过期后才到；是否支付以支付宝网关为准，避免误关已付款订单。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Gateway} gateway
 * @param {{ orderNo: string, deviceId: string, sync?: boolean }} input
 * @returns {Promise<ReturnType<typeof serializeOrder>>}
 */
export async function getOrder(db, gateway, input) {
  const { orderNo, deviceId, sync = false } = input;
  const row = loadOrder(db, orderNo);
  if (!row) throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在', false);
  if (row.device_id !== deviceId) {
    throw new HttpError(403, 'DEVICE_MISMATCH', '订单不属于当前设备', false);
  }
  if (!sync || row.status !== 'PENDING') return serializeOrder(row);
  // sync：调 alipay.trade.query（兜底接口；AI按量付费无专用查询接口，04 §4.4 TBD）。
  // 无公钥时不做基于查询结果的履约（无法验签），只返回当前状态。
  if (!gateway.configured) {
    throw new HttpError(502, 'ALIPAY_UNAVAILABLE', '支付服务尚未配置', false);
  }
  if (!gateway.publicKeyConfigured) {
    audit(db, 'order_sync_skipped_no_pubkey', deviceId, orderNo, null);
    throw new HttpError(502, 'SYNC_UNAVAILABLE', '主动查单暂不可用：缺少支付宝公钥配置', true);
  }
  let node;
  try {
    const biz = row.trade_no
      ? { trade_no: row.trade_no }
      : { out_trade_no: row.out_trade_no };
    ({ node } = await gateway.call('alipay.trade.query', biz));
  } catch (/** @type {any} */ err) {
    audit(db, 'order_sync_failed', deviceId, orderNo, JSON.stringify({ gatewayCode: err?.code ?? null, subCode: err?.subCode ?? null }));
    throw new HttpError(502, 'ALIPAY_UNAVAILABLE', '支付宝查单暂时不可用，请稍后重试', true);
  }
  const tradeStatus = node.trade_status;
  if (tradeStatus === 'TRADE_SUCCESS' || tradeStatus === 'TRADE_FINISHED') {
    const paidFen = yuanToFen(node.total_amount);
    if (paidFen !== row.amount_fen) {
      db.prepare(`UPDATE orders SET status = 'CLOSED' WHERE order_no = ?`).run(orderNo);
      audit(db, 'order_sync_amount_mismatch', deviceId, orderNo, JSON.stringify({ totalAmount: node.total_amount ?? null }));
      throw new HttpError(409, 'AMOUNT_MISMATCH', '订单金额校验未通过，本次支付未产生权益', false);
    }
    const result = fulfillOrder(db, row, { tradeNo: String(node.trade_no), paidAtMs: Date.now() });
    const fresh = loadOrder(db, orderNo);
    return { ...serializeOrder(fresh), issuedCode: result.issuedCode };
  }
  if (tradeStatus === 'TRADE_CLOSED') {
    db.prepare(`UPDATE orders SET status = 'CLOSED' WHERE order_no = ?`).run(orderNo);
    return serializeOrder(loadOrder(db, orderNo));
  }
  // WAIT_BUYER_PAY / 其它：仍在等支付，原样返回
  return serializeOrder(row);
}
