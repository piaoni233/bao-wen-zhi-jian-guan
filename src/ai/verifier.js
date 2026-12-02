// @ts-check

import { AI_PII_PATTERNS, AI_PRIVATE_URL_RE, unwrapDraftTag } from './prompt.js';

/**
 * AI 输出确定性核验器（详细设计 §7.5）
 * 防幻觉防线：
 * 1. 比对 AI 文本引用的数字是否存在于确定性计算载荷中，并拦截“约X%”等占位符数字；
 * 2. 比对 AI 文本中“参考自/基于/根据……公示/政策/报告/统计/文件/规定/数据”等出处表述是否真实存在于输入载荷中；
 * 3. 非阻塞检查 overallInsight 是否覆盖了输入 totals 汇总数字。
 */

const PLACEHOLDER_NUMERIC_RE =
  /(?<![A-Za-z])(?:(?:约|达|超|仅|近)\s*)?(?:[\[【(（]\s*[XxYyNn?？]{1,3}\s*[\]】)）]|[XxYyNn?？]{1,3})\s*(?:%|倍|万|千)/g;

const SOURCE_CITE_CUE_RE =
  /(?:参考自|来源于|源自|出自|引自|摘自|援引自|根据|基于|(?<!作为|缺少|缺乏|没有|无)依据|参照|(?<![数论证凭单收票占根依])据)\s*([^，。；！？\n\r]+)/g;

const SOURCE_TYPE_KEYWORD_RE =
  /(?:公示|公告|政策|报告|白皮书|蓝皮书|内部统计|内部数据|内部资料|统计|调研|调查|文件|规定|通知|指南|年鉴|公报|榜单|指数|数据|来源|出处|官网|官方)/g;

const EXTERNAL_AUTHORITY_OR_DOC_RE =
  /(?:公示|公告|政策|报告|白皮书|蓝皮书|内部统计|内部数据|内部资料|调研|调查|文件|规定|通知|指南|年鉴|公报|榜单|指数|官方|官网|人社|工信|教育|财政|统计局|发改委|卫健委|国务院|省厅|部门|协会|研究院|机构|行业)/;

const SELF_REF_DATA_RE =
  /^(?:当前|本批|本次|本期|以上|上述|前文|已有|现有|输入|原始|实际|您的?|你的?|该篇|这(?:些|几篇|\d+篇)?|评论区?|回答|复盘|互动|表现|后台|确定性|计算|汇总|总览|批内)+(?:的)?(?:复盘|互动|表现|统计|汇总|基础|核心|全部|所有|评论|回答)?(?:数据|统计|结果|指标|情况|信息)$/;

const BRACKETED_FAKE_SOURCE_RE = /[\[【]([^\]】\n]{2,40})[\]】]/g;

/**
 * 归一化文本以便进行信源子串比对（忽略空白、常见括弧与 ASCII 大小写）。
 * @param {string} str
 * @returns {string}
 */
function normalizeForSourceMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s[\]【】《》“”"'‘’()（）]/g, '');
}

/**
 * 向允许集合注册数字及其等效写法（整数、去尾零、千分位、带/不带百分号）。
 * @param {Set<string>} set
 * @param {string} rawToken
 */
function addNumericVariants(set, rawToken) {
  const cleaned = rawToken.trim().replace(/,/g, '');
  if (!cleaned) return;
  const isPct = cleaned.endsWith('%');
  const numPart = isPct ? cleaned.slice(0, -1) : cleaned;
  if (!/^\d+(?:\.\d+)?$/.test(numPart)) return;

  const num = Number(numPart);
  if (!Number.isFinite(num)) return;

  const variants = new Set([numPart, String(num)]);
  if (numPart.includes('.')) {
    const trimmedZero = numPart.replace(/\.?0+$/, '');
    if (trimmedZero) variants.add(trimmedZero);
  }
  if (Number.isInteger(num)) {
    variants.add(num.toLocaleString('en-US'));
  }

  for (const v of variants) {
    if (isPct) {
      set.add(`${v}%`);
      set.add(v);
    } else {
      set.add(v);
    }
  }
}

