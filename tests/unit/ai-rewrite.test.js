// @ts-check
import { describe, it, expect } from 'vitest';
import { parseInputBlocks } from '../../src/core/parser.js';
import { computeBatchMetrics } from '../../src/core/calculator.js';
import { diagnoseBatch } from '../../src/core/diagnoser.js';
import { computeXhsNoteMetrics, evaluateXhsNote } from '../../src/xhs/noteReview.js';
import { checkXhsDraft } from '../../src/xhs/draftCheck.js';
import { ZHIHU_SAMPLE_TEXT, SAMPLE_AS_OF_UTC_MS } from '../../src/core/zhihu-sample.js';
import {
  XHS_SAMPLE_TEXT,
  XHS_SAMPLE_AS_OF_UTC_MS,
  XHS_DRAFT_SAMPLE_TEXT,
} from '../../src/core/xhs-sample.js';
import { parseDraftText } from '../../src/ui/workspace-view.js';
import {
  AI_REWRITE_SYSTEM_PROMPT,
  AI_REWRITE_SYSTEM_PROMPT_XHS,
  REWRITE_MODEL_CONFIG,
  buildSanitizedRewritePayload,
  buildRewriteMessages,
} from '../../src/ai/prompt.js';
import {
  findPlatformTermViolations,
  verifyRewriteOutput,
} from '../../src/ai/verifier.js';
import {
  AiClientError,
  REWRITE_TIMEOUT_MS,
  parseRewriteJsonResponse,
  validateRewriteResult,
  classifyRewriteHttpError,
  requestRewriteViaProxy,
} from '../../src/ai/client.js';
import goldenCases from '../fixtures/rewrite-golden.json';

const DEFAULT_SETTINGS = {
  ageThresholdDays: 7,
  smallSampleThreshold: 200,
  maskMentionHandles: true,
  aiProviderId: 'deepseek',
  aiModel: 'deepseek-chat',
  rememberApiKey: false,
};

/** @returns {{ zhihu: any, xhs: any, draft: any }} */
function buildGoldenPayloads() {
  const zhParsed = parseInputBlocks(ZHIHU_SAMPLE_TEXT);
  const zhMetrics = computeBatchMetrics(zhParsed.items, {
    asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
    settings: DEFAULT_SETTINGS,
  });
  const zhDiag = diagnoseBatch(zhMetrics, null, DEFAULT_SETTINGS);
  const zhihu = buildSanitizedRewritePayload({
    platform: 'zhihu',
    contentHash: 'golden-zhihu',
    review: { metrics: zhMetrics, diagnosis: zhDiag },
  });

  const xhsParsed = parseInputBlocks(XHS_SAMPLE_TEXT, { platform: 'xhs' });
  const xhsMetrics = computeXhsNoteMetrics(xhsParsed.items, {
    asOfUtcMs: XHS_SAMPLE_AS_OF_UTC_MS,
    settings: DEFAULT_SETTINGS,
  });
  const xhsDiag = evaluateXhsNote(xhsMetrics, DEFAULT_SETTINGS);
  const xhs = buildSanitizedRewritePayload({
    platform: 'xhs',
    contentHash: 'golden-xhs',
    review: { metrics: xhsMetrics, diagnosis: xhsDiag },
  });

  const draftResult = checkXhsDraft(parseDraftText(XHS_DRAFT_SAMPLE_TEXT));
  const draft = buildSanitizedRewritePayload({
    platform: 'xhs',
    contentHash: 'golden-draft',
    draft: draftResult,
  });
  return { zhihu, xhs, draft };
}

