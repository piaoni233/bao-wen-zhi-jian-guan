// @ts-check

import { formatFixedHalfEven, formatPercent } from '../core/round.js';

/**
 * AI 脱敏白名单载荷构造与提示词拼装（详细设计 §7.2、§7.3）
 * 严禁发送 rawInputText、API Key、本地历史全库或未脱敏评论。
 */

export const AI_SYSTEM_PROMPT = `你是一位熟悉知乎内容生态的回答复盘顾问。你会收到一份由确定性引擎计算好的知乎回答数据摘要（JSON）。
必须严格遵守以下规则：
1. 绝对不要重新计算或修改任何比率、总数、排名，也不要编造输入 JSON 中不存在的数字。每次引用数据必须与 JSON 中的数字或百分比完全一致；禁止使用“约X%”“XX%”“N%”等占位符数字，所有数字必须来自输入。
2. 禁止自造任何出处、政策、公示、报告、官方文件或内部统计类信源；concreteEdit（及所有输出字段）不得引用输入 JSON 中不存在的来源。若某条改写确实需要信源而输入没有提供，改为不写具体出处，或明确请用户自行补充真实出处。
3. overallInsight 必须引用至少一个输入 JSON totals 中的总量或汇总数字（如总阅读、总赞同、总收藏、总评论或加权平均互动率），确保总览判断覆盖本批整体规模。
4. 全程使用知乎术语（回答、问题标题、阅读、赞同、收藏、评论、收赞比、盐值、折叠、编辑原回答），禁止出现其他内容平台术语。
5. 重点分析：① 评论区字面背后的读者真实诉求（尤其区分“质疑求证”与“普通追问”，纠正关键词粗分可能的误判）；② 为什么高阅读回答没能留住人（聚焦首屏前三行、论据信源、问题匹配度）；③ 给出 2–3 条可直接用于“编辑原回答”的改写话术或段落结构建议。
6. 按严格 JSON 返回，不要附加多余解释文本：
{
  "overallInsight": "100字以内整体语义判断（须引用至少一个 totals 汇总数字）",
  "commentReinterpretation": ["对评论信号的语义复核，修正关键词可能误判之处"],
  "rewriteSuggestions": [
    { "targetTitle": "问题标题", "diagnosis": "原因分析", "concreteEdit": "可直接复制修改原回答的开头或补充段示例（不得编造出处或占位符数字）" }
  ]
}`;

/**
 * 按 §7.2 白名单构造发送给大模型的脱敏 JSON 载荷。
 * @param {import('../types.js').BatchMetrics} metrics
 * @param {import('../types.js').DiagnosisResult} diagnosis
 */
export function buildSanitizedAiPayload(metrics, diagnosis) {
  return {
    asOfDisplay: metrics.asOfDisplay,
    totals: {
      views: metrics.totals.views,
      upvotes: metrics.totals.upvotes,
      collects: metrics.totals.collects,
      comments: metrics.totals.comments,
      weightedEngagementRate: formatPercent(metrics.weightedEngagementRate),
    },
    medians: {
      upvoteRate: formatPercent(metrics.medians.upvoteRate),
      collectRate: formatPercent(metrics.medians.collectRate),
      commentRate: formatPercent(metrics.medians.commentRate),
      engagementRate: formatPercent(metrics.medians.engagementRate),
    },
    answers: metrics.items.map((m) => ({
      title: m.raw.title,
      ageDays: m.ageDays,
      views: m.raw.views,
      upvotes: m.raw.upvotes,
      collects: m.raw.collects,
      comments: m.raw.comments,
      rates: {
        upvoteRate: formatPercent(m.upvoteRate),
        collectRate: formatPercent(m.collectRate),
        commentRate: formatPercent(m.commentRate),
        engagementRate: formatPercent(m.engagementRate),
        collectUpvoteRatio: formatFixedHalfEven(m.collectUpvoteRatio, 2),
      },
      flags: {
        isSmallSample: m.isSmallSample,
        isImmature: m.isImmature,
      },
      maskedComments: [...m.raw.maskedCommentsText],
    })),
    ruleHighlights: {
      bestTitle: diagnosis.roles.best?.answerTitle ?? null,
      benchmarkTitle: diagnosis.roles.benchmark?.answerTitle ?? null,
      worstTitle: diagnosis.roles.worst?.answerTitle ?? null,
      topOpportunityTitle: diagnosis.roles.topOpportunity?.answerTitle ?? null,
    },
  };
}

