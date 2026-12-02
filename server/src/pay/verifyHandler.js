// @ts-check
/**
 * Payment-Proof 核销（T8；设计 04 §2.2、05 §4.3）。
 * Payment-Proof 是 Base64 编码的 JSON（官方接入指南）：
 *   { "protocol": { "payment_proof": "<64 位凭证>", "trade_no": "<支付宝交易号>" },
 *     "method": { "client_session": "<买家客户端会话标识>" } }
 * 核销步骤：解码 → 调 alipay.aipay.agent.payment.verify → 校验 active=true、
 * out_trade_no 与本地订单一致、金额与订单一致 → 同一事务内履约（见 orderService.fulfillOrder）。
 * 本流程无支付宝异步回调。
 */
import { HttpError, AlipayError } from './errors.js';
import { loadOrder, fulfillOrder, yuanToFen, serializeOrder } from './orderService.js';
import { audit } from '../db.js';

/**
 * 解码 Payment-Proof。
 * 接受两种输入：① 官方 Base64 JSON（protocol.payment_proof / trade_no，method.client_session）；
 * ② 前端透传的已拆字段（body.tradeNo / body.clientSession）与裸 64 位凭证组合。
 * @param {string} paymentProof
 * @param {{ tradeNo?: string|null, clientSession?: string|null }} [extra]
 * @returns {{ paymentProof: string, tradeNo: string, clientSession: string|null }}
 * @throws {HttpError} 400 INVALID_PROOF
 */
export function decodePaymentProof(paymentProof, extra = {}) {
  const bad = () => new HttpError(400, 'INVALID_PROOF', '支付凭证格式无效', false);
  if (typeof paymentProof !== 'string' || !paymentProof.trim()) throw bad();
  const raw = paymentProof.trim();
  // ① Base64 JSON
  try {
    const text = Buffer.from(raw, 'base64').toString('utf8');
    const obj = JSON.parse(text);
    const protocol = obj?.protocol;
    if (protocol && typeof protocol.payment_proof === 'string' && typeof protocol.trade_no === 'string') {
      return {
        paymentProof: protocol.payment_proof,
        tradeNo: protocol.trade_no,
        clientSession:
          typeof obj?.method?.client_session === 'string'
            ? obj.method.client_session
            : (extra.clientSession ?? null),
      };
    }
  } catch {
    /* 不是 Base64 JSON，继续按裸凭证处理 */
  }
  // ② 裸 64 位凭证 + 另传 trade_no
  if (/^[0-9a-f]{64}$/i.test(raw) && typeof extra.tradeNo === 'string' && extra.tradeNo) {
    return { paymentProof: raw, tradeNo: extra.tradeNo, clientSession: extra.clientSession ?? null };
  }
  throw bad();
}

/**
 * POST /api/orders/:orderNo/verify。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('./orderService.js').Gateway} gateway
 * @param {{ orderNo: string, deviceId: string, paymentProof: string, tradeNo?: string|null, clientSession?: string|null }} input
 * @returns {Promise<{ orderNo: string, status: 'FULFILLED', issuedCode?: string, paidAt: string }>}
 * @throws {HttpError}
 */