/**
 * 从脱敏载荷中收集所有允许引用的数字字符串集合。
 * @param {any} payload
 * @returns {Set<string>}
 */
export function collectAllowedNumbers(payload) {
  /** @type {Set<string>} */
  const allowed = new Set();

  /** @param {any} node */
  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'number') {
      addNumericVariants(allowed, String(node));
      return;
    }
    if (typeof node === 'string') {
      const matches = node.match(/\d[\d,]*(?:\.\d+)?%?/g);
      if (matches) {
        for (const m of matches) {
          addNumericVariants(allowed, m);
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === 'object') {
      for (const val of Object.values(node)) walk(val);
    }
  }

  walk(payload);
  return allowed;
}

/**
 * 从脱敏载荷中收集归一化后的文本语料，用于核验 AI 提及的信源出处是否真实存在于输入中。
 * @param {any} payload
 * @returns {string}
 */
export function collectAllowedSourceCorpus(payload) {
  /** @type {string[]} */
  const chunks = [];

  /** @param {any} node */
  function walk(node) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      chunks.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (typeof node === 'object') {
      for (const val of Object.values(node)) walk(val);
    }
  }

  walk(payload);
  return normalizeForSourceMatch(chunks.join('\n'));
}

/**
 * 判断提取出的数字实体在上下文中是否属于非指标数字（年份、序数、篇幅描述等）。
 * @param {string} text
 * @param {number} index
 * @param {string} token
 * @returns {boolean}
 */
function isNonMetricContext(text, index, token) {
  if (token.endsWith('%')) return false;
  const before = text.slice(Math.max(0, index - 4), index);
  const after = text.slice(index + token.length, index + token.length + 4);

  // 年份如 2026 年 / 2025年 / 2025-2026年
  if (/^(?:19|20)\d{2}$/.test(token)) {
    const yearAfter = text.slice(index + token.length, index + token.length + 12);
    if (/^(?:\s*年|\s*[-–—~至到]\s*(?:19|20)\d{2}\s*年)/.test(yearAfter)) {
      return true;
    }
  }
  // 序数词与排版引用：第 1 条、前 3 行、20 行、1. / 2、
  if (/(第|前|后|近|约|每)\s*$/.test(before)) return true;
  if (/^\s*(行|条|步|点|类|种|个|篇|段|字|分钟|小时|天|周|月|年|倍)/.test(after) && Number(token.replace(/,/g, '')) <= 50) {
    return true;
  }
  if ((index === 0 || /[\n\s]/.test(before.slice(-1))) && /^[.、)]/.test(after)) return true;

  return false;
}

/**
 * 提取单段文本中未被允许集合覆盖的数字实体及占位符数字（如“约X%”）。
 * @param {string} text
 * @param {Set<string>} allowed
 * @returns {string[]}
 */
export function findUnverifiedTokensInText(text, allowed) {
  if (typeof text !== 'string' || !text) return [];
  /** @type {string[]} */
  const unverified = [];
  const re = /\d[\d,]*(?:\.\d+)?%?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const token = m[0];
    if (isNonMetricContext(text, m.index, token)) continue;
    const norm = token.replace(/,/g, '');
    const isPct = norm.endsWith('%');
    const numericVal = isPct ? norm.slice(0, -1) : norm;
    const trimmed = numericVal.includes('.') ? numericVal.replace(/\.?0+$/, '') : numericVal;
    const key1 = isPct ? `${numericVal}%` : numericVal;
    const key2 = isPct ? `${trimmed}%` : trimmed;

    if (!allowed.has(token) && !allowed.has(key1) && !allowed.has(key2)) {
      unverified.push(token);
    }
  }

  PLACEHOLDER_NUMERIC_RE.lastIndex = 0;
  while ((m = PLACEHOLDER_NUMERIC_RE.exec(text)) !== null) {
    const token = m[0].trim();
    if (token && !allowed.has(token)) {
      unverified.push(token);
    }
  }

  return unverified;
}

/**
 * 清理出处片段尾部不成对的引号或括号。
 * @param {string} str
 * @returns {string}
 */