/**
 * 拼装发送给大模型的消息数组。
 * @param {ReturnType<typeof buildSanitizedAiPayload>} payload
 * @returns {Array<{role:'system'|'user', content:string}>}
 */
export function buildAiMessages(payload) {
  return [
    { role: 'system', content: AI_SYSTEM_PROMPT },
    {
      role: 'user',
      content: `以下是本次知乎回答复盘的确定性计算摘要（请勿重算或编造数字）：\n${JSON.stringify(payload, null, 2)}`,
    },
  ];
}

/**
 * 构造发送前的数据出境确认文案（详细设计 §7.2）。
 * @param {import('./providers.js').AiProviderConfig} provider
 * @returns {string}
 */
export function buildConsentMessage(provider) {
  return `点击“确认并分析”后，浏览器将直接向 ${provider.name}（${provider.host}）发送本次复盘的计算结果、问题标题与已脱敏的代表性评论（不含您的 API Key 与本地其他历史记录，请求不经过任何第三方或开发者服务器）。请确认是否继续？`;
}

// ---------------------------------------------------------------------------
// T4：付费改写（服务端 AI 代理调用的提示词与脱敏载荷）
// 详细设计 05 §3：改写只做语义重构，不算数；引用的每个数字必须与输入一致；
// 严格 JSON 输出 RewriteResult。注意：按设计载荷白名单不发送原始全文，
// 改写基于标题、诊断摘要与评论追问，模型不得假装引用原文中没有的句子。
// ---------------------------------------------------------------------------

/** 改写模型配置（详细设计 05 §3.4）：创造性 0.7，输入截断 ≤4000 字。 */
export const REWRITE_MODEL_CONFIG = Object.freeze({
  temperature: 0.7,
  maxTokens: 2500,
  maxInputChars: 4000,
});

export const AI_REWRITE_SYSTEM_PROMPT = `你是一位熟悉知乎内容生态的回答改写顾问。你会收到一份由确定性引擎计算好的诊断摘要（JSON），任务是把其中最值得改的一篇改写成可直接发布的版本。
必须严格遵守以下规则：
1. 你只做语义改写，不重新计算任何比率、总数或排名。引用的每个数字（含百分比）必须与输入 JSON 中的数字完全一致，禁止编造输入中不存在的数字，禁止使用“约X%”“XX%”等占位符数字。
2. 禁止编造任何出处、政策、报告、官方文件或内部统计类信源；若某处确实需要信源而输入没有提供，写「请补充真实出处」，不要编一个。
3. 全程使用知乎术语（回答、问题标题、阅读、赞同、收藏、评论、收赞比、编辑原回答），禁止出现「笔记」「封面」「点赞」等其他平台术语。
4. 你没有收到原文全文：改写基于输入中的标题、诊断与评论追问，不要假装引用原文中没有的句子，不要编造原文细节。改写保留原回答的论点结构；先给结论再展开；开头前 3 行必须包含核心结论；补信源占位时写「请补充真实出处」而不是编一个。
5. 只输出严格 JSON，不要附加任何解释文本：
{
  "fullRewrite": "改写全文（200–3000 字，可直接发布；结构为新版开头 + 分段正文 + 结尾）",
  "titleMatrix": ["备选标题1", "备选标题2", "备选标题3"],
  "coverPrompts": ["首图提示词1（画面描述 + 文字排版）", "首图提示词2"],
  "changeNotes": ["改了哪几处（≤5 条，每条 ≤40 字）"]
}`;

