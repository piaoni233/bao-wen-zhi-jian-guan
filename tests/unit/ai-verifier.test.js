import { describe, it, expect } from 'vitest';
import { parseInputBlocks } from '../../src/core/parser.js';
import { computeBatchMetrics } from '../../src/core/calculator.js';
import { diagnoseBatch } from '../../src/core/diagnoser.js';
import {
  ZHIHU_SAMPLE_TEXT,
  SAMPLE_AS_OF_UTC_MS,
  SAMPLE_AI_DIAGNOSIS,
} from '../../src/core/zhihu-sample.js';
import {
  AI_SYSTEM_PROMPT,
  buildSanitizedAiPayload,
  buildConsentMessage,
} from '../../src/ai/prompt.js';
import { getProviderById } from '../../src/ai/providers.js';
import {
  verifyAiOutputNumbers,
  verifyAiOutputSources,
  splitTextWithUnverifiedMarks,
  findPiiLeaks,
  verifyRewriteOutput,
} from '../../src/ai/verifier.js';
import {
  classifyHttpError,
  requestLiveAiDiagnosis,
  AiClientError,
} from '../../src/ai/client.js';

const DEFAULT_SETTINGS = {
  ageThresholdDays: 7,
  smallSampleThreshold: 200,
  maskMentionHandles: true,
  aiProviderId: 'deepseek',
  aiModel: 'deepseek-chat',
  rememberApiKey: false,
};