function trimUnmatchedClosingDelimiters(str) {
  let out = str.trim();
  const pairs = [
    ['“', '”'],
    ['"', '"'],
    ['‘', '’'],
    ['（', '）'],
    ['(', ')'],
    ['[', ']'],
    ['【', '】'],
    ['《', '》'],
  ];
  let changed = true;
  while (changed && out.length > 0) {
    changed = false;
    for (const [open, close] of pairs) {
      if (out.endsWith(close)) {
        const openCount = open === close ? (out.split(open).length - 1) % 2 : out.split(open).length - 1;
        const closeCount = out.split(close).length - 1;
        if ((open === close && openCount === 1) || (open !== close && closeCount > openCount)) {
          out = out.slice(0, -1).trim();
          changed = true;
        }
      }
    }
  }
  return out;
}

/**
 * 提取单段文本中未在输入载荷里出现过的信源出处表述。
 * 仅标记“引用了输入里没有的出处”，不误伤输入中真实存在的出处或对本批数据的自指表述。
 * @param {string} text
 * @param {string} allowedCorpus
 * @returns {string[]}
 */
export function findUnverifiedSourceClaims(text, allowedCorpus) {
  if (typeof text !== 'string' || !text) return [];
  /** @type {string[]} */
  const unverified = [];
  /** @type {Array<{start:number, end:number}>} */
  const coveredSpans = [];

  SOURCE_CITE_CUE_RE.lastIndex = 0;
  let m;
  while ((m = SOURCE_CITE_CUE_RE.exec(text)) !== null) {
    const rawTail = trimUnmatchedClosingDelimiters(m[1]);
    if (!rawTail) continue;

    SOURCE_TYPE_KEYWORD_RE.lastIndex = 0;
    let kwMatch;
    let lastKwEnd = -1;
    while ((kwMatch = SOURCE_TYPE_KEYWORD_RE.exec(rawTail)) !== null) {
      lastKwEnd = kwMatch.index + kwMatch[0].length;
    }
    if (lastKwEnd === -1) continue;

    // 保留紧跟在信源关键词后的配对右括号（如 ]、】、》）
    let endIdx = lastKwEnd;
    while (endIdx < rawTail.length && /[\]】》”"）)]/.test(rawTail[endIdx])) {
      const ch = rawTail[endIdx];
      const prefix = rawTail.slice(0, endIdx);
      const hasMatchingOpen =
        (ch === ']' && prefix.includes('[')) ||
        (ch === '】' && prefix.includes('【')) ||
        (ch === '》' && prefix.includes('《')) ||
        (ch === '”' && prefix.includes('“')) ||
        (ch === '）' && prefix.includes('（')) ||
        (ch === ')' && prefix.includes('('));
      if (!hasMatchingOpen) break;
      endIdx += 1;
    }

    const claimedSource = trimUnmatchedClosingDelimiters(rawTail.slice(0, endIdx));
    if (claimedSource.length < 2) continue;

    const compactClaim = claimedSource.replace(/\s+/g, '');
    if (SELF_REF_DATA_RE.test(compactClaim)) continue;
    if (
      /^(?:评论区?|读者评论|本批|本次|当前|上述|以上)/.test(compactClaim) &&
      !EXTERNAL_AUTHORITY_OR_DOC_RE.test(compactClaim)
    ) {
      continue;
    }

    const beforeCue = text.slice(Math.max(0, m.index - 4), m.index);
    const afterClaim = rawTail.slice(endIdx);
    const isGenericUserAdvice =
      /(?:请|建议|可|需|需要|自行)\s*$/.test(beforeCue) &&
      /(?:自行|补充|核实|核对|填写|替换|注明|标注)/.test(afterClaim) &&
      !/(?:19|20)\d{2}|[Xx]{2}|某|[\[【《]|人社|工信|教育|财政|统计局/.test(claimedSource);
    if (isGenericUserAdvice) continue;

    const normClaim = normalizeForSourceMatch(claimedSource);
    if (!normClaim) continue;
    if (allowedCorpus && allowedCorpus.includes(normClaim)) {
      continue;
    }

    const claimStart = text.indexOf(claimedSource, m.index);
    if (claimStart >= 0) {
      coveredSpans.push({ start: claimStart, end: claimStart + claimedSource.length });
    }
    unverified.push(claimedSource);
  }

  // 兜底捕获独立出现的方括号占位出处（如 [XX省人社厅2025-2026年度通过率公示]）
  BRACKETED_FAKE_SOURCE_RE.lastIndex = 0;
  while ((m = BRACKETED_FAKE_SOURCE_RE.exec(text)) !== null) {
    const full = m[0];
    const inner = m[1].trim();
    if (!/^(?:[Xx]{1,3}|某)/.test(inner)) continue;
    if (!EXTERNAL_AUTHORITY_OR_DOC_RE.test(inner)) continue;

    const start = m.index;
    const end = start + full.length;
    if (coveredSpans.some((s) => start >= s.start && end <= s.end)) continue;

    const normInner = normalizeForSourceMatch(inner);
    if (normInner && allowedCorpus && allowedCorpus.includes(normInner)) continue;

    unverified.push(full);
  }

  return unverified;
}

/**
 * 对完整 AI 诊断输出执行信源出处核验。
 * @param {{overallInsight:string, commentReinterpretation:string[], rewriteSuggestions:import('../types.js').AiRewriteSuggestion[]}} aiContent
 * @param {any} payload
 * @returns {{hasUnverifiedSources:boolean, unverifiedSourceCount:number, unverifiedSources:string[]}}
 */
export function verifyAiOutputSources(aiContent, payload) {
  const allowedCorpus = collectAllowedSourceCorpus(payload);
  /** @type {string[]} */
  const allUnverified = [];

  allUnverified.push(...findUnverifiedSourceClaims(aiContent.overallInsight, allowedCorpus));
  for (const line of aiContent.commentReinterpretation || []) {
    allUnverified.push(...findUnverifiedSourceClaims(line, allowedCorpus));
  }
  for (const sug of aiContent.rewriteSuggestions || []) {
    allUnverified.push(...findUnverifiedSourceClaims(sug.diagnosis, allowedCorpus));
    allUnverified.push(...findUnverifiedSourceClaims(sug.concreteEdit, allowedCorpus));
  }

  return {
    hasUnverifiedSources: allUnverified.length > 0,
    unverifiedSourceCount: allUnverified.length,
    unverifiedSources: Array.from(new Set(allUnverified)),
  };
}

/**
 * 检查 overallInsight 是否引用了至少一个输入载荷 totals 中的总量/汇总数字。
 * @param {string} overallInsight
 * @param {any} payload
 * @returns {boolean}
 */
export function hasOverallTotalsReference(overallInsight, payload) {
  if (!payload || !payload.totals || typeof payload.totals !== 'object') {
    return true;
  }
  if (typeof overallInsight !== 'string' || !overallInsight.trim()) {
    return false;
  }

  /** @type {Set<string>} */
  const totalTokens = new Set();
  const t = payload.totals;
  for (const val of [t.views, t.upvotes, t.collects, t.comments, t.weightedEngagementRate]) {
    if (typeof val === 'number' || typeof val === 'string') {
      addNumericVariants(totalTokens, String(val));
    }
  }
  if (
    typeof t.upvotes === 'number' &&
    typeof t.collects === 'number' &&
    typeof t.comments === 'number'
  ) {
    addNumericVariants(totalTokens, String(t.upvotes + t.collects + t.comments));
  }
  if (totalTokens.size === 0) return true;

  const re = /\d[\d,]*(?:\.\d+)?%?/g;
  let m;
  while ((m = re.exec(overallInsight)) !== null) {
    const token = m[0];
    if (isNonMetricContext(overallInsight, m.index, token)) continue;
    const norm = token.replace(/,/g, '');
    const isPct = norm.endsWith('%');
    const numericVal = isPct ? norm.slice(0, -1) : norm;
    const trimmed = numericVal.includes('.') ? numericVal.replace(/\.?0+$/, '') : numericVal;
    const key1 = isPct ? `${numericVal}%` : numericVal;
    const key2 = isPct ? `${trimmed}%` : trimmed;
    if (totalTokens.has(token) || totalTokens.has(key1) || totalTokens.has(key2)) {
      return true;
    }
  }
  return false;
}

/**
 * 对完整 AI 诊断输出执行确定性数字、占位符与信源出处核验。
 * @param {{overallInsight:string, commentReinterpretation:string[], rewriteSuggestions:import('../types.js').AiRewriteSuggestion[]}} aiContent
 * @param {any} payload
 * @returns {import('../types.js').AiVerificationReport}
 */
export function verifyAiOutputNumbers(aiContent, payload) {
  const allowed = collectAllowedNumbers(payload);
  /** @type {string[]} */
  const allUnverified = [];

  allUnverified.push(...findUnverifiedTokensInText(aiContent.overallInsight, allowed));
  for (const line of aiContent.commentReinterpretation || []) {
    allUnverified.push(...findUnverifiedTokensInText(line, allowed));
  }
  for (const sug of aiContent.rewriteSuggestions || []) {
    allUnverified.push(...findUnverifiedTokensInText(sug.diagnosis, allowed));
    allUnverified.push(...findUnverifiedTokensInText(sug.concreteEdit, allowed));
  }

  const sourceReport = verifyAiOutputSources(aiContent, payload);
  const missingTotals = !hasOverallTotalsReference(aiContent.overallInsight, payload);

  return {
    hasUnverified: allUnverified.length > 0,
    unverifiedCount: allUnverified.length,
    unverifiedTokens: Array.from(new Set(allUnverified)),
    hasUnverifiedSources: sourceReport.hasUnverifiedSources,
    unverifiedSourceCount: sourceReport.unverifiedSourceCount,
    unverifiedSources: sourceReport.unverifiedSources,
    missingTotals,
  };
}

/**
 * 将一段纯文本切分为安全渲染片段，标记其中未核验数字/占位符及未核验信源出处（用于 DOM <mark> 安全渲染，防 XSS）。
 * @param {string} text
 * @param {string[]} unverifiedTokens
 * @param {string[]} [unverifiedSources=[]]
 * @returns {Array<{text:string, unverified:boolean, kind?:'number'|'source'}>}
 */
export function splitTextWithUnverifiedMarks(text, unverifiedTokens, unverifiedSources = []) {
  const hasTokens = Boolean(unverifiedTokens && unverifiedTokens.length > 0);
  const hasSources = Boolean(unverifiedSources && unverifiedSources.length > 0);
  if (!text || (!hasTokens && !hasSources)) {
    return [{ text: text || '', unverified: false }];
  }

  /** @type {Array<{start:number, end:number, kind:'number'|'source'}>} */
  const spans = [];

  if (hasSources) {
    const sortedSources = [...unverifiedSources]
      .filter((s) => typeof s === 'string' && s.length > 0)
      .sort((a, b) => b.length - a.length);
    for (const src of sortedSources) {
      let fromIdx = 0;
      while (fromIdx < text.length) {
        const idx = text.indexOf(src, fromIdx);
        if (idx === -1) break;
        spans.push({ start: idx, end: idx + src.length, kind: 'source' });
        fromIdx = idx + src.length;
      }
    }
  }

  if (hasTokens) {
    const tokenSet = new Set(unverifiedTokens);
    const numRe = /\d[\d,]*(?:\.\d+)?%?/g;
    let m;
    while ((m = numRe.exec(text)) !== null) {
      const token = m[0];
      if (!tokenSet.has(token) || isNonMetricContext(text, m.index, token)) {
        continue;
      }
      spans.push({ start: m.index, end: m.index + token.length, kind: 'number' });
    }

    PLACEHOLDER_NUMERIC_RE.lastIndex = 0;
    while ((m = PLACEHOLDER_NUMERIC_RE.exec(text)) !== null) {
      const token = m[0].trim();
      if (!tokenSet.has(token)) continue;
      const start = text.indexOf(token, m.index);
      if (start >= 0) {
        spans.push({ start, end: start + token.length, kind: 'number' });
      }
    }
  }

  if (spans.length === 0) {
    return [{ text, unverified: false }];
  }

  spans.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));

  /** @type {Array<{text:string, unverified:boolean, kind?:'number'|'source'}>} */
  const segments = [];
  let lastIdx = 0;
  for (const sp of spans) {
    if (sp.start < lastIdx) continue;
    if (sp.start > lastIdx) {
      segments.push({ text: text.slice(lastIdx, sp.start), unverified: false });
    }
    segments.push({ text: text.slice(sp.start, sp.end), unverified: true, kind: sp.kind });
    lastIdx = sp.end;
  }

  if (lastIdx < text.length) {
    segments.push({ text: text.slice(lastIdx), unverified: false });
  }
  return segments.length > 0 ? segments : [{ text, unverified: false }];
}

