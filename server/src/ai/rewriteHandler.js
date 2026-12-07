// @ts-check
/**
 * POST /api/ai/rewrite 业务编排（T9；设计 04 §2.2/§3.5/§4.2、05 §5.4、06 §3.5）。
 * 流程：
 * 1. 入参校验（platform 仅 'zhihu'|'xhs'，contentHash 非空字符串，sanitizedPayload 普通对象）。
 * 2. 获取单设备改写并发锁（冲突抛 429 RATE_LIMITED，不扣次）。
 * 3. 查权益：contentHash 已在 unlocks（revoked=0）→ 免费放行不扣次；否则事务内预扣 1 次（不足抛 402 ENTITLEMENT_REQUIRED）。
 * 4. 调 proxyService（核验/重试/Token 账/熔断）。
 * 5. 成功返回 { fullRewrite, titleMatrix, coverPrompts, changeNotes, remainingCredits, verified: true } 并写 audit（ai_call）。
 * 6. 失败在事务内退还预扣额度，写 audit（credit_refunded、ai_verify_failed / rate_limited）并透出 504/422/429/503。
 */
import { HttpError } from '../pay/errors.js';
import { audit } from '../db.js';
import {
  acquireDeviceRewriteLock,
  getCredits,
  hasActiveUnlock,
  refundCredit,
  reserveCredit,
} from '../entitlement/service.js';
import { requestAiRewrite } from './proxyService.js';
import {
  REWRITE_MODEL_CONFIG,
  truncateOriginalText,
  unwrapDraftTag,
  wrapDraftTag,
} from '../../../src/ai/prompt.js';

const VALID_PLATFORMS = new Set(['zhihu', 'xhs']);

/**
 * 校验改写入参（platform / contentHash / sanitizedPayload）。
 * 供 handleRewrite 与 Agent 协议（agentRewrite.js）共用：Agent 首调必须用同一
 * 校验 gate 建单，否则用户付完款、重试时才报 400。
 * @param {{ platform: unknown, contentHash: unknown, sanitizedPayload: unknown }} input
 * @returns {{ platform: 'zhihu'|'xhs', contentHash: string, sanitizedPayload: Record<string, any> }}
 * @throws {HttpError}
 */
export function validateRewriteInput(input) {
  const { platform, contentHash, sanitizedPayload } = input;
  if (typeof platform !== 'string' || !VALID_PLATFORMS.has(platform)) {
    throw new HttpError(400, 'INVALID_PLATFORM', '平台参数无效，仅支持 zhihu 或 xhs', false);
  }
  if (typeof contentHash !== 'string' || !contentHash.trim()) {
    throw new HttpError(400, 'MISSING_HASH', '缺少当前篇标识，请重新生成报告后重试。', false);
  }
  if (!isPlainObject(sanitizedPayload)) {
    throw new HttpError(400, 'INVALID_PAYLOAD', '改写载荷格式无效', false);
  }
  if (
    sanitizedPayload.maskedOriginalText !== undefined &&
    typeof sanitizedPayload.maskedOriginalText !== 'string'
  ) {
    throw new HttpError(400, 'INVALID_PAYLOAD', '改写载荷 maskedOriginalText 必须为字符串', false);
  }
  return {
    platform: /** @type {'zhihu'|'xhs'} */ (platform),
    contentHash: contentHash.trim(),
    sanitizedPayload,
  };
}

/**
 * 判断是否为普通对象（排除 null、数组及非对象值）。
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 编排 POST /api/ai/rewrite。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{
 *   deviceId: string,
 *   platform: unknown,
 *   contentHash: unknown,
 *   sanitizedPayload: unknown,
 * }} input
 * @param {{
 *   proxyFn?: typeof requestAiRewrite,
 *   proxyOptions?: import('./proxyService.js').ProxyServiceOptions,
 *   lockSet?: Set<string>,
 * }} [options={}]
 * @returns {Promise<{
 *   fullRewrite: string,
 *   titleMatrix: string[],
 *   coverPrompts: string[],
 *   changeNotes: string[],
 *   remainingCredits: number,
 *   verified: true,
 * }>}
 * @throws {HttpError}
 */