describe('T4 rewrite prompt + verifier + proxy client', () => {
  it('改写系统提示词按平台切换术语（知乎禁笔记/封面/点赞，小红书禁回答/赞同）', () => {
    expect(AI_REWRITE_SYSTEM_PROMPT).toContain('知乎术语');
    expect(AI_REWRITE_SYSTEM_PROMPT).toContain('请补充真实出处');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('小红书术语');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('开头钩子');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('结尾互动引导');
    expect(REWRITE_MODEL_CONFIG.temperature).toBe(0.7);
    expect(REWRITE_MODEL_CONFIG.maxTokens).toBe(2500);
  });

  it('改写脱敏载荷只含白名单字段，不含原始全文与 Key', () => {
    const { zhihu, draft } = buildGoldenPayloads();
    expect(zhihu.mode).toBe('rewrite');
    expect(zhihu.platform).toBe('zhihu');
    expect(zhihu.rewriteTarget.title).toContain('软考高项');
    expect(zhihu.totals.views).toBe(54400);
    expect(zhihu.diagnosis.coreIssues.length).toBeGreaterThan(0);
    expect(zhihu.commentsSample.length).toBeLessThanOrEqual(5);
    const zhSerialized = JSON.stringify(zhihu);
    expect(zhSerialized).not.toContain('sk-');
    // 草稿载荷只含标题/开头/提纲/字数，不含正文全文
    expect(draft.draftSummary.title).toContain('减脂餐');
    expect(draft.draftSummary.opening3Lines.length).toBe(3);
    expect(draft.draftSummary.lengthChars).toBeGreaterThan(0);
    expect(JSON.stringify(draft)).not.toContain('虾仁提前解冻，炒一锅就能吃');
    const messages = buildRewriteMessages('xhs', draft);
    expect(messages[0].role).toBe('system');
    expect(messages[1].role).toBe('user');
    expect(messages[0].content).toBe(AI_REWRITE_SYSTEM_PROMPT_XHS);
  });

  it('3 组黄金样例：输出结构校验通过，且数字/出处/术语核验全部通过', () => {
    const payloads = buildGoldenPayloads();
    expect(goldenCases.length).toBe(3);
    for (const c of goldenCases) {
      const payload =
        c.id === 'zhihu-review' ? payloads.zhihu : c.id === 'xhs-review' ? payloads.xhs : payloads.draft;
      const parsed = parseRewriteJsonResponse(JSON.stringify(c.expected));
      expect(parsed.fullRewrite.length).toBeGreaterThanOrEqual(200);
      expect(parsed.titleMatrix).toHaveLength(3);
      expect(parsed.coverPrompts).toHaveLength(2);
      const report = verifyRewriteOutput(parsed, payload, c.platform);
      expect(report).toEqual({
        ok: true,
        unverifiedNumbers: [],
        unverifiedSources: [],
        termViolations: [],
        lengthIssues: [],
      });
    }
  });

  it('数字核验能检出故意编造的数字（改写中多写一个载荷里没有的 99.99%）', () => {
    const payloads = buildGoldenPayloads();
    const good = parseRewriteJsonResponse(JSON.stringify(goldenCases[0].expected));
    const tampered = {
      ...good,
      fullRewrite: `${good.fullRewrite}另外补充：本批互动率高达 99.99%，远超预期。`,
    };
    const report = verifyRewriteOutput(tampered, payloads.zhihu, 'zhihu');
    expect(report.ok).toBe(false);
    expect(report.unverifiedNumbers).toContain('99.99%');
  });

  it('数字核验能检出占位符数字（约X%）', () => {
    const payloads = buildGoldenPayloads();
    const good = parseRewriteJsonResponse(JSON.stringify(goldenCases[1].expected));
    const tampered = {
      ...good,
      changeNotes: [...good.changeNotes, '互动率提升约X%，效果显著'],
    };
    const report = verifyRewriteOutput(tampered, payloads.xhs, 'xhs');
    expect(report.ok).toBe(false);
    expect(report.unverifiedNumbers.length).toBeGreaterThan(0);
  });

  it('术语核验能检出串台词（知乎改写出现“笔记/点赞”，小红书改写出现“回答”）', () => {
    expect(findPlatformTermViolations('这篇笔记的封面不错，点赞很高', 'zhihu')).toEqual([
      '笔记',
      '封面',
      '点赞',
    ]);
    expect(findPlatformTermViolations('这篇回答写得很好', 'xhs')).toEqual(['回答']);
    expect(findPlatformTermViolations('这篇笔记写得很好', 'xhs')).toEqual([]);

    const payloads = buildGoldenPayloads();
    const good = parseRewriteJsonResponse(JSON.stringify(goldenCases[0].expected));
    const tampered = { ...good, fullRewrite: `${good.fullRewrite}这篇笔记的点赞情况值得参考。` };
    const report = verifyRewriteOutput(tampered, payloads.zhihu, 'zhihu');
    expect(report.ok).toBe(false);
    expect(report.termViolations).toEqual(expect.arrayContaining(['笔记', '点赞']));
  });

  it('长度核验：全文过短、标题不足 3 个、改动说明超 40 字均被检出', () => {
    const payloads = buildGoldenPayloads();
    const good = parseRewriteJsonResponse(JSON.stringify(goldenCases[2].expected));
    const short = verifyRewriteOutput({ ...good, fullRewrite: '太短了。' }, payloads.draft, 'xhs');
    expect(short.ok).toBe(false);
    expect(short.lengthIssues.join('')).toContain('200–3000');
    const fewTitles = verifyRewriteOutput(
      { ...good, titleMatrix: ['只有一个标题'] },
      payloads.draft,
      'xhs',
    );
    expect(fewTitles.lengthIssues.join('')).toContain('3 个');
    const longNote = verifyRewriteOutput(
      { ...good, changeNotes: ['这条改动说明故意写得很长很长很长很长很长很长很长很长很长很长很长很长很长，超过四十个字了'] },
      payloads.draft,
      'xhs',
    );
    expect(longNote.lengthIssues.join('')).toContain('40 字');
  });

  it('parseRewriteJsonResponse 拒绝非 JSON、缺字段与 titleMatrix 数量错误', () => {
    expect(() => parseRewriteJsonResponse('不是 JSON')).toThrow(AiClientError);
    expect(() => parseRewriteJsonResponse(JSON.stringify({ fullRewrite: 'x'.repeat(300) }))).toThrow(
      AiClientError,
    );
    expect(() =>
      validateRewriteResult({
        fullRewrite: 'x'.repeat(300),
        titleMatrix: ['a', 'b'],
        coverPrompts: ['c', 'd'],
        changeNotes: [],
      }),
    ).toThrow(AiClientError);
    // ```json 代码块包裹可解析
    const fenced = parseRewriteJsonResponse(
      '```json\n' + JSON.stringify(goldenCases[0].expected) + '\n```',
    );
    expect(fenced.titleMatrix).toHaveLength(3);
  });

  it('改写代理错误码映射：402/422/429/504 各归其类', () => {
    expect(classifyRewriteHttpError(402).code).toBe('ENTITLEMENT_REQUIRED');
    expect(classifyRewriteHttpError(422).code).toBe('AI_VERIFY_FAILED');
    expect(classifyRewriteHttpError(429).code).toBe('RATE_LIMITED');
    expect(classifyRewriteHttpError(504).code).toBe('AI_TIMEOUT');
    expect(classifyRewriteHttpError(401).code).toBe('AUTH_INVALID');
    expect(REWRITE_TIMEOUT_MS).toBe(95_000);
  });

  it('requestRewriteViaProxy 成功时返回改写结果 + 客户端核验报告与剩余额度', async () => {
    const payloads = buildGoldenPayloads();
    const mockFetch = async (url, init) => {
      expect(url).toBe('https://api.example.test/api/ai/rewrite');
      const body = JSON.parse(String(init.body));
      expect(body.platform).toBe('xhs');
      expect(body.contentHash).toBe('golden-draft');
      expect(init.headers['X-Device-Id']).toBe('device-1');
      expect(init.headers['X-Device-Token']).toBe('token-1');
      return {
        ok: true,
        status: 200,
        json: async () => ({ ...goldenCases[2].expected, remainingCredits: 4, verified: true }),
      };
    };
    const result = await requestRewriteViaProxy({
      backendBaseUrl: 'https://api.example.test',
      deviceId: 'device-1',
      deviceToken: 'token-1',
      platform: 'xhs',
      contentHash: 'golden-draft',
      sanitizedPayload: payloads.draft,
      fetchImpl: /** @type {any} */ (mockFetch),
    });
    expect(result.titleMatrix).toHaveLength(3);
    expect(result.remainingCredits).toBe(4);
    expect(result.verification.ok).toBe(true);
  });

  it('requestRewriteViaProxy 收到 402 时抛 ENTITLEMENT_REQUIRED，超时转为 AI_TIMEOUT', async () => {
    const payloads = buildGoldenPayloads();
    const deniedFetch = async () => ({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ code: 'ENTITLEMENT_REQUIRED' }),
    });
    await expect(
      requestRewriteViaProxy({
        backendBaseUrl: 'https://api.example.test',
        deviceId: 'device-1',
        deviceToken: 'token-1',
        platform: 'zhihu',
        contentHash: 'golden-zhihu',
        sanitizedPayload: payloads.zhihu,
        fetchImpl: /** @type {any} */ (deniedFetch),
      }),
    ).rejects.toMatchObject({ code: 'ENTITLEMENT_REQUIRED' });

    const hangingFetch = () =>
      new Promise(() => {
        // 永不 resolve，靠超时守卫中止
      });
    await expect(
      requestRewriteViaProxy({
        backendBaseUrl: 'https://api.example.test',
        deviceId: 'device-1',
        deviceToken: 'token-1',
        platform: 'zhihu',
        contentHash: 'golden-zhihu',
        sanitizedPayload: payloads.zhihu,
        fetchImpl: /** @type {any} */ (hangingFetch),
        timeoutMs: 50,
      }),
    ).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
  });
});