// ---------------------------------------------------------------------------
// T4：付费改写输出核验（详细设计 05 §3.5）
// - 数字核验：复用 findUnverifiedTokensInText（数字必须来自输入载荷，含 maskedOriginalText）
// - 出处核验：复用 findUnverifiedSourceClaims
// - 平台术语核验：知乎改写禁「笔记/封面/点赞」，小红书改写禁「回答/赞同」
// - 隐私复检：findPiiLeaks 拦截未脱敏的手机号/邮箱/身份证号/微信号形态
// - 长度核验：fullRewrite 200–3000 字；有 maskedOriginalText 时还须在原文 0.6–2.0 倍内；
//   titleMatrix 恰好 3 个；coverPrompts 恰好 2 个；changeNotes ≤5 条，每条 ≤40 字
// ---------------------------------------------------------------------------

/** 知乎改写中禁用的其他平台术语。 */
export const ZHIHU_FORBIDDEN_TERMS = ['笔记', '封面', '点赞'];
/** 小红书改写中禁用的其他平台术语。 */
export const XHS_FORBIDDEN_TERMS = ['回答', '赞同'];

/**
 * 找出一段文本中出现的串台术语（去重，按首次出现顺序）。
 * @param {string} text
 * @param {import('../types.js').Platform} platform
 * @returns {string[]}
 */
