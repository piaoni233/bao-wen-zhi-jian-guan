// @ts-check

import { getProviderById } from './providers.js';
import { buildAiMessages, buildSanitizedAiPayload } from './prompt.js';
import { verifyAiOutputNumbers, verifyRewriteOutput } from './verifier.js';

/**
 * OpenAI 兼容直连客户端、90 秒 AbortController 超时、6 类中文错误分类、
 * 示例报告实时生成与自动回退（R1）以及轻量连通性测试（R4）。
 * T4 新增：后端改写代理调用（POST /api/ai/rewrite，95 秒超时）与
 * RewriteResult 严格 JSON 解析；BYOK 直连分支保留（S 级）。
 */

export const AI_TIMEOUT_MS = 90_000;
export const CONNECTIVITY_TIMEOUT_MS = 15_000;
/** 后端改写代理超时（详细设计 04 §3.5：后端 85 秒，前端 95 秒）。 */
export const REWRITE_TIMEOUT_MS = 95_000;

/**
 * @typedef {'AUTH_INVALID'|'QUOTA_EXCEEDED'|'MODEL_NOT_FOUND'|'TIMEOUT'|'CORS_OR_NETWORK'|'PARSE_ERROR'|'ENTITLEMENT_REQUIRED'|'AI_VERIFY_FAILED'|'AI_TIMEOUT'|'RATE_LIMITED'} AiErrorCode
 */

/** @type {Record<AiErrorCode, string>} */
export const AI_ERROR_MESSAGES = {
  AUTH_INVALID: 'API Key 无效或无权限访问该模型，请在设置中核对 Key 是否完整且未过期。',
  QUOTA_EXCEEDED: '当前 API 账号额度已耗尽或触发频率限制，请检查服务商账单或稍后再试。',
  MODEL_NOT_FOUND: '所选模型名称不受该服务商支持，请在设置中确认模型 ID（如 deepseek-chat）。',
  TIMEOUT: '请求大模型接口超时（90 秒），建议检查网络后重试；此超时不影响基础复盘报告使用。',
  CORS_OR_NETWORK:
    '无法直连大模型接口：可能是当前网络不可达，或浏览器拦截了跨域请求（请先使用“测试连通性”检查，或选用已通过 CORS 预检的服务商）。',
  PARSE_ERROR: '模型返回格式不符合预期，无法结构化展示；可重试一次或切换更稳定的模型。',
  ENTITLEMENT_REQUIRED: '本篇改写尚未解锁：请先支付单次解锁或兑换次卡 / 体验码。',
  AI_VERIFY_FAILED: '为保证数据准确，系统拦截了存在数值偏差的生成结果，本次未扣减额度，请点击重新生成。',
  AI_TIMEOUT: 'AI 正在高峰排队，本次请求超时。你的免费诊断结果已保留（付费次数未扣减），请稍后一键重试。',
  RATE_LIMITED: '请求过于频繁，请稍等片刻再试；本次未扣减额度。',
};

/** @type {Record<AiErrorCode, string>} */
export const AI_ERROR_SHORT_LABELS = {
  AUTH_INVALID: 'API Key 无效或无权限',
  QUOTA_EXCEEDED: '额度耗尽或触发限流',
  MODEL_NOT_FOUND: '模型不可用',
  TIMEOUT: '请求超时',
  CORS_OR_NETWORK: '网络不可达或跨域受阻',
  PARSE_ERROR: '返回格式异常',
  ENTITLEMENT_REQUIRED: '尚未解锁',
  AI_VERIFY_FAILED: '生成结果未通过核验',
  AI_TIMEOUT: '改写超时',
  RATE_LIMITED: '请求过于频繁',
};

export class AiClientError extends Error {
  /**
   * @param {AiErrorCode} code
   * @param {string} [detail]
   */
  constructor(code, detail = '') {
    super(AI_ERROR_MESSAGES[code]);
    this.name = 'AiClientError';
    /** @type {AiErrorCode} */
    this.code = code;
    this.detail = detail;
  }
}

/**
 * 根据 HTTP 状态码与响应体识别标准错误分类。
 * @param {number} status
 * @param {string} [bodyText='']
 * @returns {AiClientError}
 */
