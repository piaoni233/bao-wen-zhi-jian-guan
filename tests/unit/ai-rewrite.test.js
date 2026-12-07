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
  maskTextForAiRewrite,
  truncateOriginalText,
  unwrapDraftTag,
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
    expect(AI_REWRITE_SYSTEM_PROMPT).toContain('maskedOriginalText');
    expect(AI_REWRITE_SYSTEM_PROMPT).toContain('<draft>');
    expect(AI_REWRITE_SYSTEM_PROMPT).toContain('[已脱敏]');
    expect(AI_REWRITE_SYSTEM_PROMPT).not.toContain('你没有收到原文全文');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('小红书术语');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('开头钩子');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('结尾互动引导');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('maskedOriginalText');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('<draft>');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).toContain('[已脱敏]');
    expect(AI_REWRITE_SYSTEM_PROMPT_XHS).not.toContain('你没有收到原文全文');
    expect(REWRITE_MODEL_CONFIG.temperature).toBe(0.7);
    expect(REWRITE_MODEL_CONFIG.maxTokens).toBe(8000);
    expect(REWRITE_MODEL_CONFIG.maxInputChars).toBe(4500);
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
        piiLeaks: [],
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

  it('草稿含手机号/邮箱/身份证号/微信号/私密链接时全量替换为 [已脱敏]，载荷中无任何原始敏感信息', () => {
    const rawBody = [
      '先说结论：这一周的减脂餐总共花了 95 块。',
      '有需要可以联系手机 13800001234 或 139-0000-5678，邮箱 demo.user@example.test。',
      '证件号 11010519900101123X，加微信号：alice_wx99 或 微信：bob_demo2026，旧号 wxid_demo12345 和 wx_helper88。',
      '食谱私密分享链接 https://share.example.test/doc?id=1&token=demo9876&pwd=abcd 请勿转发。',
      '普通公开文章链接 https://zhihu.com/question/123456 可正常保留。',
    ].join('\n');
    const draftResult = checkXhsDraft({
      title: '打工人一周减脂餐花了 95 块',
      coverText: '一周减脂餐 95 块',
      body: rawBody,
    });
    const payload = buildSanitizedRewritePayload({
      platform: 'xhs',
      contentHash: 'draft-pii-test',
      draft: draftResult,
      originalText: rawBody,
    });

    expect(payload.isTruncated).toBe(false);
    expect(payload.maskedOriginalText.startsWith('<draft>\n')).toBe(true);
    expect(payload.maskedOriginalText.endsWith('\n</draft>')).toBe(true);
    expect(payload.maskedOriginalText).toContain('[已脱敏]');
    expect(payload.maskedOriginalText).toContain('https://zhihu.com/question/123456');

    const serialized = JSON.stringify(payload);
    for (const secret of [
      '13800001234',
      '139-0000-5678',
      'demo.user@example.test',
      '11010519900101123X',
      'alice_wx99',
      'bob_demo2026',
      'wxid_demo12345',
      'wx_helper88',
      'token=demo9876',
      'pwd=abcd',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // 单独验证 maskTextForAiRewrite 不误伤非敏感短号与常规数字
    expect(maskTextForAiRewrite('客服 10086，热线 400-800-8888，2026 年共花费 95 块')).toBe(
      '客服 10086，热线 400-800-8888，2026 年共花费 95 块',
    );
  });

  it('超长草稿（>4500 字）截断为 ≤4500 字并置 isTruncated=true、含 [略] 且保留问题段；短草稿不截断', () => {
    const headParas = Array.from({ length: 12 }, (_, i) => `首部第${i + 1}段：` + '减脂餐基础准备工作与食材清洗说明。'.repeat(7));
    const fillerBefore = Array.from({ length: 20 }, (_, i) => `无关过渡第${i + 1}段：` + '今天天气晴朗微风习习适合出门散步放松心情。'.repeat(6));
    const issuePara =
      '核心问题段：关于调料价格预算明细与蛋白质信源出处补充说明，每顿花费 12 块且所有估算都需要标清来源。';
    const fillerAfter = Array.from({ length: 20 }, (_, i) => `无关记录第${i + 1}段：` + '周末整理厨房收纳盒和餐具摆放习惯分享。'.repeat(6));
    const tailParas = Array.from({ length: 8 }, (_, i) => `结尾第${i + 1}段：` + '互动提问与收藏引导总结模板。'.repeat(6));
    const longBody = [...headParas, ...fillerBefore, issuePara, ...fillerAfter, ...tailParas].join('\n');
    expect([...longBody].length).toBeGreaterThan(4500);

    const draftResult = checkXhsDraft({
      title: '打工人一周减脂餐攻略',
      coverText: '减脂餐攻略',
      body: longBody,
    });
    const customDraft = {
      ...draftResult,
      coreIssues: ['调料价格预算明细不清，缺少信源出处'],
    };
    const longPayload = buildSanitizedRewritePayload({
      platform: 'xhs',
      contentHash: 'draft-long-test',
      draft: customDraft,
      originalText: longBody,
    });

    expect(longPayload.isTruncated).toBe(true);
    expect(longPayload.maskedOriginalText.startsWith('<draft>\n')).toBe(true);
    expect(longPayload.maskedOriginalText.endsWith('\n</draft>')).toBe(true);
    const inner = unwrapDraftTag(longPayload.maskedOriginalText);
    expect([...inner].length).toBeLessThanOrEqual(4500);
    expect(inner).toContain('\n[略]\n');
    expect(inner).toContain('核心问题段：关于调料价格预算明细与蛋白质信源出处补充说明');

    // 短草稿（≤4500 字）不截断
    const shortRes = truncateOriginalText('这是一段 100 字以内的短草稿正文。', ['开头缺少钩子']);
    expect(shortRes.isTruncated).toBe(false);
    expect(shortRes.text).not.toContain('[略]');

    // buildRewriteMessages：有 maskedOriginalText 时补充说明，无该字段时保持原措辞
    const draftMsgs = buildRewriteMessages('xhs', longPayload);
    expect(draftMsgs[1].content).toContain('maskedOriginalText');
    expect(draftMsgs[1].content).toContain('脱敏后的原文全文');
  });

  it('复盘模式载荷省略 maskedOriginalText 与 isTruncated 字段，且用户消息保持原措辞', () => {
    const { zhihu, xhs } = buildGoldenPayloads();
    expect('maskedOriginalText' in zhihu).toBe(false);
    expect('isTruncated' in zhihu).toBe(false);
    expect('maskedOriginalText' in xhs).toBe(false);
    expect('isTruncated' in xhs).toBe(false);

    const reviewMsgs = buildRewriteMessages('zhihu', zhihu);
    expect(reviewMsgs[1].content).toContain('以下是本次知乎回答改写的确定性诊断摘要（请勿重算或编造数字）：');
    expect(reviewMsgs[1].content).not.toContain('maskedOriginalText 即脱敏后的原文全文');
  });
});
