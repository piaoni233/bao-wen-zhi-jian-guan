// @ts-check

import { requestRewriteViaProxy } from '../ai/client.js';
import { generateCode, validateCodeFormat } from '../entitlement/codeFormat.js';
import { DEVICE_TOKEN_TTL_MS } from '../entitlement/deviceId.js';

/**
 * 后端 API 客户端（T5；详细设计 04 §2.2、§6）
 * - 统一 fetch 封装：自动带 X-Device-Id / X-Device-Token；默认超时 10 秒，改写 95 秒
 * - 错误码映射中文提示；网络异常返回 NETWORK_ERROR
 * - 支付协议说明（2026-12-02 沙箱实测纠正）：Vibe Pay 对应支付宝「AI按量付费」，
 *   不走经典 alipay.trade.page.pay + notify 回调，流程是 precreate → 402 + AmtPrePayId →
 *   用户在支付宝完成支付 → verify + Payment-Proof 核销。本客户端把支付渠道细节
 *   当作不透明字段（payInfo / payHint），只做通用状态机「选 SKU → 支付 → 轮询/核销 →
 *   成功」，不把经典流程的 notify 回调、二维码 15 分钟过期等假设写死；具体拉起
 *   方式与接口名等 T8 定协议后再接。单笔上限 50 元，¥2.9/¥9.9/¥29.9 均在限额内。
 * - 未配置后端地址时使用 Mock 客户端（仅本地 UI 联调；生产由 T7 部署后配置）。
 */

/** 默认请求超时 10 秒；改写接口 95 秒（与 ai/client.js 的 REWRITE_TIMEOUT_MS 一致）。 */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** SKU 表（前端展示用；金额以服务端 SKU 查价为准，见 04 §7）。 */
export const PAYWALL_SKUS = Object.freeze([
  { skuId: 'SINGLE_290', name: '单次改写解锁', priceFen: 290, priceText: '¥2.9', desc: '解锁当前篇改写 1 次' },
  { skuId: 'PACK_5_990', name: '次卡 5 次', priceFen: 990, priceText: '¥9.9', desc: '兑换码 1 枚，含 5 次改写' },
  { skuId: 'PACK_20_2990', name: '次卡 20 次', priceFen: 2990, priceText: '¥29.9', desc: '兑换码 1 枚，含 20 次改写' },
]);

/** 后端错误码 → 用户可见中文提示（04 §6 异常矩阵）。 */
export const BACKEND_ERROR_MESSAGES = Object.freeze({
  CODE_EMPTY: '请输入兑换码。',
  CODE_INVALID_FORMAT: '兑换码无效，请检查是否多输或漏输字符。',
  CODE_NOT_FOUND: '兑换码无效，请检查是否多输或漏输字符。',
  CODE_ALREADY_USED: '该兑换码已被使用，或当前设备已领取过同类体验权益。',
  TYPE_ALREADY_REDEEMED: '该兑换码已被使用，或当前设备已领取过同类体验权益。',
  ENTITLEMENT_REQUIRED: '本篇改写尚未解锁：请先支付单次解锁或兑换次卡 / 体验码。',
  AI_VERIFY_FAILED: '为保证数据准确，系统拦截了存在数值偏差的生成结果，本次未扣减额度，请点击重新生成。',
  AI_TIMEOUT: 'AI 正在高峰排队，本次请求超时。你的免费诊断结果已保留（付费次数未扣减），请稍后一键重试。',
  RATE_LIMITED: '请求过于频繁，请稍等片刻再试；本次未扣减额度。',
  INVALID_SKU: '商品不存在，请刷新页面后重试。',
  MISSING_HASH: '缺少当前篇标识，请重新生成报告后重试。',
  INVALID_DEVICE: '设备身份无效，请刷新页面后重试。',
  DEVICE_UNAUTHORIZED: '设备凭证无效，请刷新页面后重试。',
  DEVICE_MISMATCH: '该订单不属于当前设备，请确认后重试。',
  ORDER_NOT_FOUND: '订单不存在或已过期，请重新下单。',
  ALIPAY_UNAVAILABLE: '支付服务暂时不可用，请稍后重试。',
  NETWORK_ERROR: '网络连接失败，请检查网络后重试。',
  UNKNOWN_ERROR: '请求失败，请稍后重试。',
});

/**
 * 后端错误（code 用于 UI 分流提示）。
 */