export function findPlatformTermViolations(text, platform) {
  if (typeof text !== 'string' || !text) return [];
  const terms = platform === 'xhs' ? XHS_FORBIDDEN_TERMS : ZHIHU_FORBIDDEN_TERMS;
  return terms.filter((t) => text.includes(t));
}

/**
 * 检测文本中未脱敏的隐私信息（手机号、邮箱、身份证号、微信号形态；与 maskTextForAiRewrite 共用正则）。
 * 不误伤 10086、400 电话、年份、纯示例短号或已脱敏占位符。
 * @param {string} text
 * @returns {string[]}
 */
export function findPiiLeaks(text) {
  if (typeof text !== 'string' || !text) return [];
  /** @type {Array<{ start: number, end: number, match: string }>} */
  const hits = [];
  // 与 maskTextForAiRewrite 同一套脱敏规则（含私密链接），避免复检漏项
  const patterns = [...AI_PII_PATTERNS, AI_PRIVATE_URL_RE];
  for (const pattern of patterns) {
    const re = new RegExp(pattern.source, pattern.flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!hits.some((h) => start >= h.start && end <= h.end)) {
        hits.push({ start, end, match: m[0] });
      }
    }
  }
  hits.sort((a, b) => a.start - b.start);
  /** @type {string[]} */
  const leaks = [];
  for (const h of hits) {
    if (!leaks.includes(h.match)) leaks.push(h.match);
  }
  return leaks;
}

