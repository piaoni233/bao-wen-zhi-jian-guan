// @ts-check
/**
 * 服务端 AI 改写代理（T9；设计 04 §3.5/§6、05 §3、06 §3.6）。
 * - 只调用中继（config.aiPrimaryBaseUrl / aiPrimaryApiKey / aiPrimaryModel），OpenAI 兼容接口；
 *   中继内部已做多服务商 failover，此处不调用 fallback base URL，失败统一返回 504 AI_TIMEOUT。
 * - 复用 src/ai/prompt.js（buildRewriteMessages、REWRITE_MODEL_CONFIG）、
 *   src/ai/client.js（parseRewriteJsonResponse / validateRewriteResult）、
 *   src/ai/verifier.js（verifyRewriteOutput）。
 * - 85 秒 AbortController 硬超时；核验/解析失败静默重试 1 次；仍失败抛 422 AI_VERIFY_FAILED。
 * - 每日 Token 记账写入 daily_token_ledger，调用前达 config.tokenDailyLimit 熔断抛 429 RATE_LIMITED。
 * - 绝不打印 API Key、AI 请求体或用户原文。
 */
import { config, isConfigured } from '../config.js';
import { HttpError } from '../pay/errors.js';
import { buildRewriteMessages, REWRITE_MODEL_CONFIG } from '../../../src/ai/prompt.js';
import { parseRewriteJsonResponse } from '../../../src/ai/client.js';
import { verifyRewriteOutput } from '../../../src/ai/verifier.js';

/** 后端调用中继单次超时：85 秒（留 10 秒余量给前端 95 秒超时，见 04 §3.5）。 */
export const PROXY_TIMEOUT_MS = 85_000;

/** 核验或解析失败时追加的纠错提示词（自动重试 1 次）。 */
export const RETRY_CORRECTION_MESSAGE =
  '只使用输入 JSON 中的数字，不得编造；全文不得出现对方平台术语；只输出 JSON。';

/**
 * 获取 Token 日账日期键（YYYY-MM-DD，UTC）。
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function getLedgerDay(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * 查询当日累计 Token 消耗。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} day YYYY-MM-DD
 * @returns {{ day: string, tokensIn: number, tokensOut: number, total: number }}
 */
export function getDailyTokenUsage(db, day) {
  /** @type {Record<string, any>|undefined} */
  const row = db
    .prepare('SELECT tokens_in, tokens_out FROM daily_token_ledger WHERE day = ?')
    .get(day);
  const tokensIn = row ? Number(row.tokens_in) : 0;
  const tokensOut = row ? Number(row.tokens_out) : 0;
  return { day, tokensIn, tokensOut, total: tokensIn + tokensOut };
}

/**
 * 累加写入当日 Token 消耗（daily_token_ledger upsert）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} day YYYY-MM-DD
 * @param {number} promptTokens
 * @param {number} completionTokens
 * @param {number} [nowMs=Date.now()]
 */
export function recordTokenUsage(db, day, promptTokens, completionTokens, nowMs = Date.now()) {
  const safeIn = Math.max(0, Math.trunc(Number(promptTokens) || 0));
  const safeOut = Math.max(0, Math.trunc(Number(completionTokens) || 0));
  db.prepare(
    `INSERT INTO daily_token_ledger (day, tokens_in, tokens_out, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET
       tokens_in = tokens_in + excluded.tokens_in,
       tokens_out = tokens_out + excluded.tokens_out,
       updated_at = excluded.updated_at`,
  ).run(day, safeIn, safeOut, nowMs);
}

/**
 * 构造 AI 超时/上游不可用 504 错误。
 * @returns {HttpError}
 */
function makeTimeoutError() {
  return new HttpError(
    504,
    'AI_TIMEOUT',
    'AI 正在高峰排队，本次请求超时。你的免费诊断结果已保留（付费次数未扣减），请稍后一键重试。',
    true,
  );
}

/**
 * 带 AbortController + 硬超时守卫的单次 OpenAI 兼容 chat/completions 请求。
 * @param {{
 *   baseUrl: string,
 *   apiKey: string,
 *   model: string,
 *   messages: Array<{ role: 'system'|'user'|'assistant', content: string }>,
 *   timeoutMs: number,
 *   fetchImpl: typeof fetch,
 * }} params
 * @returns {Promise<{ rawContent: string, promptTokens: number, completionTokens: number }>}
 * @throws {HttpError} 504 AI_TIMEOUT
 */
