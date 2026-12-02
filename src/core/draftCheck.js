// @ts-check

/**
 * 草稿诊断共用逻辑 + 知乎单篇草稿诊断（T3）
 * - 档位：≥85 优秀 / 60–84 良好 / 40–59 一般 / <40 偏弱（详细设计 §2.4）
 * - 核心问题：取得分率最低的 3 个维度，各给 1 条
 * - 知乎版 4 维 100 分：开头前 3 行 30 / 结构 25 / 论据与信源 25 / 评论风险 20
 * - 本地确定性引擎，不调服务端 AI
 */

import { countWordOccurrences } from '../xhs/bannedWords.js';

/**
 * @param {number} totalScore
 * @returns {'优秀'|'良好'|'一般'|'偏弱'}
 */
export function draftTier(totalScore) {
  if (totalScore >= 85) return '优秀';
  if (totalScore >= 60) return '良好';
  if (totalScore >= 40) return '一般';
  return '偏弱';
}

/**
 * 取得分率最低的 3 个维度，各取第 1 条发现作为核心问题。
 * @param {import('../types.js').DraftDimensionResult[]} dimensions
 * @returns {string[]}
 */
export function buildDraftCoreIssues(dimensions) {
  return [...dimensions]
    .sort((a, b) => a.score / a.weight - b.score / b.weight)
    .slice(0, 3)
    .map((d) => `${d.name}（${d.score}/${d.weight} 分）：${d.findings[0] ?? '暂无具体发现'}`)
    .filter(Boolean);
}

/** @param {number} value @param {number} max @returns {number} */
function clampScore(value, max) {
  return Math.max(0, Math.min(max, Math.round(value)));
}

/** 知乎绝对化表达（评论风险维扣分）。 */
export const ZHIHU_ABSOLUTE_WORDS = [
  '最', '第一', '所有', '绝对', '肯定', '必然', '没有之一', '一定', '毫无疑问', '永远', '从不',
];

/** 知乎留有余地表达（有则评论风险不扣“无回旋余地”分）。 */
const ZHIHU_REBUTTAL_RE = /当然|不过|需要注意|另一方面|但要注意|前提是|因人而异|供参考|并不适合|只是.*一种/;

/** 无信源断言（有则论据维扣分并警告）。 */
const ZHIHU_UNSUPPORTED_CLAIM_RE = /研究表明|据统计|据说|有数据显示|调查显示|专家表示|数据显示/;
/** 信源/出处信号（有则不扣无信源分）。 */
const ZHIHU_SOURCE_RE = /来源|出处|引用|链接|报告|《[^》]+》|http|官方公告|历年/;

/**
 * 检查知乎单篇回答草稿（4 维 100 分）。
 * @param {{title: string, body: string}} draft
 * @returns {import('../types.js').DraftCheckResult}
 */
