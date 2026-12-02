// @ts-check

/**
 * 小红书单篇草稿诊断（T3，5 维 100 分）
 * - 标题 25（≤20 字；数字/人群/悬念加分；绝对化用语扣分 + 违规提示）
 * - 开头前 3 行 25（先给结论；反常识/痛点/数字钩子；无实质内容扣分）
 * - 结构 20（≥3 段或编号/小标题；结论前置；结尾互动引导）
 * - 关键词 15（≥2 个垂直关键词；话题标签加分位）
 * - 违规/限流风险 15（限流词按词提示；微信/私信引流词本维 0 分 + 置顶警告）
 * - 档位：≥85 优秀 / 60–84 良好 / 40–59 一般 / <40 偏弱
 * - 本地确定性引擎，不调服务端 AI
 */

import { ABSOLUTE_WORDS, countWordOccurrences, findBannedWords, findDrainageWords } from './bannedWords.js';
import { buildDraftCoreIssues, draftTier } from '../core/draftCheck.js';

/** 人群词（标题加分）。 */
const AUDIENCE_RE = /打工人|学生党|新手|小白|宝妈|上班族|干皮|油皮|敏感肌|租房党|考研党|减肥党|宝子|姐妹|干饭人|社畜|学生|妈妈/;
/** 悬念词（标题加分）。 */
const SUSPENSE_RE = /竟然|原来|没想到|千万别|别再|秘密|真相|避坑|踩雷|后悔|最后|再不看就晚了/;
/** 结论前置信号（开头/结构）。 */
const CONCLUSION_RE = /先说结论|先说|结论|结果|总之|一句话|直接说|实测/;
/** 钩子信号：反常识 / 痛点 / 数字。 */
const HOOK_RE = /竟然|原来|没想到|其实|真相|踩雷|后悔|别再|千万别|避坑|踩坑|秘密|失败|\d/;
/** 结尾互动引导。 */
const CTA_RE = /收藏|点赞|评论|关注|留言|你呢|你们|你怎么看|你们觉得|蹲|求更新/;
/** 话题标签信号。 */
const HASHTAG_RE = /#|话题/;

/** 双字停用词（关键词提取时排除，均为功能/时间/语气词）。 */
const STOPWORD_BIGRAMS = new Set([
  '每天', '今天', '最近', '现在', '然后', '这样', '那样', '这个', '那个', '就是', '可以', '没有', '还是',
  '自己', '时候', '因为', '所以', '但是', '如果', '不是', '什么', '怎么', '一个', '一点', '一下', '非常',
  '特别', '比较', '可能', '应该', '其实', '感觉', '希望', '大家', '我们', '你们', '一些', '很多', '真的',
  '只是', '以及', '或者', '并且', '接着', '之后', '之前', '这里', '那里', '哪里', '多少', '为什么', '是不是',
  '能不能', '可以吗', '这个是', '那个是', '一下子', '一点点', '很多的', '非常的', '特别的', '比较的',
  '的一', '的是', '了一', '里的', '中的', '上的', '下的', '有很', '有时', '就能', '就会', '会让',
  '让人', '让我', '给你', '给我', '就要', '要去', '去了', '来了', '看了',
]);

/** @param {number} value @param {number} max @returns {number} */
function clampScore(value, max) {
  return Math.max(0, Math.min(max, Math.round(value)));
}

/**
 * 提取重复出现的双字关键词（CJK 连续串上滑窗，排除停用词，出现 ≥2 次）。
 * @param {string} title
 * @param {string} body
 * @returns {{keywords: string[], titleHit: boolean}}
 */
function extractRepeatedKeywords(title, body) {
  const text = `${title}\n${body}`;
  /** @type {Map<string, number>} */
  const counts = new Map();
  const runs = text.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of runs) {
    for (let i = 0; i + 2 <= run.length; i += 1) {
      const gram = run.slice(i, i + 2);
      if (STOPWORD_BIGRAMS.has(gram)) continue;
      counts.set(gram, (counts.get(gram) ?? 0) + 1);
    }
  }
  const keywords = [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([w]) => w);
  return { keywords, titleHit: keywords.some((w) => title.includes(w)) };
}

/**
 * 检查小红书单篇笔记草稿（5 维 100 分）。
 * @param {{title: string, coverText?: string, body: string}} draft
 * @returns {import('../types.js').DraftCheckResult}
 */