export class BackendError extends Error {
  /**
   * @param {string} code
   * @param {string} [detail]
   * @param {number|null} [status=null]
   */
  constructor(code, detail = '', status = null) {
    super(BACKEND_ERROR_MESSAGES[code] || BACKEND_ERROR_MESSAGES.UNKNOWN_ERROR);
    this.name = 'BackendError';
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

/**
 * 解析后端地址：优先 window.__BAOWEN_API_BASE__，其次 Vite 环境变量，否则为空（走 Mock）。
 * @returns {string}
 */
export function resolveApiBaseUrl() {
  try {
    if (typeof window !== 'undefined') {
      const customBase = /** @type {any} */ (window).__BAOWEN_API_BASE__;
      if (typeof customBase === 'string' && customBase.trim()) {
        return customBase.trim().replace(/\/+$/, '');
      }
    }
  } catch {
    // 忽略
  }
  try {
    // 注意：必须写成 import.meta.env.VITE_... 直访形式，Vite 构建时才能静态内联；
    // 写成 import.meta.env?.VITE_...（可选链）时 Vite 6 不替换，线上仍读不到地址而回落 Mock。
    const envBase = /** @type {any} */ (import.meta).env.VITE_BAOWEN_API_BASE_URL;
    if (typeof envBase === 'string' && envBase.trim()) return envBase.trim().replace(/\/+$/, '');
  } catch {
    // 忽略
  }
  return '';
}

/**
 * 带超时的 fetch（超时抛 BackendError NETWORK_ERROR；HTTP 错误由调用方按响应体映射）。
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number }} init
 * @param {typeof fetch} fetchFn
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, init, fetchFn) {
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') {
      throw new BackendError('NETWORK_ERROR', '请求超时');
    }
    throw new BackendError('NETWORK_ERROR', err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建真实后端客户端（T7 部署后使用；T5 先用 Mock 联调 UI）。
 * @param {{
 *   baseUrl: string,
 *   getDeviceIdentity: (opts?: { forceRefresh?: boolean }) => Promise<{ deviceId: string, deviceToken: string }>,
 *   fetchImpl?: typeof fetch
 * }} params
 */
export function createBackendClient({ baseUrl, getDeviceIdentity, fetchImpl }) {
  const fetchFn = fetchImpl ?? globalThis.fetch;
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('createBackendClient 需要非空 baseUrl（未配置时请用 createMockBackendClient）');

  /**
   * @param {string} path
   * @param {{ method?: string, body?: any, timeoutMs?: number, skipAuth?: boolean }} [options]
   * @returns {Promise<any>}
   */
  async function request(path, options = {}) {
    // 单次发送：拼装身份头 → fetch → 解析；HTTP 错误按响应体 code 映射。
    const send = async (identity) => {
      const headers = { 'Content-Type': 'application/json' };
      if (identity) {
        headers['X-Device-Id'] = identity.deviceId;
        headers['X-Device-Token'] = identity.deviceToken;
      }
      const resp = await fetchWithTimeout(
        `${base}${path}`,
        {
          method: options.method || 'GET',
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          timeoutMs: options.timeoutMs,
        },
        fetchFn,
      );
      let data = null;
      try {
        data = await resp.json();
      } catch {
        data = null;
      }
      if (!resp.ok) {
        const code =
          data && typeof data.code === 'string' && BACKEND_ERROR_MESSAGES[data.code]
            ? data.code
            : 'UNKNOWN_ERROR';
        throw new BackendError(code, (data && data.message) || `HTTP ${resp.status}`, resp.status);
      }
      return data;
    };

    const identity = options.skipAuth ? null : await getDeviceIdentity();
    try {
      return await send(identity);
    } catch (err) {
      // 401 恢复：缓存 Token 可能时间未过期但签名已失效（Mock 时代残留的
      // mock-token、HMAC 密钥轮换后的旧 Token、deviceId 重生成后的旧 Token），
      // 前端只凭时间戳复用会一直 401。此时强制重取一次 Token 并仅重试一次；
      // 重试仍 401 则按原逻辑抛错（code 已进映射表，不再吞成 UNKNOWN_ERROR）。
      // skipAuth 请求（换 Token 本身）无身份可刷新，不重试。
      if (
        !options.skipAuth &&
        err instanceof BackendError &&
        err.status === 401
      ) {
        const freshIdentity = await getDeviceIdentity({ forceRefresh: true });
        return send(freshIdentity);
      }
      throw err;
    }
  }

  return {
    mode: 'live',
    baseUrl: base,

    /** POST /api/device/token：换取 HMAC 设备 Token。 */
    async fetchDeviceToken(deviceId) {
      const data = await request('/api/device/token', {
        method: 'POST',
        body: { deviceId },
        skipAuth: true,
      });
      return { deviceToken: data.deviceToken, expiresAt: data.expiresAt };
    },

    /** POST /api/orders：创建订单，返回通用支付信息（payInfo 不透明，T8 按 402 流程接）。 */
    async createOrder({ skuId, contentHash, clientRequestId }) {
      return request('/api/orders', {
        method: 'POST',
        body: { skuId, contentHash, clientRequestId },
      });
    },

    /** GET /api/orders/:orderNo：轮询订单状态；sync=true 时触发服务端主动核销/查单。 */
    async getOrder(orderNo, { sync = false } = {}) {
      return request(`/api/orders/${encodeURIComponent(orderNo)}${sync ? '?sync=true' : ''}`);
    },

    /** POST /api/codes/redeem：核销兑换码。 */
    async redeemCode(code) {
      return request('/api/codes/redeem', { method: 'POST', body: { code } });
    },

    /** GET /api/entitlements：查询设备权益快照。 */
    async getEntitlements(contentHash) {
      const query = contentHash ? `?contentHash=${encodeURIComponent(contentHash)}` : '';
      return request(`/api/entitlements${query}`);
    },

    /** POST /api/ai/rewrite：经后端代理请求付费改写（T4 client.js 层）。 */
    async requestRewrite({ platform, contentHash, sanitizedPayload, signal = undefined }) {
      const identity = await getDeviceIdentity();
      return requestRewriteViaProxy({
        backendBaseUrl: base,
        deviceId: identity.deviceId,
        deviceToken: identity.deviceToken,
        platform,
        contentHash,
        sanitizedPayload,
        fetchImpl: fetchFn,
        signal,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Mock 后端（仅本地 UI 联调；不联网、不产生真实订单与扣费）
// ---------------------------------------------------------------------------

/** Mock 体验码（格式有效；仅 Mock 接受，生产以服务端 codes 表为准）。 */
export const MOCK_TRIAL_CODE = 'BW-N9S7-ZDBW';

/**
 * 用载荷自身数字拼装一则 Mock 改写结果（所有数字均来自 payload，核验可通过）。
 * @param {Record<string, any>} payload
 * @param {import('../types.js').Platform} platform
 * @returns {{fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[]}}
 */
export function buildMockRewriteResult(payload, platform) {
  const isDraft = Boolean(payload.draftSummary);
  const title = isDraft
    ? payload.draftSummary.title
    : payload.rewriteTarget?.title || '当前篇';
  const totals = payload.totals;
  let fullRewrite;
  if (isDraft) {
    const s = payload.draftSummary;
    // 平台措辞：知乎用「赞同」，小红书用「点赞」（对方平台词会触发术语核验）
    const likeVerb = platform === 'xhs' ? '点赞' : '赞同';
    fullRewrite =
      `先说结论：${s.title}。本次诊断总分 ${payload.diagnosis.score} 分（${payload.diagnosis.tier}），` +
      `正文共 ${s.lengthChars} 字，开头已经先给结论。改写保留原有结构：开头 3 行先写结论与适用人群，` +
      `再按提纲分段展开，每段先给小结论再补细节；结尾加一句互动引导，问读者一周吃饭花多少钱，` +
      `请读者${likeVerb}收藏。标题保留数字与人群词，` +
      (platform === 'xhs' ? '封面文案与标题呼应，' : '') +
      `点进来的就是目标读者。` +
      `核心问题按诊断逐条改：${(payload.diagnosis.coreIssues || []).slice(0, 2).join('；')}。` +
      `改后全文可直接发布，发布前再通读一遍，确认每处数字都与原文一致。`;
  } else {
    const likeNoun = platform === 'xhs' ? '点赞' : '赞同';
    fullRewrite =
      `先说结论：${title}是本次最值得改的一篇。本批总阅读 ${totals.views}，` +
      `总${likeNoun} ${totals.likes ?? totals.upvotes}、总收藏 ${totals.collects}、总评论 ${totals.comments}，` +
      `平均互动率 ${totals.weightedEngagementRate}；本篇阅读 ${payload.rewriteTarget.views}，` +
      `互动率 ${payload.rewriteTarget.engagementRate}。改写先给结论再展开：开头前 3 行写清结论与适用人群，` +
      `再按诊断逐条改，评论区追问直接写进正文，不要只在评论区回答；结尾加一句互动引导。` +
      `核心问题：${(payload.diagnosis.coreIssues || []).slice(0, 2).join('；')}。` +
      `改后全文可直接发布，发布前再通读一遍，确认每处数字都与诊断一致。`;
  }
  // 改动说明 ≤40 字：截断时不得把数字拦腰截断（否则核验会判为编造数字）；
  // 若截断点落在数字中间，回退到该数字开头之前。
  const truncateNote = (text) => {
    const s = String(text || '');
    if ([...s].length <= 38) return s;
    const chars = [...s];
    let end = 38;
    if (/\d/.test(chars[end] ?? '')) {
      while (end > 0 && /[\d.,%]/.test(chars[end - 1] ?? '')) end -= 1;
    } else if (/[\d.,]/.test(chars[end - 1] ?? '')) {
      while (end < chars.length && /[\d.,%]/.test(chars[end] ?? '')) end += 1;
      if (end > 40) {
        end = 38;
        while (end > 0 && /[\d.,%]/.test(chars[end - 1] ?? '')) end -= 1;
      }
    }
    return chars.slice(0, end).join('');
  };
  const changeNotes = (payload.diagnosis.coreIssues || [])
    .slice(0, 3)
    .map((c) => truncateNote(c));
  while (changeNotes.length < 2) changeNotes.push('已按诊断重构开头与结构');
  return {
    fullRewrite,
    titleMatrix: [title, `先说结论：${title}`, `${title}｜一键重构版`],
    coverPrompts:
      platform === 'xhs'
        ? ['封面：标题大字居中，画面留白干净，暖色调', '封面：正文关键信息做成清单卡片，标题写在上方']
        : ['首图：标题大字居中，画面留白干净', '首图：核心结论做成清单卡片，标题写在上方'],
    changeNotes: changeNotes.slice(0, 5),
  };
}

/**
 * 创建 Mock 后端客户端（内存状态；每次创建相互独立，便于测试）。
 * @param {{ deviceId?: string }} [params]
 */
export function createMockBackendClient({ deviceId = 'mock-device-id' } = {}) {
  /** @type {Map<string, any>} */
  const orders = new Map();
  /** @type {Map<string, { type: string, credits: number, usedBy: string|null }>} */
  const codes = new Map();
  codes.set('BWN9S7ZDBW', { type: 'trial_v1', credits: 1, usedBy: null });
  let orderSeq = 0;
  /** @type {{ credits: number, unlockedHashes: string[], redeemedTypes: string[] }} */
  const entitlement = { credits: 0, unlockedHashes: [], redeemedTypes: [] };

  /**
   * @param {string} code
   * @param {string} type
   * @param {number} credits
   */
  function issueCode(code, type, credits) {
    codes.set(normalizeMockCode(code), { type, credits, usedBy: null });
    return code;
  }
  function normalizeMockCode(code) {
    return String(code || '')
      .replace(/[\s\-_]+/g, '')
      .toUpperCase();
  }

  return {
    mode: 'mock',
    baseUrl: 'mock://backend',

    async fetchDeviceToken() {
      return {
        deviceToken: `mock-token-${String(deviceId).slice(0, 8)}`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      };
    },

    async createOrder({ skuId, contentHash, clientRequestId }) {
      const sku = PAYWALL_SKUS.find((s) => s.skuId === skuId);
      if (!sku) throw new BackendError('INVALID_SKU');
      if (skuId === 'SINGLE_290' && !contentHash) throw new BackendError('MISSING_HASH');
      // 防重复下单：同一 (skuId, contentHash) 15 分钟内未过期 PENDING 订单直接复用
      for (const o of orders.values()) {
        if (
          o.skuId === skuId &&
          o.contentHash === (contentHash || null) &&
          o.status === 'PENDING' &&
          o.expireAt > Date.now()
        ) {
          return { ...o };
        }
      }
      orderSeq += 1;
      const orderNo = `MOCK${String(Date.now()).slice(-8)}${String(orderSeq).padStart(3, '0')}`;
      const order = {
        orderNo,
        skuId,
        contentHash: contentHash || null,
        clientRequestId: clientRequestId || null,
        status: 'PENDING',
        amountFen: sku.priceFen,
        // 通用支付信息：不假设二维码/拉起方式，只给一句通用提示（T8 按 402 流程接）
        payHint: '请打开支付宝完成支付',
        payInfo: { method: 'alipay-mock' },
        expireAt: Date.now() + 30 * 60 * 1000,
        createdAt: Date.now(),
      };
      orders.set(orderNo, order);
      return { ...order };
    },

    async getOrder(orderNo, { sync = false } = {}) {
      const order = orders.get(orderNo);
      if (!order) throw new BackendError('ORDER_NOT_FOUND');
      if (order.status === 'PENDING' && order.expireAt <= Date.now()) {
        order.status = 'CLOSED';
      }
      // sync=true 模拟服务端主动核销：若已标记支付则推进履约
      if (sync && order.status === 'PENDING' && order.mockPaid) {
        fulfillOrder(order);
      }
      return { ...order };
    },

    /** Mock 专属测试钩子：标记某订单已支付（模拟用户在支付宝完成支付）。 */
    async simulatePaid(orderNo) {
      const order = orders.get(orderNo);
      if (!order) throw new BackendError('ORDER_NOT_FOUND');
      if (order.status !== 'PENDING') return { ...order };
      order.mockPaid = true;
      fulfillOrder(order);
      return { ...order };
    },

    async redeemCode(code) {
      const precheck = validateCodeFormat(code);
      if (!precheck.valid) {
        throw new BackendError(
          precheck.reason === 'empty' ? 'CODE_EMPTY' : 'CODE_INVALID_FORMAT',
        );
      }
      const entry = codes.get(precheck.normalized);
      if (!entry) throw new BackendError('CODE_NOT_FOUND');
      if (entry.usedBy) throw new BackendError('CODE_ALREADY_USED');
      if (entry.type === 'trial_v1' && entitlement.redeemedTypes.includes('trial_v1')) {
        throw new BackendError('TYPE_ALREADY_REDEEMED');
      }
      entry.usedBy = deviceId;
      entitlement.credits += entry.credits;
      if (!entitlement.redeemedTypes.includes(entry.type)) {
        entitlement.redeemedTypes.push(entry.type);
      }
      return {
        ok: true,
        codeType: entry.type,
        addedCredits: entry.credits,
        totalCredits: entitlement.credits,
      };
    },

    async getEntitlements(contentHash) {
      return {
        deviceId,
        credits: entitlement.credits,
        currentUnlocked: Boolean(contentHash && entitlement.unlockedHashes.includes(contentHash)),
        unlockedHashes: [...entitlement.unlockedHashes],
        redeemedTypes: [...entitlement.redeemedTypes],
      };
    },

    async requestRewrite({ platform, contentHash, sanitizedPayload }) {
      const unlocked = entitlement.unlockedHashes.includes(contentHash);
      if (!unlocked && entitlement.credits <= 0) {
        throw new BackendError('ENTITLEMENT_REQUIRED');
      }
      // 模拟 AI 生成耗时（Mock 不调真实模型）
      await new Promise((r) => setTimeout(r, 50));
      if (!unlocked) entitlement.credits -= 1;
      const result = buildMockRewriteResult(sanitizedPayload, platform);
      return { ...result, remainingCredits: entitlement.credits, verified: true };
    },

    /** 仅测试用：查看 Mock 内部状态。 */
    __mockState() {
      return {
        orders: [...orders.values()].map((o) => ({ ...o })),
        entitlement: { ...entitlement },
        codes: [...codes.entries()].map(([k, v]) => ({ code: k, ...v })),
      };
    },
  };

  /** 订单履约（与回调/查单同一代码路径的 Mock 版）：单次写解锁，次卡发码。 */
  function fulfillOrder(order) {
    if (order.status !== 'PENDING') return;
    order.status = 'PAID';
    order.paidAt = Date.now();
    if (order.skuId === 'SINGLE_290' && order.contentHash) {
      if (!entitlement.unlockedHashes.includes(order.contentHash)) {
        entitlement.unlockedHashes.push(order.contentHash);
      }
    } else if (order.skuId === 'PACK_5_990' || order.skuId === 'PACK_20_2990') {
      const credits = order.skuId === 'PACK_5_990' ? 5 : 20;
      const code = generateCode();
      issueCode(code, order.skuId === 'PACK_5_990' ? 'pack_5' : 'pack_20', credits);
      order.issuedCode = code;
    }
  }
}

/**
 * 按配置解析后端客户端：配了地址走真实后端，否则走 Mock（本地 UI 联调）。
 * @param {{
 *   getDeviceIdentity: (opts?: { forceRefresh?: boolean }) => Promise<{ deviceId: string, deviceToken: string }>,
 *   fetchImpl?: typeof fetch
 * }} params
 */
export function resolveBackendClient({ getDeviceIdentity, fetchImpl }) {
  const baseUrl = resolveApiBaseUrl();
  if (baseUrl) {
    return createBackendClient({ baseUrl, getDeviceIdentity, fetchImpl });
  }
  // eslint-disable-next-line no-console
  console.warn('[baowen] 未配置后端地址（window.__BAOWEN_API_BASE__），使用 Mock 后端联调 UI；生产由 T7 部署后配置。');
  return createMockBackendClient();
}
