// @ts-check
/**
 * proxyService 单元测试（node:test；注入 mock fetch，不联网、不调真实中继）。
 * 覆盖：正常改写（含 ```json 代码块包裹）、核验失败自动重试 1 次、仍失败 422、
 * 超时与上游 5xx/429 抛 504、每日 Token 累加与熔断 429、未配置 503。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import {
  requestAiRewrite,
  getDailyTokenUsage,
  getLedgerDay,
  recordTokenUsage,
  RETRY_CORRECTION_MESSAGE,
} from '../src/ai/proxyService.js';
import { HttpError } from '../src/pay/errors.js';

const MOCK_CONFIG = {
  baseUrl: 'https://mock-relay.local/v1',
  apiKey: 'mock-key',
  model: 'deepseek-test',
  tokenDailyLimit: 300_000,
  timeoutMs: 2_000,
};

/** 构造可通过 verifyRewriteOutput 的脱敏载荷（小红书草稿）。 */
function makeXhsPayload() {
  return {
    platform: 'xhs',
    mode: 'rewrite',
    contentHash: 'f'.repeat(64),
    diagnosis: {
      score: 62,
      tier: 'average',
      coreIssues: ['标题超过 20 字', '开头缺少钩子'],
    },
    draftSummary: {
      title: '打工人一周减脂餐花了 100 块',
      opening3Lines: ['今天分享一周减脂餐', '一共花了 100 块'],
      outline: ['买菜清单', '做法步骤', '省钱技巧'],
      lengthChars: 420,
    },
    commentsSample: [],
  };
}

/** 构造一条合法的小红书改写 JSON（长度 200–3000 字，所有数字均在 payload 中，无串台词）。 */
function makeValidXhsRewrite() {
  return {
    fullRewrite:
      '打工人一周减脂餐花了 100 块，真的能吃饱还不重样！先说结论：本次草稿诊断 62 分，正文 420 字，把开头改成先给结果，再按买菜清单、做法步骤、省钱技巧分段展开，整体节奏立刻清楚很多。' +
      '第一段先把目标人群和痛点亮出来：每天下班累到不想开火，外卖又贵又油，但其实提前规划好买菜清单，一周食材控制在 100 块以内完全可行。' +
      '第二段直接给做法步骤：周末花一点时间集中备菜，主食、蛋白质和蔬菜分盒装好，工作日下锅复热就能吃，既省时间又不容易踩坑。' +
      '第三段补上省钱技巧：优先选当季常见食材，按顿分装减少浪费，避免囤太多吃不完的酱料。' +
      '结尾互动引导：你一周通勤吃饭大概花多少钱？欢迎在评论区聊聊，觉得实用记得点赞收藏这篇笔记，照着买菜不踩雷！',
    titleMatrix: [
      '打工人一周减脂餐花了 100 块，真能吃饱',
      '100 块搞定一周减脂餐｜打工人备菜清单',
      '省钱不踩雷：100 块一周减脂餐做法',
    ],
    coverPrompts: [
      '封面：暖光餐桌俯拍分装减脂餐盒，上方大字居中写「100 块吃一周」',
      '封面：干净白底清单卡片样式，左侧列出买菜清单，右侧突出大标题',
    ],
    changeNotes: ['开头改为结论先行并补齐痛点钩子', '按买菜与备菜步骤重构分段结构', '结尾增加提问与点赞收藏引导'],
  };
}

/** 构造模拟 OpenAI 兼容响应。 */
function makeOpenAiResponse(content, usage = { prompt_tokens: 500, completion_tokens: 300 }, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return {
        choices: [{ message: { role: 'assistant', content } }],
        usage,
      };
    },
    async text() {
      return typeof content === 'string' ? content : JSON.stringify(content);
    },
  };
}