export async function verifyOrder(db, gateway, input) {
  const { orderNo, deviceId, paymentProof, tradeNo = null, clientSession = null } = input;
  const order = loadOrder(db, orderNo);
  if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在', false);
  if (order.device_id !== deviceId) {
    throw new HttpError(403, 'DEVICE_MISMATCH', '订单不属于当前设备', false);
  }
  // 幂等：已履约直接返回同一结果（同一兑换码 / 同一 unlocks 记录）
  if (order.status === 'FULFILLED') {
    return {
      orderNo: order.order_no,
      status: 'FULFILLED',
      issuedCode: order.issued_code ?? undefined,
      paidAt: new Date(order.paid_at).toISOString(),
    };
  }
  if (order.status !== 'PENDING' && order.status !== 'PAID') {
    throw new HttpError(409, 'ORDER_NOT_FULFILLABLE', '订单当前状态不可核销', false);
  }
  if (!gateway.configured) {
    throw new HttpError(503, 'NOT_CONFIGURED', '支付服务尚未配置', false);
  }
  const decoded = decodePaymentProof(paymentProof, { tradeNo, clientSession });
  if (decoded.paymentProof.length !== 64 || !/^[0-9a-f]{64}$/i.test(decoded.paymentProof)) {
    throw new HttpError(400, 'INVALID_PROOF', '支付凭证格式无效', false);
  }

  // 调支付宝 verify（Payment-Proof 凭证 + trade_no + client_session）
  let node;
  let signatureVerified = false;
  try {
    const biz = {
      trade_no: decoded.tradeNo,
      payment_proof: decoded.paymentProof,
      ...(decoded.clientSession ? { client_session: decoded.clientSession } : {}),
    };
    ({ node, signatureVerified } = await gateway.call('alipay.aipay.agent.payment.verify', biz));
  } catch (/** @type {any} */ err) {
    audit(db, 'order_verify_failed', deviceId, orderNo, JSON.stringify({ gatewayCode: err?.code ?? null, subCode: err?.subCode ?? null }));
    if (err instanceof AlipayError) {
      // 核销失败不履约、不关单：订单保持 PENDING，前端可重试（04 §6）。
      throw new HttpError(402, 'PAYMENT_NOT_CONFIRMED', '支付核销未成功，本次未产生权益。请确认已完成支付后重试，无需重复付款。', true);
    }
    throw err;
  }
  // 响应验签未覆盖时（沙箱且未配支付宝公钥）：记审计，不阻塞；生产网关下无公钥一律拒绝。
  if (!signatureVerified) {
    audit(db, 'verify_response_signature_unverified', deviceId, orderNo, JSON.stringify({ gateway: gateway.isProduction ? 'production' : 'sandbox' }));
    if (gateway.isProduction) {
      throw new HttpError(502, 'ALIPAY_UNAVAILABLE', '支付核销暂不可用：缺少支付宝公钥配置', true);
    }
  }
  if (node.active !== true) {
    audit(db, 'order_verify_inactive', deviceId, orderNo, null);
    throw new HttpError(402, 'PAYMENT_NOT_CONFIRMED', '支付凭证无效或已过期', true);
  }
  if (String(node.out_trade_no) !== String(order.out_trade_no)) {
    audit(db, 'order_verify_out_trade_no_mismatch', deviceId, orderNo, null);
    throw new HttpError(402, 'PAYMENT_NOT_CONFIRMED', '支付凭证与本订单不符', false);
  }
  if (String(node.trade_no) !== String(decoded.tradeNo)) {
    audit(db, 'order_verify_trade_no_mismatch', deviceId, orderNo, null);
    throw new HttpError(402, 'PAYMENT_NOT_CONFIRMED', '支付凭证与交易号不符', false);
  }
  const paidFen = yuanToFen(node.amount);
  if (paidFen === null || paidFen !== order.amount_fen) {
    // 金额不一致：拒绝履约，订单置 CLOSED（04 §6），记审计
    db.prepare(`UPDATE orders SET status = 'CLOSED' WHERE order_no = ?`).run(orderNo);
    audit(db, 'order_verify_amount_mismatch', deviceId, orderNo, JSON.stringify({ amount: node.amount ?? null, expectedFen: order.amount_fen }));
    throw new HttpError(409, 'AMOUNT_MISMATCH', '订单金额校验未通过，本次支付未产生权益。如已扣款请联系客服处理。', false);
  }
  // 同一事务内履约：PAID → 写 unlocks / 发码 → FULFILLED
  return fulfillOrder(db, order, { tradeNo: String(node.trade_no), paidAtMs: Date.now() });
}

/** 供入口序列化订单用（与 orderService 保持一致）。 */
export { serializeOrder };