export const AI_REWRITE_SYSTEM_PROMPT_XHS = `你是一位熟悉小红书内容生态的笔记改写顾问。你会收到一份由确定性引擎计算好的诊断摘要（JSON），任务是把其中最值得改的一篇改写成可直接发布的版本。
必须严格遵守以下规则：
1. 你只做语义改写，不重新计算任何比率、总数或排名。引用的每个数字（含百分比）必须与输入 JSON 中的数字完全一致，禁止编造输入中不存在的数字，禁止使用“约X%”“XX%”等占位符数字。
2. 禁止编造任何出处、政策、报告、官方文件或内部统计类信源；若某处确实需要信源而输入没有提供，写「请补充真实出处」，不要编一个。
3. 全程使用小红书术语（笔记、标题、封面、正文、点赞、收藏、评论），禁止出现「回答」「赞同」等其他平台术语。
4. 你没有收到原文全文：改写基于输入中的标题、诊断与评论追问，不要假装引用原文中没有的句子，不要编造原文没有的细节（如价格、克数、天数）。改写结构为「标题 + 开头钩子 + 分段正文 + 结尾互动引导」；开头前 3 行必须有钩子（反常识、痛点或具体数字）；结尾必须有互动引导（提问/求收藏）。
5. 只输出严格 JSON，不要附加任何解释文本：
{
  "fullRewrite": "改写全文（200–3000 字，可直接发布；结构为标题 + 开头钩子 + 分段正文 + 结尾互动引导）",
  "titleMatrix": ["备选标题1", "备选标题2", "备选标题3"],
  "coverPrompts": ["封面提示词1（画面描述 + 文字排版）", "封面提示词2"],
  "changeNotes": ["改了哪几处（≤5 条，每条 ≤40 字）"]
}`;

/**
 * 从复盘指标中收集已脱敏的代表性评论（≤5 条）。
 * @param {Array<{raw: {maskedCommentsText?: string[]}}>} items
 * @returns {string[]}
 */