export function checkXhsDraft(draft) {
  const title = String(draft.title || '').trim();
  const coverText = String(draft.coverText || '').trim();
  const body = String(draft.body || '').trim();
  const fullText = [title, coverText, body].filter(Boolean).join('\n');
  const lines = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const first3 = lines.slice(0, 3);
  const first3Text = first3.join('\n');
  const first3Len = first3Text.replace(/\n/g, '').length;

  /** @type {import('../types.js').DraftDimensionResult[]} */
  const dimensions = [];

  // —— 1. 标题（25 分）——
  const titleLen = [...title].length;
  const titleTooLong = titleLen > 20;
  const titleHasDigit = /\d/.test(title);
  const titleHasAudience = AUDIENCE_RE.test(title);
  const titleHasSuspense = SUSPENSE_RE.test(title);
  let titleAbsoluteHits = 0;
  /** @type {string[]} */
  const titleHitWords = [];
  for (const word of ABSOLUTE_WORDS) {
    const c = countWordOccurrences(title, word);
    if (c > 0) {
      titleAbsoluteHits += c;
      titleHitWords.push(`“${word}”×${c}`);
    }
  }
  const titleFindings = [];
  if (titleTooLong) titleFindings.push(`标题共 ${titleLen} 字，超过 20 字会被折叠，建议压到 20 字以内。`);
  else titleFindings.push(`标题共 ${titleLen} 字，长度合适，不会被折叠。`);
  if (titleHasDigit) titleFindings.push('标题含数字，点击率加分。');
  else titleFindings.push('标题缺少数字，建议加一个具体数字（如价格、天数、数量）。');
  if (titleHasAudience) titleFindings.push('标题含人群词，能精准命中目标读者。');
  else titleFindings.push('标题缺少人群词，建议点名目标人群（如打工人/学生党/新手）。');
  if (titleHasSuspense) titleFindings.push('标题含悬念词，能激发点击。');
  else titleFindings.push('标题缺少悬念，建议加反常识或痛点词（如竟然/千万别/避坑）。');
  if (titleAbsoluteHits > 0) {
    titleFindings.push(
      `标题含绝对化用语 ${titleAbsoluteHits} 处（${titleHitWords.join('、')}），建议改为可验证的表述，否则可能被限流。`,
    );
  }
  dimensions.push({
    key: 'title',
    name: '标题',
    weight: 25,
    score: clampScore(
      10 + (titleTooLong ? 0 : 5) + (titleHasDigit ? 4 : 0) + (titleHasAudience ? 3 : 0) + (titleHasSuspense ? 3 : 0) - titleAbsoluteHits * 2,
      25,
    ),
    findings: titleFindings,
  });

  // —— 2. 开头前 3 行（25 分）——
  const conclusionFirst = CONCLUSION_RE.test(first3Text);
  const hook = HOOK_RE.test(first3Text);
  const noSubstance = first3Len < 15;
  const openingFindings = [];
  if (conclusionFirst) openingFindings.push('开头前 3 行已先给结论，读者 3 秒内知道这篇讲什么。');
  else openingFindings.push('开头前 3 行没给结论，建议第一句先写结论（结果/适合谁/花费多少）再展开。');
  if (hook) openingFindings.push('开头含钩子（反常识、痛点或具体数字），能留住刷到的读者。');
  else openingFindings.push('开头缺少钩子，建议加反常识、痛点或一个具体数字。');
  if (noSubstance) openingFindings.push('开头前 3 行几乎没有实质内容，建议删掉寒暄，直接上干货。');
  else if (first3Len >= 40) openingFindings.push('开头前 3 行信息量充足，不是空话套话。');
  dimensions.push({
    key: 'opening',
    name: '开头前3行',
    weight: 25,
    score: clampScore(8 + (conclusionFirst ? 7 : 0) + (hook ? 5 : 0) + (first3Len >= 40 ? 5 : 0) - (noSubstance ? 8 : 0), 25),
    findings: openingFindings,
  });

// —— 3. 结构（20 分）——
const blocks = body.split(/\n+/).filter((s) => s.trim());
const numbered = /^\s*[1-9][.、）]|[一二三四五]、|①|②|③|④|⑤/.test(body);
const subheads = /]+】|^#{1,3}\s/m.test(body);
const hasSections = blocks.length >= 3 || numbered || subheads;
const last2 = lines.slice(-2).join('\n');
const hasCta = CTA_RE.test(last2);
const structureFindings = [];
if (hasSections) structureFindings.push('正文有分段/编号/小标题，结构清晰，读者可跳读。');
else structureFindings.push('正文结构偏平，建议分 3 段以上，或用编号/小标题拆开。');
if (conclusionFirst) structureFindings.push('正文结论前置，符合小红书“先给结果再展开”的阅读习惯。');
else structureFindings.push('正文未结论前置，建议把结论移到开头。');
if (hasCta) structureFindings.push('结尾有互动引导（收藏/点赞/评论区提问），能拉互动率。');
else structureFindings.push('结尾缺少互动引导，建议加一句“评论区说说你……”或“点赞收藏，下期出……”。');
dimensions.push({
key: 'structure',
name: '结构',
weight: 20,
score: clampScore(6 + (hasSections? 5: 0) + (conclusionFirst? 4: 0) + (hasCta? 5: 0), 20),
findings: structureFindings,
});