describe('ai/* (sanitized payload, verifier, client error mapping)', () => {
  it('strictly whitelists outbound AI payload with masked comments and zero raw PII or API key', () => {
    const rawWithPii = `标题：测试脱敏载荷
发布时间：2026-11-15 10:00
阅读：1000
赞同：50
收藏：60
评论：10
代表性评论：
- 请联系 13900001111 或 test.user@example.com，@王五 怎么看`;
    const parsed = parseInputBlocks(rawWithPii);
    const metrics = computeBatchMetrics(parsed.items, {
      asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
      settings: DEFAULT_SETTINGS,
    });
    const diag = diagnoseBatch(metrics, null, DEFAULT_SETTINGS);
    const payload = buildSanitizedAiPayload(metrics, diag);
    const serialized = JSON.stringify(payload);

    expect(serialized).not.toContain('13900001111');
    expect(serialized).not.toContain('test.user@example.com');
    expect(serialized).not.toContain('王五');
    expect(serialized).toContain('139****1111');
    expect(serialized).toContain('@[用户]');
    expect(Object.keys(payload)).toEqual([
      'asOfDisplay',
      'totals',
      'medians',
      'answers',
      'ruleHighlights',
    ]);

    const consent = buildConsentMessage(getProviderById('deepseek'));
    expect(consent).toContain('api.deepseek.com');
    expect(consent).toContain('不含您的 API Key');
  });

  it('verifies built-in A′ sample AI output has 0 unverified numbers and catches fabricated numbers', () => {
    const parsed = parseInputBlocks(ZHIHU_SAMPLE_TEXT);
    const metrics = computeBatchMetrics(parsed.items, {
      asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
      settings: DEFAULT_SETTINGS,
    });
    const diag = diagnoseBatch(metrics, null, DEFAULT_SETTINGS);
    const payload = buildSanitizedAiPayload(metrics, diag);

    // Pre-generated A′ sample AI diagnosis must have 0 unverified numbers
    const sampleCheck = verifyAiOutputNumbers(SAMPLE_AI_DIAGNOSIS, payload);
    expect(sampleCheck.hasUnverified).toBe(false);
    expect(sampleCheck.unverifiedTokens).toEqual([]);

    // Fabricated numbers (e.g., 88.88% and 99999) must be flagged
    const hallucinated = {
      overallInsight: '整体互动率高达 88.88%，建议在 2026 年补齐 99999 字说明。',
      commentReinterpretation: ['实际阅读达到 54400，但被误写成 77777。'],
      rewriteSuggestions: [],
    };
    const check = verifyAiOutputNumbers(hallucinated, payload);
    expect(check.hasUnverified).toBe(true);
    expect(check.unverifiedTokens).toContain('88.88%');
    expect(check.unverifiedTokens).toContain('99999');
    expect(check.unverifiedTokens).toContain('77777');
    expect(check.unverifiedTokens).not.toContain('54400');
    expect(check.unverifiedTokens).not.toContain('2026');

    const segments = splitTextWithUnverifiedMarks(hallucinated.overallInsight, check.unverifiedTokens);
    expect(segments.some((s) => s.unverified && s.text === '88.88%')).toBe(true);
  });

  it('classifies all 6 AI error categories accurately', async () => {
    expect(classifyHttpError(401).code).toBe('AUTH_INVALID');
    expect(classifyHttpError(403).code).toBe('AUTH_INVALID');
    expect(classifyHttpError(429).code).toBe('QUOTA_EXCEEDED');
    expect(classifyHttpError(400, '{"error":{"code":"insufficient_quota"}}').code).toBe('QUOTA_EXCEEDED');
    expect(classifyHttpError(404).code).toBe('MODEL_NOT_FOUND');

    const parsed = parseInputBlocks(ZHIHU_SAMPLE_TEXT);
    const metrics = computeBatchMetrics(parsed.items, {
      asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
      settings: DEFAULT_SETTINGS,
    });
    const diag = diagnoseBatch(metrics, null, DEFAULT_SETTINGS);

    // Network/CORS error
    await expect(
      requestLiveAiDiagnosis({
        providerId: 'deepseek',
        apiKey: 'mock-key-123',
        metrics,
        diagnosis: diag,
        fetchImpl: async () => {
          throw new TypeError('Failed to fetch');
        },
      }),
    ).rejects.toMatchObject({ code: 'CORS_OR_NETWORK' });

    // Timeout error
    await expect(
      requestLiveAiDiagnosis({
        providerId: 'deepseek',
        apiKey: 'mock-key-123',
        metrics,
        diagnosis: diag,
        timeoutMs: 20,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            });
          }),
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });

    // Parse error on malformed model output
    await expect(
      requestLiveAiDiagnosis({
        providerId: 'deepseek',
        apiKey: 'mock-key-123',
        metrics,
        diagnosis: diag,
        fetchImpl: async () =>
          /** @type {any} */ ({
            ok: true,
            json: async () => ({ choices: [{ message: { content: 'not valid json' } }] }),
          }),
      }),
    ).rejects.toMatchObject({ code: 'PARSE_ERROR' });

    // Successful structured response with verification
    const liveRes = await requestLiveAiDiagnosis({
      providerId: 'deepseek',
      model: 'deepseek-chat',
      apiKey: 'mock-key-123',
      metrics,
      diagnosis: diag,
      fetchImpl: async () =>
        /** @type {any} */ ({
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    overallInsight: '总阅读 54400，加权互动率 4.00%，需优先编辑高阅读篇。',
                    commentReinterpretation: ['质疑评论集中于数据来源。'],
                    rewriteSuggestions: [
                      {
                        targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
                        diagnosis: '阅读 32000 但互动率 2.00%。',
                        concreteEdit: '在首屏前 3 行补充适用人群边界。',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        }),
    });
    expect(liveRes.mode).toBe('live_byok');
    expect(liveRes.verification.hasUnverified).toBe(false);
    expect(new AiClientError('AUTH_INVALID').message).toContain('API Key');
  });

  it('enforces anti-hallucination source & totals rules in AI_SYSTEM_PROMPT', () => {
    expect(AI_SYSTEM_PROMPT).toContain('禁止自造任何出处');
    expect(AI_SYSTEM_PROMPT).toContain('concreteEdit');
    expect(AI_SYSTEM_PROMPT).toContain('约X%');
    expect(AI_SYSTEM_PROMPT).toContain('overallInsight');
    expect(AI_SYSTEM_PROMPT).toContain('totals');
  });

  it('flags fabricated sources and placeholder percentages while allowing genuine input sources', () => {
    const parsed = parseInputBlocks(ZHIHU_SAMPLE_TEXT);
    const metrics = computeBatchMetrics(parsed.items, {
      asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
      settings: DEFAULT_SETTINGS,
    });
    const diag = diagnoseBatch(metrics, null, DEFAULT_SETTINGS);
    const payload = buildSanitizedAiPayload(metrics, diag);

    // Built-in sample AI must have 0 unverified sources and must cover totals
    const sampleCheck = verifyAiOutputNumbers(SAMPLE_AI_DIAGNOSIS, payload);
    expect(sampleCheck.hasUnverifiedSources).toBe(false);
    expect(sampleCheck.unverifiedSources).toEqual([]);
    expect(sampleCheck.missingTotals).toBe(false);

    // Real-world hallucinated example (a) + placeholder "投入产出比约X%"
    const hallucinatedA = {
      overallInsight: '本批总阅读 54400，加权互动率 4.00%，高阅读篇缺少可核查出处。',
      commentReinterpretation: ['读者追问通过率数据来源。'],
      rewriteSuggestions: [
        {
          targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
          diagnosis: '阅读 32000，互动率 2.00%，首屏论证偏单薄。',
          concreteEdit:
            '以下数据参考自[XX省人社厅2025-2026年度通过率公示]及内部统计，不同人群投入产出比约X%，建议先核对自身需求。',
        },
      ],
    };
    const checkA = verifyAiOutputNumbers(hallucinatedA, payload);
    expect(checkA.hasUnverifiedSources).toBe(true);
    expect(checkA.unverifiedSourceCount).toBe(1);
    expect(checkA.unverifiedSources).toContain('[XX省人社厅2025-2026年度通过率公示]及内部统计');
    expect(checkA.hasUnverified).toBe(true);
    expect(checkA.unverifiedTokens).toContain('约X%');

    const markedA = splitTextWithUnverifiedMarks(
      hallucinatedA.rewriteSuggestions[0].concreteEdit,
      checkA.unverifiedTokens,
      checkA.unverifiedSources,
    );
    expect(markedA.some((seg) => seg.unverified && seg.kind === 'source')).toBe(true);
    expect(markedA.some((seg) => seg.unverified && seg.kind === 'number' && seg.text === '约X%')).toBe(
      true,
    );

    // Real-world hallucinated example (b) + missing totals in overallInsight
    const hallucinatedB = {
      overallInsight: '单篇最高互动率 7.00%，高阅读篇 32000 阅读但互动率仅 2.00%。',
      commentReinterpretation: ['评论区质疑通过率口径。'],
      rewriteSuggestions: [
        {
          targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
          diagnosis: '基于本批复盘数据，收藏率 0.60% 偏低。',
          concreteEdit: '以下分析基于2025-2026年各地人社局落户政策及行业招聘公示，按城市差异拆解。',
        },
      ],
    };
    const checkB = verifyAiOutputNumbers(hallucinatedB, payload);
    expect(checkB.hasUnverifiedSources).toBe(true);
    expect(checkB.unverifiedSourceCount).toBe(1);
    expect(checkB.unverifiedSources).toContain('2025-2026年各地人社局落户政策及行业招聘公示');
    // "基于本批复盘数据" is self-referential and must NOT be flagged
    expect(checkB.unverifiedSources?.some((s) => s.includes('本批复盘数据'))).toBe(false);
    // overallInsight omitted all totals (54400, 928, 1008, 240, 4.00%) -> non-blocking missingTotals=true
    expect(checkB.missingTotals).toBe(true);
    expect(checkB.hasUnverified).toBe(false);

    // Genuine source present in input payload must NOT be flagged
    const rawWithRealSource = `标题：2026 年普通人还有必要花精力考软考高项吗？
发布时间：2026-11-22 20:00
阅读：32000
赞同：320
收藏：192
评论：128
代表性评论：
- 建议补充工信部2025年软考通过率公告作为依据`;
    const parsedWithSource = parseInputBlocks(rawWithRealSource);
    const metricsWithSource = computeBatchMetrics(parsedWithSource.items, {
      asOfUtcMs: SAMPLE_AS_OF_UTC_MS,
      settings: DEFAULT_SETTINGS,
    });
    const diagWithSource = diagnoseBatch(metricsWithSource, null, DEFAULT_SETTINGS);
    const payloadWithSource = buildSanitizedAiPayload(metricsWithSource, diagWithSource);

    const legitOutput = {
      overallInsight: '本批总阅读 32000，加权互动率 2.00%。',
      commentReinterpretation: ['读者建议补充既有官方公告。'],
      rewriteSuggestions: [
        {
          targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
          diagnosis: '基于本批数据，首屏需补齐既有信源。',
          concreteEdit: '以下数据参考自工信部2025年软考通过率公告，其他城市差异请自行补充真实出处。',
        },
      ],
    };
    const legitSourceCheck = verifyAiOutputSources(legitOutput, payloadWithSource);
    expect(legitSourceCheck.hasUnverifiedSources).toBe(false);
    expect(legitSourceCheck.unverifiedSources).toEqual([]);
  });

  it('allows numbers from maskedOriginalText while blocking numbers absent from payload', () => {
    const originalBody =
      '去年我用 187 块预算做了一周备菜，实际称重鸡胸肉 625 克，每天只花 23 分钟准备。' +
      '为了控制成本，所有食材都在早市一次性采购，再分装成餐盒放进冰箱冷藏，周中直接加热即可。'.repeat(6);
    const payload = {
      platform: 'xhs',
      mode: 'rewrite',
      contentHash: 'orig-num-test',
      diagnosis: { score: 78, tier: '良好', coreIssues: ['开头缺少钩子'] },
      maskedOriginalText: `<draft>\n${originalBody}\n</draft>`,
      isTruncated: false,
      commentsSample: [],
    };

    const baseRewrite = {
      fullRewrite:
        '先说结论：我用 187 块搞定一周减脂备菜，鸡胸肉 625 克分顿配好，每天只要 23 分钟就能吃上热饭！' +
        '这篇笔记按采购、分装、复热三步重构，帮打工人省钱省时又不踩坑，觉得实用记得点赞收藏并在评论区聊聊你的备菜预算。'.repeat(4),
      titleMatrix: [
        '187 块一周备菜｜打工人省钱攻略',
        '每天 23 分钟搞定减脂餐｜625 克鸡胸肉吃法',
        '省钱不踩坑：187 块吃饱一周',
      ],
      coverPrompts: [
        '封面：暖光餐桌分装盒摆拍，大字写 187 块吃一周',
        '封面：简洁采购清单卡片，突出 23 分钟快手备菜',
      ],
      changeNotes: ['开头直接亮出 187 块预算钩子', '保留 625 克配比与 23 分钟耗时'],
    };

    const passReport = verifyRewriteOutput(baseRewrite, payload, 'xhs');
    expect(passReport.ok).toBe(true);
    expect(passReport.unverifiedNumbers).toEqual([]);
    expect(passReport.piiLeaks).toEqual([]);

    const fakeNumReport = verifyRewriteOutput(
      { ...baseRewrite, fullRewrite: `${baseRewrite.fullRewrite}额外省下 888 元。` },
      payload,
      'xhs',
    );
    expect(fakeNumReport.ok).toBe(false);
    expect(fakeNumReport.unverifiedNumbers).toContain('888');
  });

  it('detects PII leaks in rewrite output while avoiding false positives on service/short numbers', () => {
    // 误伤控制：10086、400 电话、年份、纯示例短号、[已脱敏] 均不应命中
    expect(
      findPiiLeaks('拨打 10086 或 400-800-8888，2026 年示例短号 12345 和 138000，隐私保留 [已脱敏]，评论 138****1234 与 al***@example.com'),
    ).toEqual([]);

    // 真实形态命中
    expect(findPiiLeaks('联系 13800001234 或 fake.user@example.test')).toEqual([
      '13800001234',
      'fake.user@example.test',
    ]);
    expect(findPiiLeaks('证件 11010519900101123X，微信：alice_wx99，wxid_demo888')).toEqual([
      '11010519900101123X',
      '微信：alice_wx99',
      'wxid_demo888',
    ]);
    // 含敏感参数的私密链接命中，普通公开链接不命中
    expect(findPiiLeaks('回调地址 https://example.com/auth/callback?token=abc123XYZ')).toEqual([
      'https://example.com/auth/callback?token=abc123XYZ',
    ]);
    expect(findPiiLeaks('参考公开文章 https://example.com/article/12345')).toEqual([]);

    const payload = {
      platform: 'zhihu',
      mode: 'rewrite',
      contentHash: 'pii-leak-test',
      diagnosis: { score: 70, tier: '良好', coreIssues: ['缺少结论'] },
      commentsSample: [],
    };
    const leakedRewrite = {
      fullRewrite:
        '先说结论：这篇回答已按核心问题重排结构，先给结论再分层展开论据，结尾补齐自查步骤，编辑原回答后即可发布。'.repeat(5) +
        '如需资料请联系 13800001234 或 leak.test@example.com。',
      titleMatrix: ['知乎回答结构化改写思路一', '知乎回答结构化改写思路二', '知乎回答结构化改写思路三'],
      coverPrompts: ['首图：白底深蓝字标题卡片', '首图：结构对比示意图'],
      changeNotes: ['重排开头结构先亮结论'],
    };
    const report = verifyRewriteOutput(leakedRewrite, payload, 'zhihu');
    expect(report.ok).toBe(false);
    expect(report.piiLeaks).toEqual(expect.arrayContaining(['13800001234', 'leak.test@example.com']));
  });

  it('enforces 0.6–2.0x length ratio when maskedOriginalText is present and skips it when absent', () => {
    const orig1000 = '甲'.repeat(1000);
    const payloadWithOrig = {
      platform: 'zhihu',
      mode: 'rewrite',
      contentHash: 'ratio-test',
      diagnosis: { score: 70, tier: '良好', coreIssues: ['结构松散'] },
      maskedOriginalText: `<draft>\n${orig1000}\n</draft>`,
      isTruncated: false,
      commentsSample: [],
    };
    const makeRewriteOfLen = (len) => ({
      fullRewrite: '乙'.repeat(len),
      titleMatrix: ['备选标题一', '备选标题二', '备选标题三'],
      coverPrompts: ['首图提示词一', '首图提示词二'],
      changeNotes: ['优化段落结构'],
    });

    // 边界 0.6x (600) 与 2.0x (2000) 通过
    expect(verifyRewriteOutput(makeRewriteOfLen(600), payloadWithOrig, 'zhihu').ok).toBe(true);
    expect(verifyRewriteOutput(makeRewriteOfLen(2000), payloadWithOrig, 'zhihu').ok).toBe(true);

    // 越界 599 与 2001 失败并写入 lengthIssues
    const tooShort = verifyRewriteOutput(makeRewriteOfLen(599), payloadWithOrig, 'zhihu');
    expect(tooShort.ok).toBe(false);
    expect(tooShort.lengthIssues.join('')).toContain('0.6–2.0');

    const tooLong = verifyRewriteOutput(makeRewriteOfLen(2001), payloadWithOrig, 'zhihu');
    expect(tooLong.ok).toBe(false);
    expect(tooLong.lengthIssues.join('')).toContain('0.6–2.0');

    // 复盘模式无 maskedOriginalText 时跳过字数比校验（300 字满足 200–3000 绝对范围即通过）
    const payloadNoOrig = {
      platform: 'zhihu',
      mode: 'rewrite',
      contentHash: 'ratio-skip-test',
      diagnosis: { score: null, tier: '—', coreIssues: ['首屏缺少结论'] },
      commentsSample: [],
    };
    const noOrigReport = verifyRewriteOutput(makeRewriteOfLen(300), payloadNoOrig, 'zhihu');
    expect(noOrigReport.ok).toBe(true);
    expect(noOrigReport.lengthIssues).toEqual([]);
  });
});
