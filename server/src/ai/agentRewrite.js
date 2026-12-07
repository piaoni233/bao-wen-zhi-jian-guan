// @ts-check
/**
 * Agent 侧 402 协议（Path A；T10 报告 §5 选项 A，官方 AI按量付费流程）。
 * 挂在 POST /api/ai/rewrite 上（即注册给支付宝的 3 个 service_id 的服务地址），
 * 与浏览器流程共用同一端点、按请求特征分流：
 * - 浏览器调用带 X-Device-Token → server.js 走原有流程（本模块不介入）。
 * - Agent 调用不带 X-Device-Token：
 *   ① 首调（无 Payment-Proof）：有权益（解锁/余量）直接改写；无权益则用
 *      precreate 建 SINGLE_290 单并返回 HTTP 402 + amtPaymentLink 响应头。
 *   ② 重试（带 Payment-Proof）：走现有 verifyOrder 核销（金额核对、幂等、
 *      履约），核销成功后走异步改写：查 async_rewrites 记录，done 直接返回
 *      存好的改写，processing 立即返回 202（不等待、不调 AI），无记录或
 *      failed 则新建 processing 记录并在后台调 handleRewrite（AI 超时放宽
 *      到 120 秒），同样立即返回 202；后台成功/失败落库 done/failed。
 *
 * 身份说明：Agent 调用不校验 HMAC 设备 Token——支付本身就是凭证（用户付了
 * 真金白银，解锁理应归他）；X-Device-Id（或 body.deviceId）只决定解锁落到
 * 哪个设备（建议传浏览器 localStorage 里的设备 ID，网页端可直接看到解锁）。
 * 伪造他人 deviceId 也得先付款，且解锁落到受害者设备上，攻击者得不到任何
 * 好处；与 Opus 评审 #6（设备伪造可接受风险）同一口径。
 */
import { HttpError } from '../pay/errors.js';
import {
  ASYNC_REWRITE_STALE_MS,
  audit,
  claimAsyncRewriteProcessing,
  getAsyncRewrite,
  markAsyncRewriteDone,
  markAsyncRewriteFailed,
} from '../db.js';
import { createOrder, loadOrder, SKUS } from '../pay/orderService.js';
import { verifyOrder } from '../pay/verifyHandler.js';
import { getCredits, hasActiveUnlock } from '../entitlement/service.js';
import { handleRewrite, validateRewriteInput } from './rewriteHandler.js';

/** Agent 协议只卖单次改写（服务地址对应的就是 ¥2.90 单次服务）。 */
export const AGENT_SKU_ID = 'SINGLE_290';

/** 后台 AI 改写超时：120 秒（完整输出 19–28 秒，留足余量；同步兜底线 PROXY_TIMEOUT_MS 25 秒不动）。 */
export const ASYNC_REWRITE_TIMEOUT_MS = 120_000;

/** 收到 202 后建议的重试间隔（秒），dsh/CLI 等约 20 秒后用同一凭证重试同一单。 */
export const ASYNC_RETRY_AFTER_SECONDS = 20;

/**
 * 找该设备该篇未过期的 PENDING 单次单（createOrder 的幂等规则保证至多一笔）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} deviceId
 * @param {string} contentHash
 * @returns {Record<string, any>|undefined}
 */