export function classifyHttpError(status, bodyText = '') {
  const lower = String(bodyText || '').toLowerCase();
  if (status === 401 || status === 403) {
    return new AiClientError('AUTH_INVALID', `HTTP ${status}`);
  }
  if (status === 429 || lower.includes('insufficient_quota') || lower.includes('quota')) {
    return new AiClientError('QUOTA_EXCEEDED', `HTTP ${status}`);
  }
  if (status === 404 || lower.includes('model_not_found') || lower.includes('does not exist')) {
    return new AiClientError('MODEL_NOT_FOUND', `HTTP ${status}`);
  }
  return new AiClientError('CORS_OR_NETWORK', `HTTP ${status}`);
}

/**
 * 提取并解析大模型返回的 JSON 结构（兼容 ```json 代码块包裹）。
 * @param {string} rawContent
 * @returns {{overallInsight:string, commentReinterpretation:string[], rewriteSuggestions:import('../types.js').AiRewriteSuggestion[]}}
 */
export function parseAiJsonResponse(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new AiClientError('PARSE_ERROR', '空响应内容');
  }
  let candidate = rawContent.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
  if (fenced) {
    candidate = fenced[1].trim();
  }

  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch {
    throw new AiClientError('PARSE_ERROR', 'JSON 解析失败');
  }

  if (
    !obj ||
    typeof obj.overallInsight !== 'string' ||
    !Array.isArray(obj.commentReinterpretation) ||
    !Array.isArray(obj.rewriteSuggestions)
  ) {
    throw new AiClientError('PARSE_ERROR', '缺少约定字段');
  }

  const rewriteSuggestions = obj.rewriteSuggestions
    .filter((s) => s && typeof s.targetTitle === 'string' && typeof s.concreteEdit === 'string')
    .map((s) => ({
      targetTitle: s.targetTitle.trim(),
      diagnosis: typeof s.diagnosis === 'string' ? s.diagnosis.trim() : '',
      concreteEdit: s.concreteEdit.trim(),
    }));

  return {
    overallInsight: obj.overallInsight.trim(),
    commentReinterpretation: obj.commentReinterpretation
      .filter((x) => typeof x === 'string' && x.trim())
      .map((x) => x.trim()),
    rewriteSuggestions,
  };
}

/**
 * 校验改写结果对象是否符合 RewriteResult 严格 Schema（详细设计 05 §3.4）。
 * @param {any} obj
 * @returns {{fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[]}}
 */
export function validateRewriteResult(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new AiClientError('PARSE_ERROR', '改写结果非对象');
  }
  if (typeof obj.fullRewrite !== 'string' || !obj.fullRewrite.trim()) {
    throw new AiClientError('PARSE_ERROR', '缺少改写全文 fullRewrite');
  }
  if (
    !Array.isArray(obj.titleMatrix) ||
    obj.titleMatrix.length !== 3 ||
    obj.titleMatrix.some((t) => typeof t !== 'string' || !t.trim())
  ) {
    throw new AiClientError('PARSE_ERROR', '备选标题 titleMatrix 须为 3 个非空字符串');
  }
  if (
    !Array.isArray(obj.coverPrompts) ||
    obj.coverPrompts.length !== 2 ||
    obj.coverPrompts.some((t) => typeof t !== 'string' || !t.trim())
  ) {
    throw new AiClientError('PARSE_ERROR', '封面提示词 coverPrompts 须为 2 个非空字符串');
  }
  if (
    !Array.isArray(obj.changeNotes) ||
    obj.changeNotes.length > 5 ||
    obj.changeNotes.some((t) => typeof t !== 'string')
  ) {
    throw new AiClientError('PARSE_ERROR', '改动说明 changeNotes 须为 ≤5 条字符串');
  }
  return {
    fullRewrite: obj.fullRewrite.trim(),
    titleMatrix: obj.titleMatrix.map((t) => t.trim()),
    coverPrompts: obj.coverPrompts.map((t) => t.trim()),
    changeNotes: obj.changeNotes.map((t) => t.trim()),
  };
}

/**
 * 提取并解析改写模型返回的 JSON 结构（兼容 ```json 代码块包裹）。
 * @param {string} rawContent
 * @returns {{fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[]}}
 */
export function parseRewriteJsonResponse(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent.trim()) {
    throw new AiClientError('PARSE_ERROR', '空响应内容');
  }
  let candidate = rawContent.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(candidate);
  if (fenced) {
    candidate = fenced[1].trim();
  }
  let obj;
  try {
    obj = JSON.parse(candidate);
  } catch {
    throw new AiClientError('PARSE_ERROR', 'JSON 解析失败');
  }
  return validateRewriteResult(obj);
}