/**
 * 对改写输出 RewriteResult 做完整核验（数字 + 出处 + 术语 + 隐私复检 + 长度/字数比）。
 * @param {{fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[]}} rewrite
 * @param {any} payload 改写脱敏载荷（buildSanitizedRewritePayload 产物）
 * @param {import('../types.js').Platform} platform
 * @returns {{
 *   ok: boolean,
 *   unverifiedNumbers: string[],
 *   unverifiedSources: string[],
 *   termViolations: string[],
 *   lengthIssues: string[],
 *   piiLeaks: string[],
 * }}
 */
export function verifyRewriteOutput(rewrite, payload, platform) {
  const allowed = collectAllowedNumbers(payload);
  const corpus = collectAllowedSourceCorpus(payload);
  const texts = [
    rewrite.fullRewrite || '',
    ...(rewrite.titleMatrix || []),
    ...(rewrite.coverPrompts || []),
    ...(rewrite.changeNotes || []),
  ];

  /** @type {string[]} */
  const unverifiedNumbers = [];
  /** @type {string[]} */
  const unverifiedSources = [];
  /** @type {string[]} */
  const termViolations = [];
  /** @type {string[]} */
  const piiLeaks = [];
  for (const text of texts) {
    for (const t of findUnverifiedTokensInText(text, allowed)) {
      if (!unverifiedNumbers.includes(t)) unverifiedNumbers.push(t);
    }
    for (const s of findUnverifiedSourceClaims(text, corpus)) {
      if (!unverifiedSources.includes(s)) unverifiedSources.push(s);
    }
    for (const v of findPlatformTermViolations(text, platform)) {
      if (!termViolations.includes(v)) termViolations.push(v);
    }
    for (const leak of findPiiLeaks(text)) {
      if (!piiLeaks.includes(leak)) piiLeaks.push(leak);
    }
  }

  /** @type {string[]} */
  const lengthIssues = [];
  const fullLen = [...(rewrite.fullRewrite || '')].length;
  if (fullLen < 200 || fullLen > 3000) {
    lengthIssues.push(`改写全文 ${fullLen} 字，不在 200–3000 字范围内`);
  }
  if (typeof payload?.maskedOriginalText === 'string') {
    const origLen = [...unwrapDraftTag(payload.maskedOriginalText)].length;
    // 上限 2.0 倍（非 1.5）：短草稿按提示词要求加钩子、结构与互动引导后正常扩写到 1.5–2 倍，
    // 且 200 字绝对下限与 1.5 倍上限在数学上不兼容（原文 <133 字时任何合法改写都超 1.5 倍）；
    // 长原文仍受 3000 字绝对上限约束，防注水能力保留。
    if (origLen > 0 && (fullLen * 10 < origLen * 6 || fullLen * 10 > origLen * 20)) {
      const ratio = (fullLen / origLen).toFixed(2);
      lengthIssues.push(
        `改写全文 ${fullLen} 字与原文 ${origLen} 字之比为 ${ratio}，不在 0.6–2.0 倍范围内`,
      );
    }
  }
  if (!Array.isArray(rewrite.titleMatrix) || rewrite.titleMatrix.length !== 3) {
    lengthIssues.push(`备选标题应为 3 个，实际 ${Array.isArray(rewrite.titleMatrix) ? rewrite.titleMatrix.length : 0} 个`);
  } else if (rewrite.titleMatrix.some((t) => !String(t || '').trim())) {
    lengthIssues.push('备选标题含空项');
  }
  if (!Array.isArray(rewrite.coverPrompts) || rewrite.coverPrompts.length !== 2) {
    lengthIssues.push(`封面提示词应为 2 条，实际 ${Array.isArray(rewrite.coverPrompts) ? rewrite.coverPrompts.length : 0} 条`);
  } else if (rewrite.coverPrompts.some((t) => !String(t || '').trim())) {
    lengthIssues.push('封面提示词含空项');
  }
  if (!Array.isArray(rewrite.changeNotes) || rewrite.changeNotes.length > 5) {
    lengthIssues.push(`改动说明应 ≤5 条，实际 ${Array.isArray(rewrite.changeNotes) ? rewrite.changeNotes.length : 0} 条`);
  } else if (rewrite.changeNotes.some((t) => [...String(t || '')].length > 40)) {
    lengthIssues.push('改动说明有超过 40 字的条目');
  }

  return {
    ok:
      unverifiedNumbers.length === 0 &&
      unverifiedSources.length === 0 &&
      termViolations.length === 0 &&
      lengthIssues.length === 0 &&
      piiLeaks.length === 0,
    unverifiedNumbers,
    unverifiedSources,
    termViolations,
    lengthIssues,
    piiLeaks,
  };
}