export function findPendingAgentOrder(db, deviceId, contentHash) {
  return db
    .prepare(
      `SELECT * FROM orders WHERE device_id = ? AND sku_id = ? AND content_hash = ? AND status = 'PENDING' AND expire_at > ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(deviceId, AGENT_SKU_ID, contentHash, Date.now());
}

/**
 * Agent 协议编排。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {import('../pay/orderService.js').Gateway} gateway
 * @param {{
 *   deviceId: string,
 *   paymentProof?: string|null,
 *   tradeNo?: string|null,
 *   clientSession?: string|null,
 *   orderNo?: string|null,
 *   platform: unknown,
 *   contentHash: unknown,
 *   sanitizedPayload: unknown,
 * }} input
 * @param {{
 *   proxyFn?: typeof import('./proxyService.js').requestAiRewrite,
 *   proxyOptions?: import('./proxyService.js').ProxyServiceOptions,
 *   lockSet?: Set<string>,
 * }} [options={}]
 * @returns {Promise<
 *   | { kind: 'rewrite', rewrite: Awaited<ReturnType<typeof handleRewrite>> & { orderNo?: string } }
 *   | { kind: 'processing', orderNo: string, retryAfterSeconds: number }
 *   | { kind: 'payment_required', orderNo: string, skuId: string, amountFen: number, amtPrePayId: string, expireAt: number }
 * >}
 * @throws {HttpError}
 */
export async function handleAgentRewrite(db, gateway, input, options = {}) {
  const { deviceId, paymentProof = null, tradeNo = null, clientSession = null, orderNo = null } = input;
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
  }
  const cleanDeviceId = deviceId.trim();
  // 与 handleRewrite 同一套入参校验（首调就 gate，避免付完款重试才报 400）。
  const { platform, contentHash, sanitizedPayload } = validateRewriteInput(input);

  // ② 重试：带 Payment-Proof，先核销再改写。
  if (typeof paymentProof === 'string' && paymentProof.trim()) {
    /** @type {Record<string, any>|undefined} */
    let order;
    if (typeof orderNo === 'string' && orderNo.trim()) {
      order = loadOrder(db, orderNo.trim());
      if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', '订单不存在', false);
      if (order.device_id !== cleanDeviceId) {
        throw new HttpError(403, 'DEVICE_MISMATCH', '订单不属于当前设备', false);
      }
      if (order.sku_id !== AGENT_SKU_ID || order.content_hash !== contentHash) {
        throw new HttpError(400, 'ORDER_MISMATCH', '订单与当前改写请求不符', false);
      }
    } else {
      order = findPendingAgentOrder(db, cleanDeviceId, contentHash);
      if (!order) {
        // 无 PENDING 单：可能已 FULFILLED（Agent 重试走幂等）或根本没建单。
        const fulfilled = db
          .prepare(
            `SELECT * FROM orders WHERE device_id = ? AND sku_id = ? AND content_hash = ? AND status = 'FULFILLED' ORDER BY created_at DESC LIMIT 1`,
          )
          .get(cleanDeviceId, AGENT_SKU_ID, contentHash);
        if (!fulfilled) {
          throw new HttpError(404, 'ORDER_NOT_FOUND', '未找到待核销订单，请先调用一次本接口获取支付信息', false);
        }
        order = fulfilled;
      }
    }
    // verifyOrder：金额核对、幂等（已 FULFILLED 直接返回同一结果）、履约。
    // 伪造凭证 → 402 PAYMENT_NOT_CONFIRMED，不履约（TC-SEC-01）。
    const verified = await verifyOrder(db, gateway, {
      orderNo: order.order_no,
      deviceId: cleanDeviceId,
      paymentProof: paymentProof.trim(),
      tradeNo,
      clientSession,
    });
    audit(db, 'agent_payment_verified', cleanDeviceId, order.order_no, JSON.stringify({ skuId: AGENT_SKU_ID }));

    // ②' 异步改写：核销后先查 async_rewrites 记录——必须在调 handleRewrite、
    // 拿设备改写锁之前，否则 processing 期间重试会重复触发 AI 或撞锁。
    const asyncOrderNo = order.order_no;
    const existing = getAsyncRewrite(db, asyncOrderNo);
    if (existing && existing.status === 'done' && typeof existing.result_json === 'string') {
      try {
        const stored = JSON.parse(existing.result_json);
        return { kind: 'rewrite', rewrite: stored };
      } catch {
        // 结果损坏：当作 failed 处理，下面重新认领并重启后台任务。
      }
    }
    // D1：只有新鲜的 processing 才直接返 202；已过期（后台任务已死）的
    // processing 行不返 202，落到下面认领处接管并重启后台任务。
    if (
      existing &&
      existing.status === 'processing' &&
      Date.now() - Number(existing.updated_at) <= ASYNC_REWRITE_STALE_MS
    ) {
      return {
        kind: 'processing',
        orderNo: asyncOrderNo,
        retryAfterSeconds: ASYNC_RETRY_AFTER_SECONDS,
      };
    }
    // 无记录 / failed / 结果损坏：认领 processing（条件 upsert 兜底并发认领）。
    const claimed = claimAsyncRewriteProcessing(db, asyncOrderNo);
    if (!claimed) {
      // 并发下另一请求已认领：不启动第二个后台任务。
      return {
        kind: 'processing',
        orderNo: asyncOrderNo,
        retryAfterSeconds: ASYNC_RETRY_AFTER_SECONDS,
      };
    }
    // 后台启动 handleRewrite（不 await，立即返回 202）：保留其 unlock / 扣费 /
    // 退款 / 校验逻辑不动，只把 AI 超时经 proxyOptions 放宽到 120 秒。
    // 后台异常一律在内部消化为 failed 落库，绝不抛到请求里。
    const backgroundOptions = {
      ...options,
      proxyOptions: { ...(options.proxyOptions ?? {}), timeoutMs: ASYNC_REWRITE_TIMEOUT_MS },
    };
    const run = (async () => {
      try {
        const rewrite = await handleRewrite(
          db,
          { deviceId: cleanDeviceId, platform, contentHash, sanitizedPayload },
          backgroundOptions,
        );
        markAsyncRewriteDone(
          db,
          asyncOrderNo,
          JSON.stringify({ ...rewrite, orderNo: verified.orderNo }),
        );
        audit(db, 'agent_async_rewrite_done', cleanDeviceId, asyncOrderNo, null);
      } catch (/** @type {any} */ err) {
        const errorCode = String(err?.code ?? err?.name ?? 'UNKNOWN_ERROR');
        markAsyncRewriteFailed(db, asyncOrderNo, errorCode);
        audit(
          db,
          'agent_async_rewrite_failed',
          cleanDeviceId,
          asyncOrderNo,
          JSON.stringify({ errorCode }),
        );
      }
    })();
    // fire-and-forget：内部已 try/catch 落库，这里再兜底一次，避免未处理拒绝。
    run.catch(() => {});
    return {
      kind: 'processing',
      orderNo: asyncOrderNo,
      retryAfterSeconds: ASYNC_RETRY_AFTER_SECONDS,
    };
  }

  // ① 首调：有权益直接改写（解锁免费放行 / 余量扣 1 次，走 handleRewrite 原逻辑）。
  if (hasActiveUnlock(db, cleanDeviceId, contentHash) || getCredits(db, cleanDeviceId) > 0) {
    const rewrite = await handleRewrite(
      db,
      { deviceId: cleanDeviceId, platform, contentHash, sanitizedPayload },
      options,
    );
    return { kind: 'rewrite', rewrite };
  }

  // ① 首调：无权益 → precreate 建单，返回 402 信号（由入口写 amtPaymentLink 响应头）。
  const sku = SKUS[AGENT_SKU_ID];
  const order = await createOrder(db, gateway, {
    deviceId: cleanDeviceId,
    skuId: AGENT_SKU_ID,
    contentHash,
    clientRequestId: null,
  });
  audit(
    db,
    'agent_payment_required',
    cleanDeviceId,
    order.orderNo,
    JSON.stringify({ skuId: AGENT_SKU_ID, amountFen: sku.amountFen }),
  );
  return {
    kind: 'payment_required',
    orderNo: order.orderNo,
    skuId: AGENT_SKU_ID,
    amountFen: sku.amountFen,
    amtPrePayId: order.amtPrePayId,
    expireAt: order.expireAt,
  };
}