// —— 4. 关键词（15 分）——
const { keywords, titleHit} = extractRepeatedKeywords(title, body);
const hasHashtag = HASHTAG_RE.test(fullText);
const keywordFindings = [];
if (keywords.length >= 2) {
keywordFindings.push(`正文垂直关键词明确：${keywords.slice(0, 4).map((w) => `“${w}”`).join('、')}等重复出现，平台能识别内容方向。`);
} else if (keywords.length === 1) {
keywordFindings.push(`正文只有一个重复关键词“${keywords[0]}”，建议再强化 1 个垂直词（如做法、价格、适用人群）。`);
} else {
keywordFindings.push('正文没有重复出现的垂直关键词，平台难以识别内容方向，建议把核心词在标题和正文各出现 2 次以上。');
}
if (titleHit) keywordFindings.push('标题与正文关键词一致，选题聚焦。');
else if (keywords.length > 0) keywordFindings.push('标题没出现正文的核心关键词，建议把关键词放进标题。');
if (hasHashtag) keywordFindings.push('正文含话题标签，有助于被话题页收录。');
else keywordFindings.push('建议文末加 2–3 个话题标签（如 #减脂餐 #宿舍做饭），便于被话题页收录。');
dimensions.push({
key: 'keywords',
name: '关键词',
weight: 15,
score: clampScore(
4 + (keywords.length >= 2? 6: keywords.length === 1? 3: 0) + (titleHit? 2: 0) + (hasHashtag? 3: 0),
15,
),
findings: keywordFindings,
});

// —— 5. 违规/限流风险（15 分）——
const bannedHits = findBannedWords(fullText);
const drainageHits = findDrainageWords(fullText);
const distinctCount = bannedHits.length;
const extraCount = bannedHits.reduce((sum, h) => sum + (h.count - 1), 0);
const riskFindings = [];
if (bannedHits.length === 0) {
riskFindings.push('未命中限流词，暂无明显违规风险。');
} else {
for (const h of bannedHits.slice(0, 5)) {
riskFindings.push(`命中限流词“${h.word}”${h.count} 次（${h.category}），建议改写或删掉。`);
}
if (bannedHits.length > 5) riskFindings.push(`另有 ${bannedHits.length - 5} 个限流词命中，见下方完整列表。`);
}
if (drainageHits.length > 0) {
riskFindings.push(
`检测到引流词（${drainageHits.map((h) => `“${h.word}”`).join('、')}），本维 0 分，且可能被限流或降权，请务必删掉。`,
);
}
dimensions.push({
key: 'risk',
name: '违规/限流风险',
weight: 15,
score:
drainageHits.length > 0
? 0
: clampScore(15 - distinctCount * 3 - extraCount, 15),
findings: riskFindings,
});

const totalScore = dimensions.reduce((sum, d) => sum + d.score, 0);
const warnings = [];
if (drainageHits.length > 0) {
warnings.push(`检测到引流词（${drainageHits.map((h) => h.word).join('、')}），可能被限流，请务必删掉。`);
}
if (titleAbsoluteHits > 0) {
warnings.push(`标题含绝对化用语（${titleHitWords.join('、')}），建议改为可验证的表述。`);
}

return {
platform: 'xhs',
title,
coverText,
body,
totalScore,
tier: draftTier(totalScore),
dimensions,
coreIssues: buildDraftCoreIssues(dimensions),
bannedHits,
warnings,
};
}