/**
 * 将后端改写代理的 HTTP 错误映射为中文错误分类。
 * @param {number} status
 * @param {string} [bodyText='']
 * @returns {AiClientError}
 */
export function classifyRewriteHttpError(status, bodyText = '') {
  if (status === 402) return new AiClientError('ENTITLEMENT_REQUIRED', `HTTP ${status}`);
  if (status === 422) return new AiClientError('AI_VERIFY_FAILED', `HTTP ${status}`);
  if (status === 429) return new AiClientError('RATE_LIMITED', `HTTP ${status}`);
  if (status === 504) return new AiClientError('AI_TIMEOUT', `HTTP ${status}`);
  if (status === 401 || status === 403) return new AiClientError('AUTH_INVALID', `HTTP ${status}`);
  const lower = String(bodyText || '').toLowerCase();
  if (lower.includes('entitlement') || lower.includes('402')) {
    return new AiClientError('ENTITLEMENT_REQUIRED', `HTTP ${status}`);
  }
  return new AiClientError('CORS_OR_NETWORK', `HTTP ${status}`);
}

/**
 * 经后端 AI 改写代理请求付费改写（T4；服务端在 T9 落地，本轮只做客户端调用层）。
 * 成功时返回改写结果 + 客户端二次核验报告（服务端核验为准，客户端核验仅作展示
 * 警示，不抛错）；失败时按后端错误码映射中文分类，额度是否扣减以后端为准。
 * @param {{
 *   backendBaseUrl: string,
 *   deviceId: string,
 *   deviceToken: string,
 *   platform: import('../types.js').Platform,
 *   contentHash: string,
 *   sanitizedPayload: Record<string, any>,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<{fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[], remainingCredits: number|null, verified: boolean, verification: ReturnType<typeof verifyRewriteOutput>}>}
 */
export async function requestRewriteViaProxy(params) {
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const baseUrl = String(params.backendBaseUrl || '').replace(/\/+$/, '');
  const timeoutMs = params.timeoutMs ?? REWRITE_TIMEOUT_MS;

  return runWithCancellableTimeout(timeoutMs, params.signal, async (signal) => {
    const resp = await fetchFn(`${baseUrl}/api/ai/rewrite`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': params.deviceId,
        'X-Device-Token': params.deviceToken,
      },
      body: JSON.stringify({
        platform: params.platform,
        contentHash: params.contentHash,
        sanitizedPayload: params.sanitizedPayload,
      }),
      signal,
    });

    if (!resp.ok) {
      let errText = '';
      try {
        errText = await resp.text();
      } catch (readErr) {
        if (signal.aborted) throw readErr;
      }
      throw classifyRewriteHttpError(resp.status, errText);
    }

    let bodyJson;
    try {
      bodyJson = await resp.json();
    } catch (readErr) {
      if (signal.aborted) throw readErr;
      throw new AiClientError('PARSE_ERROR', '响应体非 JSON');
    }

    const rewrite = validateRewriteResult(bodyJson);
    const verification = verifyRewriteOutput(rewrite, params.sanitizedPayload, params.platform);
    return {
      ...rewrite,
      remainingCredits: typeof bodyJson.remainingCredits === 'number' ? bodyJson.remainingCredits : null,
      verified: bodyJson.verified !== false,
      verification,
    };
  }).catch((err) => {
    if (err instanceof AiClientError) {
      // 超时守卫统一抛 TIMEOUT；改写链路按 04 §6 文案转为 AI_TIMEOUT（付费次数未扣减）。
      if (err.code === 'TIMEOUT') throw new AiClientError('AI_TIMEOUT', err.detail);
      throw err;
    }
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') throw err;
    throw new AiClientError('CORS_OR_NETWORK', err instanceof Error ? err.message : String(err));
  });
}

/**
 * 构造标准 AbortError（兼容不同运行时）。
 * @param {string} [message='已取消请求']
 * @returns {Error}
 */