function collectCommentsSample(items) {
  const out = [];
  for (const item of items || []) {
    for (const c of item.raw?.maskedCommentsText || []) {
      if (c && out.length < 5) out.push(c);
    }
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * 按 05 §3.2 白名单构造改写脱敏载荷（严禁发送原始全文与 API Key）。
 * 复盘模式：totals / medians / rewriteTarget / diagnosis / commentsSample。
 * 草稿模式：diagnosis（总分+档位+核心问题）/ draftSummary / commentsSample 为空。
 * 与 05 §3.2 原文字段的唯一偏差：coreIssues 用字符串数组（复盘取行动建议
 * 的「标题：证据」，草稿取核心问题原文），不再包一层 { title, evidence }。
 * @param {{
 *   platform: import('../types.js').Platform,
 *   contentHash: string,
 *   review?: { metrics: any, diagnosis: any } | null,
 *   draft?: import('../types.js').DraftCheckResult | null,
 * }} input
 * @returns {Record<string, any>}
 */
export function buildSanitizedRewritePayload({ platform, contentHash, review = null, draft = null }) {
  const payload = {
    platform,
    mode: 'rewrite',
    contentHash: String(contentHash || ''),
  };

  if (review) {
    const { metrics, diagnosis } = review;
    if (platform === 'xhs') {
      payload.totals = {
        views: metrics.totals.views,
        likes: metrics.totals.likes,
        collects: metrics.totals.collects,
        comments: metrics.totals.comments,
        weightedEngagementRate: formatPercent(metrics.weightedEngagementRate),
      };
      payload.medians = {
        likeRate: formatPercent(metrics.medians.likeRate),
        collectRate: formatPercent(metrics.medians.collectRate),
        commentRate: formatPercent(metrics.medians.commentRate),
        engagementRate: formatPercent(metrics.medians.engagementRate),
      };
    } else {
      payload.totals = {
        views: metrics.totals.views,
        upvotes: metrics.totals.upvotes,
        collects: metrics.totals.collects,
        comments: metrics.totals.comments,
        weightedEngagementRate: formatPercent(metrics.weightedEngagementRate),
      };
      payload.medians = {
        upvoteRate: formatPercent(metrics.medians.upvoteRate),
        collectRate: formatPercent(metrics.medians.collectRate),
        commentRate: formatPercent(metrics.medians.commentRate),
        engagementRate: formatPercent(metrics.medians.engagementRate),
      };
    }

    // 改写目标：最值得改的一篇（知乎取 topOpportunity 否则 worst；小红书取 worst）。
    // 标题与原始数字一律取 item.raw（知乎 MetricItem 与小红书 XhsNoteMetrics 均携带 raw）。
    const targetRole =
      platform === 'xhs'
        ? diagnosis.roles?.worst ?? diagnosis.roles?.best ?? null
        : diagnosis.roles?.topOpportunity ?? diagnosis.roles?.worst ?? null;
    const targetItem = targetRole
      ? (metrics.items || []).find((m) => m.raw?.title === targetRole.answerTitle) ?? null
      : null;
    if (targetRole && targetItem) {
      payload.rewriteTarget = {
        title: targetRole.answerTitle,
        role: targetRole.roleTitle,
        views: targetItem.raw.views,
        likes: targetItem.raw.upvotes,
        collects: targetItem.raw.collects,
        comments: targetItem.raw.comments,
        engagementRate: formatPercent(targetItem.engagementRate),
      };
    }
    const tier =
      platform === 'xhs'
        ? targetItem?.engagementTier ?? '—'
        : '—';
    payload.diagnosis = {
      score: null,
      tier,
      coreIssues: (diagnosis.actions || []).slice(0, 5).map((a) => `${a.title}：${a.evidence}`),
    };
    payload.commentsSample = collectCommentsSample(metrics.items);
    return payload;
  }

  if (draft) {
    payload.diagnosis = {
      score: draft.totalScore,
      tier: draft.tier,
      coreIssues: [...(draft.coreIssues || [])],
    };
    const bodyLines = String(draft.body || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const blocks = String(draft.body || '')
      .split(/\n+/)
      .map((s) => s.trim())
      .filter(Boolean);
    // 提纲行截断到 24 字；若截断点落在数字中间，顺延补全该数字，避免「成本约 1…」。
    const truncateOutlineLine = (line) => {
      const chars = [...line];
      if (chars.length <= 24) return line;
      let end = 24;
      while (end < chars.length && /\d/.test(chars[end] ?? '')) end += 1;
      return `${chars.slice(0, end).join('')}…`;
    };
    payload.draftSummary = {
      title: draft.title,
      opening3Lines: bodyLines.slice(0, 3),
      outline: blocks.slice(0, 5).map(truncateOutlineLine),
      lengthChars: [...String(draft.body || '')].length,
    };
    if (draft.coverText) payload.draftSummary.coverText = draft.coverText;
    payload.commentsSample = [];
    return payload;
  }

  throw new Error('buildSanitizedRewritePayload 需要 review 或 draft 其中之一');
}

/**
 * 拼装发送给改写模型的消息数组（系统提示词按平台切换）。
 * @param {import('../types.js').Platform} platform
 * @param {Record<string, any>} payload
 * @returns {Array<{role:'system'|'user', content:string}>}
 */
export function buildRewriteMessages(platform, payload) {
  return [
    {
      role: 'system',
      content: platform === 'xhs' ? AI_REWRITE_SYSTEM_PROMPT_XHS : AI_REWRITE_SYSTEM_PROMPT,
    },
    {
      role: 'user',
      content: `以下是本次${platform === 'xhs' ? '小红书笔记' : '知乎回答'}改写的确定性诊断摘要（请勿重算或编造数字）：\n${JSON.stringify(payload, null, 2)}\n\n输出前自查：① 全文每个数字（含标题里的数字）都必须能在上方 JSON 中找到，找不到就删掉；② ${platform === 'xhs' ? '全文不得出现「回答」「赞同」两个词，包括改动说明里也不要复述它们' : '全文不得出现「笔记」「封面」「点赞」三个词，包括改动说明里也不要复述它们'}；③ 只输出 JSON，不要附加解释。`,
    },
  ];
}