export function checkZhihuDraft(draft) {
  const title = String(draft.title || '').trim();
  const body = String(draft.body || '').trim();
  const lines = body
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const first3 = lines.slice(0, 3).join('\n');
  const first3Len = first3.replace(/\n/g, '').length;

  /** @type {import('../types.js').DraftDimensionResult[]} */
  const dimensions = [];

  // —— 1. 开头前 3 行（30 分）：先给结论 + 钩子/数据 ——
  const conclusionFirst = /先说结论|结论是|简答|总之|一句话|直接给答案|答案是|核心观点|先给结论/.test(first3);
  const hook = /问题在于|关键在于|真正的问题|其实|\d/.test(first3);
  const backgroundPileUp = !conclusionFirst && first3Len > 150;
  const openingFindings = [];
  if (conclusionFirst) openingFindings.push('开头前 3 行已先给结论，读者不用翻到底才知道观点。');
  else openingFindings.push('开头前 3 行没给结论，建议第一句先写“先说结论：……”再展开。');
  if (hook) openingFindings.push('开头含钩子（反问、关键问题或具体数字），能留住读者。');
  else openingFindings.push('开头缺少钩子，建议用反问、关键问题或一个具体数字开场。');
  if (backgroundPileUp) openingFindings.push('开头背景铺陈过长（前 3 行超 150 字仍未给结论），建议把背景后移。');
  dimensions.push({
    key: 'opening',
    name: '开头前3行',
    weight: 30,
    score: clampScore(12 + (conclusionFirst ? 10 : 0) + (hook ? 8 : 0) - (backgroundPileUp ? 10 : 0), 30),
    findings: openingFindings,
  });

// —— 2. 结构（25 分）：分层论点 + 小标题 + 篇幅 ——
const layered = /第一|第二|第三|首先|其次|最后|一、|二、|三、/.test(body);
const subheads = /^(#{1,3}\s|]+】|[一二三四五]、|\d+[.、])/m.test(body);
const charCount = [...body].length;
const tooLong = charCount > 3000;
const structureFindings = [];
if (layered) structureFindings.push('正文有分层论点（第一/第二/第三或首先/其次/最后），论证有层次。');
else structureFindings.push('正文缺少分层论点，建议按“第一/第二/第三”或“首先/其次/最后”拆解。');
if (subheads) structureFindings.push('正文有小标题或编号，读者可跳读定位。');
else structureFindings.push('正文缺少小标题，建议给每层论点加小标题或编号。');
if (tooLong) structureFindings.push(`正文共 ${charCount} 字，超过 3000 字，建议拆成上下两篇。`);
else structureFindings.push(`正文共 ${charCount} 字，篇幅适中。`);
dimensions.push({
key: 'structure',
name: '结构',
weight: 25,
score: clampScore(8 + (layered? 8: 0) + (subheads? 5: 0) + (charCount >= 200 &&!tooLong? 4: 0), 25),
findings: structureFindings,
});

// —— 3. 论据与信源（25 分）：数据 + 案例 + 出处 ——
const hasData = /\d+\s*(%|％|万|千|人|年|天|小时|分钟|行|次|个|亿)|\d+(\.\d+)?\s*%/.test(body);
const hasCase = /例如|比如|举个例子|以.*为例/.test(body);
const hasCitation = /来源|出处|引用|报告|官方|文档|链接|《[^》]+》/.test(body);
const unsupported = ZHIHU_UNSUPPORTED_CLAIM_RE.test(body) &&!ZHIHU_SOURCE_RE.test(body);
const evidenceFindings = [];
if (hasData) evidenceFindings.push('正文含具体数字（比例、人数、年限等），论据可核查。');
else evidenceFindings.push('正文缺少具体数字，建议补 1–2 个可核查的数字（比例、人数、年限）。');
if (hasCase) evidenceFindings.push('正文含案例或举例，抽象观点有落点。');
else evidenceFindings.push('正文缺少案例，建议加一个“例如……”的具体场景。');
if (hasCitation) evidenceFindings.push('正文含信源信号（来源/出处/报告/官方文档等）。');
else evidenceFindings.push('正文缺少信源信号，关键结论建议附出处。');
if (unsupported) {
evidenceFindings.push(
'正文出现“研究表明/据统计”等无信源断言，读者很可能在评论区追问出处，建议补来源或删掉该句。',
);
}
dimensions.push({
key: 'evidence',
name: '论据与信源',
weight: 25,
score: clampScore(6 + (hasData? 6: 0) + (hasCase? 6: 0) + (hasCitation? 7: 0) - (unsupported? 8: 0), 25),
findings: evidenceFindings,
});

  // —— 4. 评论风险（20 分）：绝对化表达 + 是否留有余地 ——
  let absoluteHits = 0;
  /** @type {string[]} */
  const hitWords = [];
  for (const word of ZHIHU_ABSOLUTE_WORDS) {
    const count = countWordOccurrences(body, word);
    if (count > 0) {
      absoluteHits += count;
      hitWords.push(`“${word}”×${count}`);
    }
  }
  const hasRebuttalRoom = ZHIHU_REBUTTAL_RE.test(body);
  const riskFindings = [];
  if (absoluteHits > 0) {
    riskFindings.push(
      `正文含绝对化表达 ${absoluteHits} 处（${hitWords.join('、')}），容易被评论区逐句反驳，建议改为限定场景的表述。`,
    );
  } else {
    riskFindings.push('正文未发现绝对化表达，结论留有边界。');
  }
  if (hasRebuttalRoom) riskFindings.push('正文留有回旋余地（转折或适用前提），评论区反驳空间较小。');
  else riskFindings.push('正文缺少回旋余地，建议加一句“需要注意的是……”或适用前提。');
  dimensions.push({
    key: 'commentRisk',
    name: '评论风险',
    weight: 20,
    score: clampScore(20 - Math.min(10, absoluteHits * 2) - (hasRebuttalRoom ? 0 : 5), 20),
    findings: riskFindings,
  });

  const totalScore = dimensions.reduce((sum, d) => sum + d.score, 0);
  const warnings = [];
  if (unsupported) warnings.push('存在无信源断言（研究表明/据统计等），建议补来源或删掉该句。');
  if (absoluteHits >= 5) warnings.push(`绝对化表达较多（${absoluteHits} 处），评论区被逐句反驳的概率较高。`);

  return {
    platform: 'zhihu',
    title,
    body,
    totalScore,
    tier: draftTier(totalScore),
    dimensions,
    coreIssues: buildDraftCoreIssues(dimensions),
    bannedHits: [],
    warnings,
  };
}