export async function handleRewrite(db, input, options = {}) {
  const { deviceId } = input;
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
  }
  const { platform: typedPlatform, contentHash: cleanHash, sanitizedPayload } =
    validateRewriteInput(input);

  const cleanDeviceId = deviceId.trim();

  // 单设备改写并发锁：防止连点并发重复扣费
  /** @type {() => void} */
  let releaseLock;
  try {
    releaseLock = acquireDeviceRewriteLock(cleanDeviceId, options.lockSet);
  } catch (/** @type {any} */ err) {
    if (err instanceof HttpError && err.code === 'RATE_LIMITED') {
      audit(
        db,
        'rate_limited',
        cleanDeviceId,
        null,
        JSON.stringify({ reason: 'device_rewrite_lock', platform: typedPlatform }),
      );
    }
    throw err;
  }

  try {
    const unlocked = hasActiveUnlock(db, cleanDeviceId, cleanHash);
    let deducted = false;
    let remainingCredits = 0;

    if (unlocked) {
      remainingCredits = getCredits(db, cleanDeviceId);
    } else {
      const reserved = reserveCredit(db, cleanDeviceId, 1);
      deducted = true;
      remainingCredits = reserved.remainingCredits;
      audit(
        db,
        'credit_deducted',
        cleanDeviceId,
        null,
        JSON.stringify({
          platform: typedPlatform,
          contentHashPrefix: cleanHash.slice(0, 12),
          remainingCredits,
        }),
      );
    }

    // 服务端兜底截断：若草稿原文去 <draft> 标签后超过 4500 字，按 coreIssues 重新截断并写回 isTruncated=true
    let effectivePayload = sanitizedPayload;
    if (typeof sanitizedPayload.maskedOriginalText === 'string') {
      const unwrapped = unwrapDraftTag(sanitizedPayload.maskedOriginalText);
      if ([...unwrapped].length > REWRITE_MODEL_CONFIG.maxInputChars) {
        const coreIssues = Array.isArray(sanitizedPayload.diagnosis?.coreIssues)
          ? sanitizedPayload.diagnosis.coreIssues.filter((x) => typeof x === 'string')
          : [];
        const truncated = truncateOriginalText(unwrapped, coreIssues);
        effectivePayload = {
          ...sanitizedPayload,
          maskedOriginalText: wrapDraftTag(truncated.text),
          isTruncated: true,
        };
      }
    }

    const callProxy = options.proxyFn ?? requestAiRewrite;
    try {
      const result = await callProxy(
        db,
        { platform: typedPlatform, sanitizedPayload: effectivePayload },
        options.proxyOptions,
      );

      audit(
        db,
        'ai_call',
        cleanDeviceId,
        null,
        JSON.stringify({
          platform: typedPlatform,
          unlocked,
          attempts: result.attempts,
          promptTokens: result.usage?.promptTokens ?? 0,
          completionTokens: result.usage?.completionTokens ?? 0,
          remainingCredits,
        }),
      );

      return {
        fullRewrite: result.rewrite.fullRewrite,
        titleMatrix: result.rewrite.titleMatrix,
        coverPrompts: result.rewrite.coverPrompts,
        changeNotes: result.rewrite.changeNotes,
        remainingCredits,
        verified: true,
      };
    } catch (/** @type {any} */ err) {
      if (deducted) {
        const refunded = refundCredit(db, cleanDeviceId, 1);
        audit(
          db,
          'credit_refunded',
          cleanDeviceId,
          null,
          JSON.stringify({
            platform: typedPlatform,
            reason: err?.code ?? 'UNKNOWN_ERROR',
            remainingCredits: refunded.remainingCredits,
          }),
        );
      }

      if (err instanceof HttpError && err.code === 'AI_VERIFY_FAILED') {
        audit(
          db,
          'ai_verify_failed',
          cleanDeviceId,
          null,
          JSON.stringify({
            platform: typedPlatform,
            unlocked,
            summary: /** @type {any} */ (err).verifySummary ?? null,
          }),
        );
      } else if (err instanceof HttpError && err.code === 'RATE_LIMITED') {
        audit(
          db,
          'rate_limited',
          cleanDeviceId,
          null,
          JSON.stringify({
            reason: 'token_daily_limit',
            platform: typedPlatform,
          }),
        );
      }

      throw err;
    }
  } finally {
    releaseLock();
  }
}
