// @ts-check
/**
 * rewriteHandler 单元测试（node:test；临时 SQLite + mock fetch，不联网）。
 * 覆盖：入参校验 400、无权益 402、单次解锁免费放行不扣次、次卡扣次成功、
 * AI 超时(504)/核验失败(422)/日 Token 熔断(429)退还预扣额度并记审计、设备并发锁 429。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { createTrialCode, redeemCode } from '../src/pay/codeService.js';
import { getCredits, refundCredit } from '../src/entitlement/service.js';
import { getLedgerDay, recordTokenUsage } from '../src/ai/proxyService.js';
import { handleRewrite } from '../src/ai/rewriteHandler.js';
import { HttpError } from '../src/pay/errors.js';
import { unwrapDraftTag } from '../../src/ai/prompt.js';

const DEVICE_ID = '11111111-2222-4333-8444-555555555555';
const HASH = 'c'.repeat(64);

const MOCK_PROXY_CFG = {
  baseUrl: 'https://mock-relay.local/v1',
  apiKey: 'mock-key',
  model: 'deepseek-test',
  tokenDailyLimit: 300_000,
  timeoutMs: 2_000,
};

function makePayload() {
  return {
    platform: 'zhihu',
    mode: 'rewrite',
    contentHash: HASH,
    diagnosis: {
      score: 68,
      tier: 'good',
      coreIssues: ['开头铺垫太长'],
    },
    draftSummary: {
      title: '如何提升知乎回答收藏率到 12%',
      opening3Lines: ['先说结论，收藏率 12% 靠结构化清单'],
      outline: ['先给结论', '展开论据', '补充自查表'],
      lengthChars: 510,
    },
    commentsSample: [],
  };
}

function makeValidZhihuRewrite() {
  return {
    fullRewrite:
      '先说结论：想把回答的收藏率提到 12%，最有效的方法不是堆字数，而是把结构改成「前三行亮结论 + 分层论据 + 可直接照抄的自查表」。' +
      '本次草稿诊断得分 68 分，原文共 510 字，主要卡在开头铺垫太长。下面按知乎读者的阅读习惯重排全文：' +
      '第一，前三行直接给出可验证的判断，让滑到问题标题的读者立刻知道这篇回答值不值得继续读；' +
      '第二，论据分段展开，每段先放小结论再补案例，涉及外部数据时若暂缺来源直接标注「请补充真实出处」，避免在评论区被质疑；' +
      '第三，文末附一份精简自查表，读者能直接收藏备用，从而带动收藏和赞同一起提升。编辑原回答后即可直接发布。',
    titleMatrix: [
      '如何提升知乎回答收藏率到 12%？核心靠三段式结构',
      '收藏率做到 12% 的回答长什么样？拆解开篇与清单写法',
      '从 68 分改到高收藏：知乎回答结构化改写实操',
    ],
    coverPrompts: [
      '首图：白底深蓝字标题卡片，突出「收藏率 12%」与三段式结构图',
      '首图：极简清单对比图，左侧标「铺垫过长」，右侧标「先给结论」',
    ],
    changeNotes: ['删去开头冗余铺垫改为前三行亮结论', '补充信源占位提示降低评论质疑风险'],
  };
}

function makeOpenAiResp(content, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return {
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 400, completion_tokens: 250 },
      };
    },
    async text() {
      return String(content);
    },
  };
}

function seedUnlock(db, deviceId, contentHash, revoked = 0) {
  const now = Date.now();
  const orderNo = `ORD_${Math.random().toString(36).slice(2, 8)}`;
  db.prepare(
    `INSERT INTO orders (order_no, out_trade_no, device_id, sku_id, content_hash, amount_fen, status, created_at, expire_at)
     VALUES (?, ?, ?, 'SINGLE_290', ?, 290, 'FULFILLED', ?, ?)`,
  ).run(orderNo, `OUT_${orderNo}`, deviceId, contentHash, now, now + 60_000);
  db.prepare(
    'INSERT INTO unlocks (device_id, content_hash, order_no, revoked, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(deviceId, contentHash, orderNo, revoked, now);
}

describe('rewriteHandler', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;
  /** @type {Set<string>} */ let lockSet;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t9-rw-'));
    db = openDatabase(dir);
    lockSet = new Set();
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('入参校验：非法 platform / 空 contentHash / 非普通对象 sanitizedPayload 返回 400', async () => {
    await assert.rejects(
      handleRewrite(db, { deviceId: DEVICE_ID, platform: 'weibo', contentHash: HASH, sanitizedPayload: {} }, { lockSet }),
      (e) => e instanceof HttpError && e.status === 400,
    );
    await assert.rejects(
      handleRewrite(db, { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: '   ', sanitizedPayload: {} }, { lockSet }),
      (e) => e instanceof HttpError && e.status === 400,
    );
    for (const badPayload of [null, undefined, 'str', 123, [1, 2]]) {
      await assert.rejects(
        handleRewrite(db, { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: badPayload }, { lockSet }),
        (e) => e instanceof HttpError && e.status === 400,
      );
    }
  });

  it('无权益（0 余量且未解锁，或解锁已撤销）返回 402 ENTITLEMENT_REQUIRED', async () => {
    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        { lockSet, proxyOptions: MOCK_PROXY_CFG },
      ),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'ENTITLEMENT_REQUIRED',
    );

    // 已撤销（revoked=1）同样返回 402
    seedUnlock(db, DEVICE_ID, HASH, 1);
    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        { lockSet, proxyOptions: MOCK_PROXY_CFG },
      ),
      (e) => e instanceof HttpError && e.status === 402 && e.code === 'ENTITLEMENT_REQUIRED',
    );
  });

  it('单次已解锁（revoked=0）免费放行不扣次卡余量，并写 ai_call 审计', async () => {
    seedUnlock(db, DEVICE_ID, HASH, 0);
    refundCredit(db, DEVICE_ID, 3);
    const expected = makeValidZhihuRewrite();
    const mockFetch = async () => makeOpenAiResp(JSON.stringify(expected));

    const res = await handleRewrite(
      db,
      { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
      { lockSet, proxyOptions: { ...MOCK_PROXY_CFG, fetchImpl: /** @type {any} */ (mockFetch) } },
    );

    assert.equal(res.verified, true);
    assert.equal(res.remainingCredits, 3);
    assert.equal(getCredits(db, DEVICE_ID), 3);
    assert.equal(res.fullRewrite, expected.fullRewrite);
    assert.deepEqual(res.titleMatrix, expected.titleMatrix);
    assert.deepEqual(res.coverPrompts, expected.coverPrompts);
    assert.deepEqual(res.changeNotes, expected.changeNotes);

    const auditRow = db.prepare("SELECT * FROM audit_log WHERE event = 'ai_call'").get();
    assert.ok(auditRow);
    assert.equal(JSON.parse(auditRow.detail).unlocked, true);
  });

  it('次卡改写成功：预扣并确认扣减 1 次，返回剩余额度', async () => {
    const code = createTrialCode(db);
    redeemCode(db, { deviceId: DEVICE_ID, code });
    assert.equal(getCredits(db, DEVICE_ID), 1);

    const expected = makeValidZhihuRewrite();
    const mockFetch = async () => makeOpenAiResp(JSON.stringify(expected));

    const res = await handleRewrite(
      db,
      { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
      { lockSet, proxyOptions: { ...MOCK_PROXY_CFG, fetchImpl: /** @type {any} */ (mockFetch) } },
    );

    assert.equal(res.verified, true);
    assert.equal(res.remainingCredits, 0);
    assert.equal(getCredits(db, DEVICE_ID), 0);
  });

  it('改写失败（AI 超时 504）：退还预扣额度并记 credit_refunded 审计', async () => {
    refundCredit(db, DEVICE_ID, 2);
    const mockFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });

    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        {
          lockSet,
          proxyOptions: { ...MOCK_PROXY_CFG, timeoutMs: 30, fetchImpl: /** @type {any} */ (mockFetch) },
        },
      ),
      (e) => e instanceof HttpError && e.status === 504 && e.code === 'AI_TIMEOUT',
    );

    // 预扣的 1 次已退还，余量仍为 2
    assert.equal(getCredits(db, DEVICE_ID), 2);
    const refundAudit = db.prepare("SELECT * FROM audit_log WHERE event = 'credit_refunded'").get();
    assert.ok(refundAudit);
    assert.equal(JSON.parse(refundAudit.detail).reason, 'AI_TIMEOUT');
  });

  it('改写失败（核验失败 422）：退还预扣额度并记 credit_refunded 与 ai_verify_failed 审计', async () => {
    refundCredit(db, DEVICE_ID, 2);
    const bad = {
      ...makeValidZhihuRewrite(),
      // 知乎改写混入小红书禁忌词「笔记」「封面」「点赞」且编造数字
      fullRewrite: makeValidZhihuRewrite().fullRewrite + ' 小红书笔记封面点赞暴涨 77777%。',
    };
    const mockFetch = async () => makeOpenAiResp(JSON.stringify(bad));

    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        { lockSet, proxyOptions: { ...MOCK_PROXY_CFG, fetchImpl: /** @type {any} */ (mockFetch) } },
      ),
      (e) => e instanceof HttpError && e.status === 422 && e.code === 'AI_VERIFY_FAILED',
    );

    assert.equal(getCredits(db, DEVICE_ID), 2);
    const refundAudit = db.prepare("SELECT * FROM audit_log WHERE event = 'credit_refunded'").get();
    const verifyAudit = db.prepare("SELECT * FROM audit_log WHERE event = 'ai_verify_failed'").get();
    assert.ok(refundAudit);
    assert.ok(verifyAudit);
    assert.equal(JSON.parse(refundAudit.detail).reason, 'AI_VERIFY_FAILED');
    assert.ok(JSON.parse(verifyAudit.detail).summary.termViolationCount > 0);
  });

  it('每日 Token 熔断（429 RATE_LIMITED）：退还预扣额度，不扣次', async () => {
    const fixedNow = Date.UTC(2026, 11, 2, 12, 0, 0);
    recordTokenUsage(db, getLedgerDay(fixedNow), 300_000, 0, fixedNow);
    refundCredit(db, DEVICE_ID, 2);

    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        {
          lockSet,
          proxyOptions: { ...MOCK_PROXY_CFG, nowFn: () => fixedNow },
        },
      ),
      (e) => e instanceof HttpError && e.status === 429 && e.code === 'RATE_LIMITED',
    );

    assert.equal(getCredits(db, DEVICE_ID), 2);
    const refundAudit = db.prepare("SELECT * FROM audit_log WHERE event = 'credit_refunded'").get();
    assert.ok(refundAudit);
    assert.equal(JSON.parse(refundAudit.detail).reason, 'RATE_LIMITED');
  });

  it('同一设备并发改写：第二个请求立即抛 429 RATE_LIMITED，不重复扣次', async () => {
    refundCredit(db, DEVICE_ID, 2);
    /** @type {() => void} */
    let releaseFirst = () => {};
    const firstGate = new Promise((resolve) => {
      releaseFirst = () => resolve(undefined);
    });

    const expected = makeValidZhihuRewrite();
    const slowFetch = async () => {
      await firstGate;
      return makeOpenAiResp(JSON.stringify(expected));
    };

    const p1 = handleRewrite(
      db,
      { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
      { lockSet, proxyOptions: { ...MOCK_PROXY_CFG, fetchImpl: /** @type {any} */ (slowFetch) } },
    );

    // 等待 p1 拿到锁并进入 fetch
    await new Promise((r) => setTimeout(r, 15));

    // 同设备并发第二个请求被锁拦截（429）
    await assert.rejects(
      handleRewrite(
        db,
        { deviceId: DEVICE_ID, platform: 'zhihu', contentHash: HASH, sanitizedPayload: makePayload() },
        { lockSet, proxyOptions: { ...MOCK_PROXY_CFG, fetchImpl: /** @type {any} */ (slowFetch) } },
      ),
      (e) => e instanceof HttpError && e.status === 429 && e.code === 'RATE_LIMITED',
    );

    // 放行第一个请求
    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.verified, true);
    assert.equal(r1.remainingCredits, 1);
    // 只扣了 1 次，没有因并发被多扣
    assert.equal(getCredits(db, DEVICE_ID), 1);
  });

  it('入参校验：maskedOriginalText 非字符串时返回 400 INVALID_PAYLOAD', async () => {
    for (const badField of [123, null, ['abc'], { text: 'x' }]) {
      await assert.rejects(
        handleRewrite(
          db,
          {
            deviceId: DEVICE_ID,
            platform: 'zhihu',
            contentHash: HASH,
            sanitizedPayload: { ...makePayload(), maskedOriginalText: badField },
          },
          { lockSet },
        ),
        (e) => e instanceof HttpError && e.status === 400 && e.code === 'INVALID_PAYLOAD',
      );
    }
  });

  it('服务端兜底截断：超长 maskedOriginalText（>4500 字）被重新截断至 ≤4500 并写回 isTruncated=true', async () => {
    seedUnlock(db, DEVICE_ID, HASH, 0);
    const headParas = Array.from({ length: 12 }, (_, i) => `开头段落${i + 1}：` + '背景铺垫内容过长需要精简。'.repeat(10));
    const filler = Array.from({ length: 24 }, (_, i) => `过渡段落${i + 1}：` + '常规说明与日常案例补充描述。'.repeat(10));
    const issuePara = '关键问题段：这里开头铺垫太长且缺少收藏率 12% 的结构化清单总结。';
    const tailParas = Array.from({ length: 8 }, (_, i) => `结尾段落${i + 1}：` + '文末回顾与行动建议总结。'.repeat(10));
    const oversizedInner = [...headParas, ...filler, issuePara, ...filler, ...tailParas].join('\n');
    assert.ok([...oversizedInner].length > 4500);

    /** @type {any} */
    let receivedPayload = null;
    const mockProxyFn = async (_db, { sanitizedPayload }) => {
      receivedPayload = sanitizedPayload;
      return {
        rewrite: makeValidZhihuRewrite(),
        verified: /** @type {const} */ (true),
        attempts: 1,
        usage: { promptTokens: 500, completionTokens: 250 },
      };
    };

    const res = await handleRewrite(
      db,
      {
        deviceId: DEVICE_ID,
        platform: 'zhihu',
        contentHash: HASH,
        sanitizedPayload: {
          ...makePayload(),
          maskedOriginalText: `<draft>\n${oversizedInner}\n</draft>`,
          isTruncated: false,
        },
      },
      { lockSet, proxyFn: mockProxyFn },
    );

    assert.equal(res.verified, true);
    assert.ok(receivedPayload);
    assert.equal(receivedPayload.isTruncated, true);
    assert.ok(receivedPayload.maskedOriginalText.startsWith('<draft>\n'));
    assert.ok(receivedPayload.maskedOriginalText.endsWith('\n</draft>'));
    const truncatedInner = unwrapDraftTag(receivedPayload.maskedOriginalText);
    assert.ok([...truncatedInner].length <= 4500);
    assert.ok(truncatedInner.includes('\n[略]\n'));
    assert.ok(truncatedInner.includes('关键问题段：这里开头铺垫太长'));
  });
});