describe('proxyService', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  const fixedNow = Date.UTC(2026, 11, 2, 12, 0, 0);
  const today = getLedgerDay(fixedNow);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t9-proxy-'));
    db = openDatabase(dir);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('正常调用中继：带正确请求头与参数、兼容 ```json 包裹，并写入 daily_token_ledger', async () => {
    const valid = makeValidXhsRewrite();
    /** @type {Array<{ url: string, init: any }>} */
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), init });
      const fenced = `\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``;
      return makeOpenAiResponse(fenced, { prompt_tokens: 1200, completion_tokens: 800 });
    };

    const res = await requestAiRewrite(
      db,
      { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
      { ...MOCK_CONFIG, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
    );

    assert.equal(res.verified, true);
    assert.equal(res.attempts, 1);
    assert.deepEqual(res.rewrite, valid);
    assert.deepEqual(res.usage, { promptTokens: 1200, completionTokens: 800 });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://mock-relay.local/v1/chat/completions');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer mock-key');
    const reqBody = JSON.parse(calls[0].init.body);
    assert.equal(reqBody.model, 'deepseek-test');
    assert.equal(reqBody.temperature, 0.7);
    assert.equal(reqBody.max_tokens, 8000);
    assert.equal(reqBody.messages.length, 2);

    const ledger = getDailyTokenUsage(db, today);
    assert.equal(ledger.tokensIn, 1200);
    assert.equal(ledger.tokensOut, 800);
    assert.equal(ledger.total, 2000);
  });

  it('首次核验失败（编造数字/串台词）自动重试 1 次并追加纠错消息，二次通过则成功', async () => {
    const bad = {
      ...makeValidXhsRewrite(),
      fullRewrite: makeValidXhsRewrite().fullRewrite + ' 编造数字 99887%，并且出现知乎回答和赞同。',
    };
    const good = makeValidXhsRewrite();
    /** @type {any[]} */
    const bodies = [];
    let n = 0;

    const mockFetch = async (_url, init) => {
      n += 1;
      bodies.push(JSON.parse(init.body));
      const content = n === 1 ? JSON.stringify(bad) : JSON.stringify(good);
      return makeOpenAiResponse(content, { prompt_tokens: 600, completion_tokens: 400 });
    };

    const res = await requestAiRewrite(
      db,
      { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
      { ...MOCK_CONFIG, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
    );

    assert.equal(n, 2);
    assert.equal(res.attempts, 2);
    assert.equal(res.verified, true);
    // 第 2 次请求末尾追加了纠错 user 消息
    assert.equal(bodies[1].messages.length, bodies[0].messages.length + 1);
    assert.deepEqual(bodies[1].messages.at(-1), {
      role: 'user',
      content: RETRY_CORRECTION_MESSAGE,
    });
    // 两次调用的 token 都累加进当日账本
    const ledger = getDailyTokenUsage(db, today);
    assert.equal(ledger.tokensIn, 1200);
    assert.equal(ledger.tokensOut, 800);
  });

  it('重试 1 次后仍核验失败：抛 422 AI_VERIFY_FAILED', async () => {
    const bad = {
      ...makeValidXhsRewrite(),
      fullRewrite: makeValidXhsRewrite().fullRewrite + ' 这里编造了 88888 元。',
    };
    let n = 0;
    const mockFetch = async () => {
      n += 1;
      return makeOpenAiResponse(JSON.stringify(bad), { prompt_tokens: 500, completion_tokens: 200 });
    };

    await assert.rejects(
      requestAiRewrite(
        db,
        { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
        { ...MOCK_CONFIG, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
      ),
      (e) => e instanceof HttpError && e.status === 422 && e.code === 'AI_VERIFY_FAILED',
    );
    assert.equal(n, 2);
    // 消耗的 token 依然记账
    assert.equal(getDailyTokenUsage(db, today).total, 1400);
  });

  it('请求超时（AbortController）：抛 504 AI_TIMEOUT 并中止 signal', async () => {
    let signalAborted = false;
    const mockFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          signalAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    await assert.rejects(
      requestAiRewrite(
        db,
        { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
        { ...MOCK_CONFIG, timeoutMs: 40, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
      ),
      (e) => e instanceof HttpError && e.status === 504 && e.code === 'AI_TIMEOUT',
    );
    assert.equal(signalAborted, true);
  });

  it('上游 5xx / 429：抛 504 AI_TIMEOUT，不重试也不切 fallback', async () => {
    for (const status of [500, 502, 503, 429]) {
      let calls = 0;
      const mockFetch = async () => {
        calls += 1;
        return makeOpenAiResponse('upstream error', undefined, status);
      };
      await assert.rejects(
        requestAiRewrite(
          db,
          { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
          { ...MOCK_CONFIG, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
        ),
        (e) => e instanceof HttpError && e.status === 504 && e.code === 'AI_TIMEOUT',
      );
      assert.equal(calls, 1);
    }
  });

  it('每日 Token 熔断：累计 ≥ tokenDailyLimit 时抛 429 RATE_LIMITED，不调上游', async () => {
    recordTokenUsage(db, today, 200_000, 100_000, fixedNow);
    let called = false;
    const mockFetch = async () => {
      called = true;
      return makeOpenAiResponse(JSON.stringify(makeValidXhsRewrite()));
    };

    await assert.rejects(
      requestAiRewrite(
        db,
        { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
        { ...MOCK_CONFIG, tokenDailyLimit: 300_000, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
      ),
      (e) => e instanceof HttpError && e.status === 429 && e.code === 'RATE_LIMITED',
    );
    assert.equal(called, false);
  });

  it('AI 密钥/模型仍为 PLACEHOLDER 占位：抛 503 NOT_CONFIGURED', async () => {
    await assert.rejects(
      requestAiRewrite(
        db,
        { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
        {
          baseUrl: 'https://mock-relay.local/v1',
          apiKey: 'PLACEHOLDER_AI_PRIMARY_API_KEY',
          model: 'deepseek-test',
        },
      ),
      (e) => e instanceof HttpError && e.status === 503 && e.code === 'NOT_CONFIGURED',
    );
  });

  it('改写输出泄露未脱敏隐私（手机号/邮箱）：重试后仍失败抛 422 且 verifySummary 含 piiLeakCount', async () => {
    const leaked = {
      ...makeValidXhsRewrite(),
      fullRewrite:
        makeValidXhsRewrite().fullRewrite + ' 欢迎联系 13800001234 或 leak@example.test 获取清单。',
    };
    const mockFetch = async () =>
      makeOpenAiResponse(JSON.stringify(leaked), { prompt_tokens: 400, completion_tokens: 200 });

    /** @type {any} */
    let caught = null;
    try {
      await requestAiRewrite(
        db,
        { platform: 'xhs', sanitizedPayload: makeXhsPayload() },
        { ...MOCK_CONFIG, fetchImpl: /** @type {any} */ (mockFetch), nowFn: () => fixedNow },
      );
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof HttpError);
    assert.equal(caught.status, 422);
    assert.equal(caught.code, 'AI_VERIFY_FAILED');
    assert.ok(caught.verifySummary);
    assert.equal(caught.verifySummary.piiLeakCount, 2);
  });
});