async function callChatCompletion({ baseUrl, apiKey, model, messages, timeoutMs, fetchImpl }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(makeTimeoutError());
    }, timeoutMs);
  });

  const workPromise = (async () => {
    let resp;
    try {
      resp = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: REWRITE_MODEL_CONFIG.temperature,
          max_tokens: REWRITE_MODEL_CONFIG.maxTokens,
          messages,
        }),
        signal: controller.signal,
      });
    } catch {
      throw makeTimeoutError();
    }

    if (!resp.ok) {
      // 上游 5xx / 429 / 其它非 2xx 一律脱敏为 504 AI_TIMEOUT，不透传上游响应体，不切 fallback
      try {
        await resp.text();
      } catch {
        /* 忽略读取失败 */
      }
      throw makeTimeoutError();
    }

    /** @type {any} */
    let bodyJson;
    try {
      bodyJson = await resp.json();
    } catch {
      throw makeTimeoutError();
    }

    if (!bodyJson || !Array.isArray(bodyJson.choices) || bodyJson.choices.length === 0) {
      throw makeTimeoutError();
    }

    const rawContent = bodyJson.choices[0]?.message?.content;
    const promptTokens = Math.max(0, Math.trunc(Number(bodyJson?.usage?.prompt_tokens) || 0));
    const completionTokens = Math.max(0, Math.trunc(Number(bodyJson?.usage?.completion_tokens) || 0));

    return {
      rawContent: typeof rawContent === 'string' ? rawContent : '',
      promptTokens,
      completionTokens,
    };
  })();

  // 防止超时先触发后迟到的 workPromise 产生 unhandledRejection
  workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * 解析并核验单次模型输出。
 * @param {string} rawContent
 * @param {Record<string, any>} sanitizedPayload
 * @param {'zhihu'|'xhs'} platform
 * @returns {{
 *   ok: true,
 *   rewrite: { fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[] }
 * } | {
 *   ok: false,
 *   summary: {
 *     parseFailed: boolean,
 *     unverifiedNumberCount: number,
 *     unverifiedSourceCount: number,
 *     termViolationCount: number,
 *     lengthIssueCount: number,
 *     piiLeakCount: number,
 *   }
 * }}
 */
function parseAndVerify(rawContent, sanitizedPayload, platform) {
  let rewrite;
  try {
    rewrite = parseRewriteJsonResponse(rawContent);
  } catch {
    return {
      ok: false,
      summary: {
        parseFailed: true,
        unverifiedNumberCount: 0,
        unverifiedSourceCount: 0,
        termViolationCount: 0,
        lengthIssueCount: 0,
        piiLeakCount: 0,
      },
    };
  }

  const verification = verifyRewriteOutput(rewrite, sanitizedPayload, platform);
  if (!verification.ok) {
    return {
      ok: false,
      summary: {
        parseFailed: false,
        unverifiedNumberCount: verification.unverifiedNumbers.length,
        unverifiedSourceCount: verification.unverifiedSources.length,
        termViolationCount: verification.termViolations.length,
        lengthIssueCount: verification.lengthIssues.length,
        piiLeakCount: verification.piiLeaks.length,
      },
    };
  }

  return { ok: true, rewrite };
}

/**
 * @typedef {Object} ProxyServiceOptions
 * @property {string} [baseUrl]
 * @property {string} [apiKey]
 * @property {string} [model]
 * @property {number} [tokenDailyLimit]
 * @property {number} [timeoutMs]
 * @property {typeof fetch} [fetchImpl]
 * @property {() => number} [nowFn]
 */

/**
 * 调用中继生成改写并执行确定性核验（失败自动重试 1 次）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ platform: 'zhihu'|'xhs', sanitizedPayload: Record<string, any> }} input
 * @param {ProxyServiceOptions} [options={}]
 * @returns {Promise<{
 *   rewrite: { fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[] },
 *   verified: true,
 *   attempts: number,
 *   usage: { promptTokens: number, completionTokens: number },
 * }>}
 * @throws {HttpError} 503 NOT_CONFIGURED | 429 RATE_LIMITED | 504 AI_TIMEOUT | 422 AI_VERIFY_FAILED
 */
export async function requestAiRewrite(db, { platform, sanitizedPayload }, options = {}) {
  const baseUrl = options.baseUrl ?? config.aiPrimaryBaseUrl;
  const apiKey = options.apiKey ?? config.aiPrimaryApiKey;
  const model = options.model ?? config.aiPrimaryModel;
  const tokenDailyLimit =
    options.tokenDailyLimit !== undefined ? options.tokenDailyLimit : config.tokenDailyLimit;
  const timeoutMs = options.timeoutMs ?? PROXY_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowFn = options.nowFn ?? (() => Date.now());

  if (!isConfigured(baseUrl) || !isConfigured(apiKey) || !isConfigured(model)) {
    throw new HttpError(503, 'NOT_CONFIGURED', 'AI 服务尚未配置', false);
  }

  // 调用前检查当日 Token 熔断阈值
  const day = getLedgerDay(nowFn());
  const used = getDailyTokenUsage(db, day);
  if (used.total >= tokenDailyLimit) {
    throw new HttpError(
      429,
      'RATE_LIMITED',
      '今日 AI 额度已用完，请明天再试；已付费未消耗的次数保留。',
      false,
    );
  }

  const baseMessages = buildRewriteMessages(platform, sanitizedPayload);
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  /** @type {any} */
  let lastSummary = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const messages =
      attempt === 1
        ? baseMessages
        : [...baseMessages, { role: 'user', content: RETRY_CORRECTION_MESSAGE }];

    const completion = await callChatCompletion({
      baseUrl,
      apiKey,
      model,
      messages,
      timeoutMs,
      fetchImpl,
    });

    totalPromptTokens += completion.promptTokens;
    totalCompletionTokens += completion.completionTokens;
    recordTokenUsage(db, day, completion.promptTokens, completion.completionTokens, nowFn());

    const checked = parseAndVerify(completion.rawContent, sanitizedPayload, platform);
    if (checked.ok) {
      return {
        rewrite: checked.rewrite,
        verified: true,
        attempts: attempt,
        usage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
        },
      };
    }

    lastSummary = checked.summary;
  }

  const err = new HttpError(
    422,
    'AI_VERIFY_FAILED',
    '为保证数据准确，系统拦截了存在数值偏差的生成结果，本次未扣减额度，请点击重新生成。',
    true,
  );
  /** @type {any} */ (err).verifySummary = lastSummary;
  throw err;
}