function createAbortError(message = '已取消请求') {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * 统一的可取消超时控制器：
 * - 同时驱动 AbortController.abort() 与 Promise.race 硬超时守卫；
 * - 无论挂起发生在建连、响应头还是读取响应体（resp.json()/resp.text()），
 *   到达 timeoutMs 均必中止并抛出 AiClientError('TIMEOUT')；
 * - 外部取消信号触发后立即中止并抛出 AbortError，绝不误判为其他错误或迟到回写。
 *
 * @template T
 * @param {number} timeoutMs
 * @param {AbortSignal|undefined} externalSignal
 * @param {(signal: AbortSignal) => Promise<T>} workFn
 * @returns {Promise<T>}
 */
async function runWithCancellableTimeout(timeoutMs, externalSignal, workFn) {
  if (externalSignal?.aborted) {
    throw createAbortError();
  }

  const controller = new AbortController();
  let timedOut = false;
  let abortedByUser = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  /** @type {(() => void)|null} */
  let onExternalAbort = null;

  /** @type {Promise<never>} */
  const guardPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new AiClientError('TIMEOUT', 'timeout'));
    }, timeoutMs);

    if (externalSignal) {
      onExternalAbort = () => {
        abortedByUser = true;
        controller.abort();
        reject(createAbortError());
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  });

  const workPromise = Promise.resolve().then(() => workFn(controller.signal));
  // 防止 guardPromise 先行 reject 后，迟到 reject 的 workPromise 产生未捕获异常
  workPromise.catch(() => {});

  try {
    const result = await Promise.race([workPromise, guardPromise]);
    if (abortedByUser || externalSignal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new AiClientError('TIMEOUT', 'timeout');
    }
    return result;
  } catch (err) {
    if (abortedByUser || externalSignal?.aborted) {
      throw createAbortError();
    }
    if (timedOut) {
      throw new AiClientError('TIMEOUT', 'timeout');
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 发起 BYOK 浏览器直连实时 AI 诊断，并执行确定性数字核验。
 * 同时支持内置服务商与自定义 HTTPS 服务商。
 * @param {{
 *   provider?: import('./providers.js').AiProviderConfig,
 *   providerId?: string,
 *   customProviders?: import('../types.js').CustomAiProvider[],
 *   model?: string,
 *   apiKey: string,
 *   metrics: import('../types.js').BatchMetrics,
 *   diagnosis: import('../types.js').DiagnosisResult,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<import('../types.js').AiDiagnosisResult>}
 */
export async function requestLiveAiDiagnosis(params) {
  const provider =
    params.provider || getProviderById(params.providerId || 'deepseek', params.customProviders || []);
  const model = (params.model || provider.defaultModel).trim();
  const apiKey = (params.apiKey || '').trim();
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  if (!apiKey) {
    throw new AiClientError('AUTH_INVALID', '未提供 API Key');
  }

  const payload = buildSanitizedAiPayload(params.metrics, params.diagnosis);
  const messages = buildAiMessages(payload);
  const timeoutMs = params.timeoutMs ?? AI_TIMEOUT_MS;

  try {
    return await runWithCancellableTimeout(timeoutMs, params.signal, async (signal) => {
      const resp = await fetchFn(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          messages,
        }),
        signal,
      });

      if (!resp.ok) {
        let errText = '';
        try {
          errText = await resp.text();
        } catch (readErr) {
          if (signal.aborted) throw readErr;
        }
        throw classifyHttpError(resp.status, errText);
      }

      let bodyJson;
      try {
        bodyJson = await resp.json();
      } catch (readErr) {
        if (signal.aborted) throw readErr;
        throw new AiClientError('PARSE_ERROR', '响应体非 JSON');
      }

      const content = bodyJson?.choices?.[0]?.message?.content;
      const structured = parseAiJsonResponse(content);
      const verification = verifyAiOutputNumbers(structured, payload);

      return {
        mode: 'live_byok',
        providerId: provider.id,
        providerName: provider.name,
        model,
        generatedAtUtcMs: Date.now(),
        disclaimer: `【实时 AI 诊断：由 ${provider.name}（${model}）生成；已对文内引用数字与信源出处做确定性核验】`,
        overallInsight: structured.overallInsight,
        commentReinterpretation: structured.commentReinterpretation,
        rewriteSuggestions: structured.rewriteSuggestions,
        verification,
        fallbackNotice: null,
      };
    });
  } catch (err) {
    if (err instanceof AiClientError) {
      throw err;
    }
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') {
      throw err;
    }
    throw new AiClientError('CORS_OR_NETWORK', err instanceof Error ? err.message : String(err));
  }
}

