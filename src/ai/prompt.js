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
// 严格 JSON 输出 RewriteResult。草稿模式发送脱敏后的原文全文（maskedOriginalText，
// <draft> 包裹，上限 4500 字，超长按首 1500 + 问题段 + 尾 1000 截断）；
// 复盘模式无原文正文字段，省略 maskedOriginalText。
// ---------------------------------------------------------------------------

/** AI 改写全量脱敏占位标记。 */
export const AI_MASK_PLACEHOLDER = '[已脱敏]';

/** 含敏感查询参数（token/key/pwd/password/auth/code/sign 等）的私密链接正则。 */
export const AI_PRIVATE_URL_RE =
  /https?:\/\/[^\s"'<>（）()【】\[\]，。；！？、]*[?&#](?:token|access_token|refresh_token|id_token|api_?key|key|secret|pwd|password|passwd|auth|authorization|code|sign|signature|sig|session|sessid|ticket)=[^\s"'<>（）()【】\[\]，。；！？、]+/gi;

/**
 * 供 maskTextForAiRewrite 与 verifier.findPiiLeaks 共用的隐私正则集合（邮箱、身份证号、手机号、微信号形态）。
 * 顺序：邮箱与身份证号优先于手机号，带标签微信号优先于 wx_/wxid_ 前缀，避免局部误切或重复命中。
 */
export const AI_PII_PATTERNS = Object.freeze([
  // 邮箱地址（不匹配已部分打码的 al***@example.com）
  /(?<![a-zA-Z0-9._%+-])[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?![a-zA-Z0-9.-])/g,
  // 15/18 位中国大陆身份证号
  /(?<![\dA-Za-z])(?:[1-9]\d{16}[\dXx]|[1-9]\d{14})(?![\dA-Za-z])/g,
  // 中国大陆手机号（连续 11 位或 3-4-4 连字符形式；不误伤 10086、400 电话、年份、短号）
  /(?<!\d)(?:1[3-9]\d-\d{4}-\d{4}|1[3-9]\d{9})(?!\d)/g,
  // 带标签的微信号（微信号/微信/vx/v信/wechat：xxx，账号须以字母开头避免误伤中文说明或 [已脱敏]）
  /(?:微信号\s*[：:]?|(?:微信|vx号?|v信|wechat)\s*[：:])\s*[a-zA-Z][a-zA-Z0-9_-]{3,23}/gi,
  // wxid_xxx / wx_xxx 形态微信号
  /(?<![a-zA-Z0-9_])(?:wxid|wx)_[a-zA-Z0-9_-]{3,32}(?![a-zA-Z0-9_-])/gi,
]);

/**
 * 供付费改写使用的严格脱敏函数：将手机号、邮箱、身份证号、微信号、含 token 类参数的私密链接
 * 整个替换为 `[已脱敏]`（不保留局部数字，与 parser.js 的 maskSensitiveText 区分）。
 * @param {string} text
 * @returns {string}
 */
export function maskTextForAiRewrite(text) {
  if (typeof text !== 'string' || !text) return '';
  let masked = text.replace(new RegExp(AI_PRIVATE_URL_RE.source, AI_PRIVATE_URL_RE.flags), AI_MASK_PLACEHOLDER);
  for (const pattern of AI_PII_PATTERNS) {
    masked = masked.replace(new RegExp(pattern.source, pattern.flags), AI_MASK_PLACEHOLDER);
  }
  return masked;
}

/**
 * 用 `<draft>` 标签包裹脱敏后的原文，并对正文内的 `<draft>`/`</draft>` 做中和防注入。
 * @param {string} text
 * @returns {string}
 */
export function wrapDraftTag(text) {
  const safe = String(text || '').replace(/<\/?draft>/gi, '[draft]');
  return `<draft>\n${safe}\n</draft>`;
}

/**
 * 剥离外层 `<draft>` 标签，返回正文内容（未包裹时原样返回）。
 * @param {string} text
 * @returns {string}
 */
export function unwrapDraftTag(text) {
  if (typeof text !== 'string') return '';
  let s = text;
  if (s.startsWith('<draft>\n')) {
    s = s.slice('<draft>\n'.length);
  } else if (s.startsWith('<draft>\r\n')) {
    s = s.slice('<draft>\r\n'.length);
  } else if (s.startsWith('<draft>')) {
    s = s.slice('<draft>'.length);
  }
  if (s.endsWith('\n</draft>')) {
    s = s.slice(0, -'\n</draft>'.length);
  } else if (s.endsWith('\r\n</draft>')) {
    s = s.slice(0, -'\r\n</draft>'.length);
  } else if (s.endsWith('</draft>')) {
    s = s.slice(0, -'</draft>'.length);
  }
  return s;
}

/** 改写模型配置（详细设计 05 §3.4）：创造性 0.7，输入截断 ≤4500 字。 */
export const REWRITE_MODEL_CONFIG = Object.freeze({
  temperature: 0.7,
  maxTokens: 8000,
  maxInputChars: 4500,
});

const TRUNCATE_HEAD_BUDGET = 1500;
const TRUNCATE_TAIL_BUDGET = 1000;
const TRUNCATE_OMIT_MARKER = '\n[略]\n';

/**
 * 提取文本关键词集合（中文连续二元词 + 英文/数字词，去重），用于计算段落与 coreIssues 的相关度。
 * @param {string} text
 * @returns {Set<string>}
 */
function extractKeywords(text) {
  /** @type {Set<string>} */
  const tokens = new Set();
  if (typeof text !== 'string' || !text) return tokens;

  const asciiMatches = text.match(/[a-zA-Z0-9_]{2,}/g);
  if (asciiMatches) {
    for (const w of asciiMatches) tokens.add(w.toLowerCase());
  }

  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = [...run];
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.add(chars[i] + chars[i + 1]);
      }
    }
  }
  return tokens;
}

/**
 * 按 Unicode 码点（`[...str].length`）截取字符串。
 * @param {string} str
 * @param {number} start
 * @param {number} [end]
 * @returns {string}
 */
function sliceCodePoints(str, start, end) {
  return [...str].slice(start, end).join('');
}

/**
 * 截断脱敏后的原文（上限 4500 字，按 `[...str].length` 计）。
 * - ≤4500 字：原样返回，`isTruncated: false`。
 * - >4500 字：按「首 1500 字 + 与 coreIssues 相关度最高的问题段 + 尾 1000 字」拼接，
 *   首尾尽量在段落边界切分，被省略处用单独一行 `[略]` 连接，总长 ≤4500 字，`isTruncated: true`。
 * @param {string} maskedText
 * @param {string[]} [coreIssues=[]]
 * @returns {{ text: string, isTruncated: boolean }}
 */
export function truncateOriginalText(maskedText, coreIssues = []) {
  const maxChars = REWRITE_MODEL_CONFIG.maxInputChars;
  const normalized = String(maskedText || '').replace(/\r\n?/g, '\n');
  if ([...normalized].length <= maxChars) {
    return { text: normalized, isTruncated: false };
  }

  const paragraphs = normalized.split(/\n+/).filter((p) => p.length > 0);
  if (paragraphs.length === 0) {
    return { text: sliceCodePoints(normalized, 0, maxChars), isTruncated: true };
  }

  // 1. 首段（≤1500 字，尽量在段落边界切）
  /** @type {string[]} */
  const headParts = [];
  let headLen = 0;
  let headEndIdx = 0;
  let headSliced = false;

  for (let i = 0; i < paragraphs.length; i += 1) {
    const pLen = [...paragraphs[i]].length;
    const added = headParts.length === 0 ? pLen : pLen + 1;
    if (headLen + added <= TRUNCATE_HEAD_BUDGET) {
      headParts.push(paragraphs[i]);
      headLen += added;
      headEndIdx = i + 1;
    } else {
      break;
    }
  }

  let headText = '';
  if (headParts.length > 0) {
    headText = headParts.join('\n');
  } else {
    headText = sliceCodePoints(paragraphs[0], 0, TRUNCATE_HEAD_BUDGET);
    headEndIdx = 1;
    headSliced = true;
  }

  // 2. 尾段（≤1000 字，尽量在段落边界切）
  /** @type {string[]} */
  const tailParts = [];
  let tailLen = 0;
  let tailStartIdx = paragraphs.length;
  let tailSliced = false;

  for (let i = paragraphs.length - 1; i >= headEndIdx; i -= 1) {
    const pLen = [...paragraphs[i]].length;
    const added = tailParts.length === 0 ? pLen : pLen + 1;
    if (tailLen + added <= TRUNCATE_TAIL_BUDGET) {
      tailParts.push(paragraphs[i]);
      tailLen += added;
      tailStartIdx = i;
    } else {
      break;
    }
  }

  let tailText = '';
  if (tailParts.length > 0) {
    tailParts.reverse();
    tailText = tailParts.join('\n');
  } else if (headEndIdx < paragraphs.length) {
    const lastP = paragraphs[paragraphs.length - 1];
    const lastLen = [...lastP].length;
    tailText = sliceCodePoints(lastP, Math.max(0, lastLen - TRUNCATE_TAIL_BUDGET));
    tailStartIdx = paragraphs.length - 1;
    tailSliced = true;
  } else {
    // 只有单段超长文本
    const onlyP = paragraphs[0];
    const onlyLen = [...onlyP].length;
    tailText = sliceCodePoints(onlyP, Math.max(TRUNCATE_HEAD_BUDGET, onlyLen - TRUNCATE_TAIL_BUDGET));
    tailStartIdx = 1;
    tailSliced = true;
  }

  // 3. 中间问题段：按与 coreIssues 的去重关键词交集数降序挑选
  const issueText = Array.isArray(coreIssues) ? coreIssues.filter(Boolean).join('\n') : '';
  const issueTokens = extractKeywords(issueText);

  /** @type {Array<{ idx: number, text: string, score: number }>} */
  const candidates = [];
  if (issueTokens.size > 0 && headEndIdx < tailStartIdx) {
    for (let idx = headEndIdx; idx < tailStartIdx; idx += 1) {
      const pTokens = extractKeywords(paragraphs[idx]);
      let overlap = 0;
      for (const tok of pTokens) {
        if (issueTokens.has(tok)) overlap += 1;
      }
      if (overlap > 0) {
        candidates.push({ idx, text: paragraphs[idx], score: overlap });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
  }

  /**
   * 按原始段落顺序拼接首段、选中的问题段与尾段，省略处用单独一行 `[略]` 连接。
   * @param {Array<{ idx: number, text: string, sliced?: boolean }>} chosen
   * @returns {string}
   */
  const assemble = (chosen) => {
    const ordered = [...chosen].sort((a, b) => a.idx - b.idx);
    if (ordered.length === 0) {
      return `${headText}${TRUNCATE_OMIT_MARKER}${tailText}`;
    }
    let out = headText;
    let prevEndIdx = headEndIdx;
    let prevSliced = headSliced;

    for (const seg of ordered) {
      const needOmit = prevSliced || seg.idx > prevEndIdx;
      out += (needOmit ? TRUNCATE_OMIT_MARKER : '\n') + seg.text;
      prevEndIdx = seg.idx + 1;
      prevSliced = Boolean(seg.sliced);
    }

    const needTailOmit = prevSliced || tailSliced || tailStartIdx > prevEndIdx;
    out += (needTailOmit ? TRUNCATE_OMIT_MARKER : '\n') + tailText;
    return out;
  };

  /** @type {Array<{ idx: number, text: string, sliced?: boolean }>} */
  const selected = [];
  for (const cand of candidates) {
    const trial = [...selected, { idx: cand.idx, text: cand.text }];
    if ([...assemble(trial)].length <= maxChars) {
      selected.push({ idx: cand.idx, text: cand.text });
    }
  }

  // 若单个高相关问题段本身过长导致未选中任何中间段，则在剩余预算内截入该最相关问题段
  if (selected.length === 0 && candidates.length > 0) {
    const top = candidates[0];
    const baseOverhead =
      [...headText].length + [...tailText].length + [...TRUNCATE_OMIT_MARKER].length * 2;
    const remain = maxChars - baseOverhead;
    if (remain >= 50) {
      selected.push({
        idx: top.idx,
        text: sliceCodePoints(top.text, 0, remain),
        sliced: true,
      });
    }
  }

  const finalText = assemble(selected);
  return { text: finalText, isTruncated: true };
}

export const AI_REWRITE_SYSTEM_PROMPT = `你是一位熟悉知乎内容生态的回答改写顾问。输入 JSON 包含诊断摘要与脱敏后的原文全文（maskedOriginalText 字段，<draft> 标签内，[已脱敏] 为脱敏标记），任务是把其中最值得改的一篇改写成可直接发布的版本（若输入中无 maskedOriginalText 字段，则基于诊断摘要、标题与评论追问进行改写）。
必须严格遵守以下规则：
1. 你只做语义改写，不重新计算任何比率、总数或排名。引用的每个数字（含百分比）必须与输入 JSON 中的数字完全一致，严禁新增原文没有的数字/时间/金额，禁止使用“约X%”“XX%”等占位符数字。
2. 禁止编造任何出处、政策、报告、官方文件或内部统计类信源；若某处确实需要信源而输入没有提供，写「请补充真实出处」，不要编一个。
3. 全程使用知乎术语（回答、问题标题、阅读、赞同、收藏、评论、收赞比、编辑原回答），禁止出现「笔记」「封面」「点赞」等其他平台术语。
4. 基于 <draft> 保留人设、事实与案例，按诊断出的问题逐段改写；保留原回答的论点结构，先给结论再展开，开头前 3 行必须包含核心结论；补信源占位时写「请补充真实出处」而不是编一个。
5. 保留 [已脱敏] 标记，禁止虚构隐私内容（不得编造手机号、邮箱、微信号等）。
6. 只输出严格 JSON，不要附加任何解释文本：
{
  "fullRewrite": "改写全文（字数按本次任务消息中的要求，可直接发布；结构为新版开头 + 分段正文 + 结尾）",
  "titleMatrix": ["备选标题1", "备选标题2", "备选标题3"],
  "coverPrompts": ["首图提示词1（画面描述 + 文字排版）", "首图提示词2"],
  "changeNotes": ["改了哪几处（≤5 条，每条 ≤40 字）"]
}`;

export const AI_REWRITE_SYSTEM_PROMPT_XHS = `你是一位熟悉小红书内容生态的笔记改写顾问。输入 JSON 包含诊断摘要与脱敏后的原文全文（maskedOriginalText 字段，<draft> 标签内，[已脱敏] 为脱敏标记），任务是把其中最值得改的一篇改写成可直接发布的版本（若输入中无 maskedOriginalText 字段，则基于诊断摘要、标题与评论追问进行改写）。
必须严格遵守以下规则：
1. 你只做语义改写，不重新计算任何比率、总数或排名。引用的每个数字（含百分比）必须与输入 JSON 中的数字完全一致，严禁新增原文没有的数字/时间/金额，禁止使用“约X%”“XX%”等占位符数字。
2. 禁止编造任何出处、政策、报告、官方文件或内部统计类信源；若某处确实需要信源而输入没有提供，写「请补充真实出处」，不要编一个。
3. 全程使用小红书术语（笔记、标题、封面、正文、点赞、收藏、评论），禁止出现「回答」「赞同」等其他平台术语。
4. 基于 <draft> 保留人设、事实与案例，按诊断出的问题逐段改写；改写结构为「标题 + 开头钩子 + 分段正文 + 结尾互动引导」，开头前 3 行必须有钩子（反常识、痛点或具体数字），结尾必须有互动引导（提问/求收藏）。
5. 保留 [已脱敏] 标记，禁止虚构隐私内容（不得编造手机号、邮箱、微信号等）。
6. 只输出严格 JSON，不要附加任何解释文本：
{
  "fullRewrite": "改写全文（字数按本次任务消息中的要求，可直接发布；结构为标题 + 开头钩子 + 分段正文 + 结尾互动引导）",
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
 * 按 05 §3.2 白名单构造改写脱敏载荷（严禁发送 API Key、未脱敏隐私或本地历史全库）。
 * 复盘模式：totals / medians / rewriteTarget / diagnosis / commentsSample（无正文字段，省略 maskedOriginalText）。
 * 草稿模式：diagnosis（总分+档位+核心问题）/ draftSummary / commentsSample 为空；
 * 当传入 originalText 时，新增 maskedOriginalText（严格脱敏 + ≤4500 字截断 + `<draft>` 包裹）与 isTruncated。
 * @param {{
 *   platform: import('../types.js').Platform,
 *   contentHash: string,
 *   review?: { metrics: any, diagnosis: any } | null,
 *   draft?: import('../types.js').DraftCheckResult | null,
 *   originalText?: string,
 * }} input
 * @returns {Record<string, any>}
 */
export function buildSanitizedRewritePayload({
  platform,
  contentHash,
  review = null,
  draft = null,
  originalText = undefined,
}) {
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
      coreIssues: (draft.coreIssues || []).map((issue) => maskTextForAiRewrite(String(issue || ''))),
    };
    const maskedDraftBody = maskTextForAiRewrite(String(draft.body || ''));
    const bodyLines = maskedDraftBody
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const blocks = maskedDraftBody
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
      title: maskTextForAiRewrite(String(draft.title || '')),
      opening3Lines: bodyLines.slice(0, 3),
      outline: blocks.slice(0, 5).map(truncateOutlineLine),
      lengthChars: [...String(draft.body || '')].length,
    };
    if (draft.coverText) payload.draftSummary.coverText = maskTextForAiRewrite(String(draft.coverText));
    if (typeof originalText === 'string' && originalText.trim().length > 0) {
      const maskedOriginal = maskTextForAiRewrite(originalText);
      const { text: truncatedText, isTruncated } = truncateOriginalText(
        maskedOriginal,
        payload.diagnosis.coreIssues,
      );
      payload.maskedOriginalText = wrapDraftTag(truncatedText);
      payload.isTruncated = isTruncated;
    }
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
  const hasOriginalText =
    typeof payload?.maskedOriginalText === 'string' && payload.maskedOriginalText.length > 0;
  const originalNote = hasOriginalText
    ? '（JSON 中的 maskedOriginalText 即脱敏后的原文全文，改写以它为准，请保留其中的 [已脱敏] 标记）'
    : '';
  // 长度目标：与核验器（verifier.js 0.6–2.0 倍 + 200–3000 字）一致的实际窗口。
  // 若只写“200–3000 字”，模型不知道核验暗中卡 2 倍，短原文必失败。
  let lengthItem = '';
  if (hasOriginalText) {
    const origLen = [...unwrapDraftTag(payload.maskedOriginalText)].length;
    const lo = Math.max(200, Math.ceil(origLen * 0.6));
    const hi = Math.min(3000, Math.floor(origLen * 2.0));
    // 原文 <100 字时 lo > hi：核验的 200 字下限与 2 倍上限无解，短原文必不过核验
    //（需另行放宽核验器，此处只给模型最紧的上限）。
    lengthItem =
      lo <= hi ? `④ fullRewrite 字数控制在 ${lo}–${hi} 字` : `④ fullRewrite 字数控制在 ${hi} 字以内`;
  }
  return [
    {
      role: 'system',
      content: platform === 'xhs' ? AI_REWRITE_SYSTEM_PROMPT_XHS : AI_REWRITE_SYSTEM_PROMPT,
    },
    {
      role: 'user',
      content: `以下是本次${platform === 'xhs' ? '小红书笔记' : '知乎回答'}改写的确定性诊断摘要${originalNote}（请勿重算或编造数字）：\n${JSON.stringify(payload, null, 2)}\n\n输出前自查：① 全文每个数字（含标题里的数字）都必须能在上方 JSON 中找到，找不到就删掉；② ${platform === 'xhs' ? '全文不得出现「回答」「赞同」两个词，包括改动说明里也不要复述它们' : '全文不得出现「笔记」「封面」「点赞」三个词，包括改动说明里也不要复述它们'}；③ 只输出 JSON，不要附加解释。${lengthItem ? `；${lengthItem}` : ''}`,
    },
  ];
}