/**
 * R1：内置示例报告的“重新生成 AI 诊断”——尝试实时调用，
 * 若未配置 Key、请求超时或触发任意 6 类错误，则自动回退到预生成示例诊断并返回明确回退原因说明。
 * 确定性报告永远不被 AI 阻塞。
 *
 * @param {{
 *   provider?: import('./providers.js').AiProviderConfig,
 *   providerId?: string,
 *   customProviders?: import('../types.js').CustomAiProvider[],
 *   model?: string,
 *   apiKey: string,
 *   metrics: import('../types.js').BatchMetrics,
 *   diagnosis: import('../types.js').DiagnosisResult,
 *   fallbackDiagnosis: import('../types.js').AiDiagnosisResult,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<{
 *   result: import('../types.js').AiDiagnosisResult,
 *   usedFallback: boolean,
 *   fallbackReasonCode: AiErrorCode | 'NO_API_KEY' | null,
 *   fallbackReasonText: string | null,
 *   fallbackNotice: string | null
 * }>}
 */
export async function generateSampleAiWithFallback(params) {
  const provider =
    params.provider || getProviderById(params.providerId || 'deepseek', params.customProviders || []);
  const trimmedKey = String(params.apiKey || '').trim();

  if (!trimmedKey) {
    const fallbackReasonText = '未配置 Key';
    const fallbackNotice = `未配置 Key（当前服务商：${provider.name}），无法发起实时 AI 生成，已自动回退展示预先生成的示例 AI 诊断。`;
    return {
      result: {
        ...params.fallbackDiagnosis,
        fallbackNotice,
      },
      usedFallback: true,
      fallbackReasonCode: 'NO_API_KEY',
      fallbackReasonText,
      fallbackNotice,
    };
  }

  try {
    const liveResult = await requestLiveAiDiagnosis({
      provider,
      model: params.model,
      apiKey: trimmedKey,
      metrics: params.metrics,
      diagnosis: params.diagnosis,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
      timeoutMs: params.timeoutMs,
    });
    return {
      result: liveResult,
      usedFallback: false,
      fallbackReasonCode: null,
      fallbackReasonText: null,
      fallbackNotice: null,
    };
  } catch (err) {
    // 用户主动取消请求时向上抛出 AbortError，由界面保留当前展示并提示已取消
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') {
      throw err;
    }

    const aiErr =
      err instanceof AiClientError
        ? err
        : new AiClientError('CORS_OR_NETWORK', err instanceof Error ? err.message : String(err));
    const shortLabel = AI_ERROR_SHORT_LABELS[aiErr.code];
    const fallbackReasonText = `${shortLabel}：${aiErr.message}`;
    const fallbackNotice = `实时 AI 生成失败（${shortLabel}：${aiErr.message}），已自动回退展示预先生成的示例 AI 诊断。`;

    return {
      result: {
        ...params.fallbackDiagnosis,
        fallbackNotice,
      },
      usedFallback: true,
      fallbackReasonCode: aiErr.code,
      fallbackReasonText,
      fallbackNotice,
    };
  }
}

const MODELS_UNSUPPORTED_STATUSES = new Set([400, 404, 405, 422, 501]);

/**
 * R4：服务商轻量连通性测试。
 * 优先请求 `GET {baseUrl}/models`；若服务商不支持 `/models`（如 404/405/501/400/422 或非 JSON 响应），
 * 自动回退为 `POST {baseUrl}/chat/completions`（`max_tokens: 1`）。
 * 成功时报告毫秒级耗时；失败时映射到既有 6 类中文错误分类。
 *
 * @param {{
 *   provider?: import('./providers.js').AiProviderConfig,
 *   providerId?: string,
 *   customProviders?: import('../types.js').CustomAiProvider[],
 *   model?: string,
 *   apiKey: string,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   nowFn?: () => number
 * }} params
 * @returns {Promise<import('../types.js').ProviderConnectivityResult>}
 */
export async function testProviderConnectivity(params) {
  const provider =
    params.provider || getProviderById(params.providerId || 'deepseek', params.customProviders || []);
  const model = (params.model || provider.defaultModel).trim();
  const apiKey = String(params.apiKey || '').trim();
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  const nowFn = params.nowFn ?? (() => Date.now());
  const startedAt = nowFn();

  if (!apiKey) {
    return {
      ok: false,
      method: 'none',
      latencyMs: 0,
      testedAtUtcMs: Date.now(),
      errorCode: 'AUTH_INVALID',
      message: `未配置 API Key：${AI_ERROR_MESSAGES.AUTH_INVALID}`,
    };
  }

  const timeoutMs = params.timeoutMs ?? CONNECTIVITY_TIMEOUT_MS;

  /** @param {'models'|'chat_fallback'} method @param {AiClientError} aiErr */
  const makeFail = (method, aiErr) => ({
    ok: false,
    method,
    latencyMs: Math.max(0, Math.round(nowFn() - startedAt)),
    testedAtUtcMs: Date.now(),
    errorCode: aiErr.code,
    message: aiErr.message,
  });

  /** @type {'models'|'chat_fallback'} */
  let currentMethod = 'models';

  try {
    return await runWithCancellableTimeout(timeoutMs, params.signal, async (signal) => {
      // 1. 优先尝试 GET {baseUrl}/models
      const modelsResp = await fetchFn(`${provider.baseUrl}/models`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal,
      });

      if (modelsResp.ok) {
        let jsonOk = false;
        try {
          const data = await modelsResp.json();
          jsonOk = Boolean(data && typeof data === 'object');
        } catch (readErr) {
          if (signal.aborted) throw readErr;
          jsonOk = false;
        }
        if (jsonOk) {
          const latencyMs = Math.max(0, Math.round(nowFn() - startedAt));
          return {
            ok: true,
            method: 'models',
            latencyMs,
            testedAtUtcMs: Date.now(),
            errorCode: null,
            message: `连通性验证通过（GET /models，耗时 ${latencyMs} ms）`,
          };
        }
        // 200 但返回非 JSON（如反代 HTML 页），回退到 chat/completions 验证
      } else {
        let errText = '';
        try {
          errText = await modelsResp.text();
        } catch (readErr) {
          if (signal.aborted) throw readErr;
        }
        // 若为明确鉴权失败或额度耗尽，无需回退直接返回分类错误
        if (!MODELS_UNSUPPORTED_STATUSES.has(modelsResp.status)) {
          return makeFail('models', classifyHttpError(modelsResp.status, errText));
        }
        // 若 400 响应体明确为 quota 耗尽，也不必回退
        const lowerErr = errText.toLowerCase();
        if (lowerErr.includes('insufficient_quota') || lowerErr.includes('quota')) {
          return makeFail('models', new AiClientError('QUOTA_EXCEEDED', `HTTP ${modelsResp.status}`));
        }
      }

      // 2. 回退：最小化 POST {baseUrl}/chat/completions (max_tokens=1)
      currentMethod = 'chat_fallback';
      const chatResp = await fetchFn(`${provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          temperature: 0,
          messages: [{ role: 'user', content: 'ping' }],
        }),
        signal,
      });

      if (!chatResp.ok) {
        let errText = '';
        try {
          errText = await chatResp.text();
        } catch (readErr) {
          if (signal.aborted) throw readErr;
        }
        return makeFail('chat_fallback', classifyHttpError(chatResp.status, errText));
      }

      let chatJson;
      try {
        chatJson = await chatResp.json();
      } catch (readErr) {
        if (signal.aborted) throw readErr;
        return makeFail('chat_fallback', new AiClientError('PARSE_ERROR', '响应体非 JSON'));
      }

      if (!chatJson || !Array.isArray(chatJson.choices)) {
        return makeFail('chat_fallback', new AiClientError('PARSE_ERROR', '缺少 choices 字段'));
      }

      const latencyMs = Math.max(0, Math.round(nowFn() - startedAt));
      return {
        ok: true,
        method: 'chat_fallback',
        latencyMs,
        testedAtUtcMs: Date.now(),
        errorCode: null,
        message: `连通性验证通过（chat/completions 轻量回退，耗时 ${latencyMs} ms）`,
      };
    });
  } catch (err) {
    if (err instanceof AiClientError) {
      return makeFail(currentMethod, err);
    }
    if (err && typeof err === 'object' && /** @type {any} */ (err).name === 'AbortError') {
      throw err;
    }
    return makeFail(
      currentMethod,
      new AiClientError('CORS_OR_NETWORK', err instanceof Error ? err.message : String(err)),
    );
  }
}
