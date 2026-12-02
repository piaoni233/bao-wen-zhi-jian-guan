// @ts-check

/**
 * 小红书多篇复盘引擎（T2）
 * 移植自《小红书笔记复盘》Skill（reference/，经验值口径）与详细设计 §2：
 * - 五率公式：点赞率 / 收藏率 / 评论率 / 互动率 / 收藏点赞比
 * - 参考线为经验值，非小红书官方标准
 * - 角色诊断：最好的一篇 / 最值得学的一篇 / 最差的一篇 + 特殊情形
 * - 改进清单 ≤ 5 条，三档优先级
 *
 * 复用知乎引擎的确定性计算：calculator.js（五率、中位数、加权平均互动率、
 * 排名）、round.js（半偶舍入）、diagnoser.js（相对中位数对照）。
 */

import { calcMedian, calcRate, computeBatchMetrics } from '../core/calculator.js';
import { evaluateRelativeToMedian } from '../core/diagnoser.js';
import { formatFixedHalfEven, formatPercent } from '../core/round.js';

/**
 * 小红书字段别名表（标题/阅读量/点赞/收藏/评论/分享）。
 * parser.js 已按此映射解析；此处作为小红书口径的公开对照表。
 * @type {Record<string, 'title'|'published'|'views'|'upvotes'|'collects'|'comments'|'shares'>}
 */
export const XHS_FIELD_ALIASES = {
  标题: 'title',
  题目: 'title',
  笔记: 'title',
  笔记标题: 'title',
  发布时间: 'published',
  发布日期: 'published',
  发布: 'published',
  日期: 'published',
  阅读量: 'views',
  阅读: 'views',
  浏览量: 'views',
  浏览: 'views',
  点赞: 'upvotes',
  赞: 'upvotes',
  收藏: 'collects',
  收藏数: 'collects',
  评论: 'comments',
  评论数: 'comments',
  分享: 'shares',
  分享数: 'shares',
};

/** 经验参考线（百分比口径；声明“经验值，非小红书官方标准”）。 */
export const XHS_REFERENCE_LINES = {
  engagementExcellent: 10,
  engagementGood: 5,
  engagementFair: 3,
  collectPractical: 5,
  collectWeak: 2,
  commentHot: 1,
  likeWeak: 3,
  collectLikeDryGoods: 1,
};

export const XHS_REFERENCE_DISCLAIMER =
  '参考线为经验值，非小红书官方标准，只用来给诊断一个对照；所有“偏高/偏低”均相对于本批中位数或经验参考线而言。';

/** 提问识别关键词（与 Python 校验脚本 review.py 同源）。 */
export const XHS_QUESTION_KEYWORDS = [
  '吗', '怎么', '能不能', '可以吗', '求', '哪里', '多少', '第几', '有没有', '?', '？',
];

/**
 * 互动率档位。
 * @param {number|null} engagementRate
 * @returns {'优秀'|'良好'|'一般'|'偏弱'|'—'}
 */
export function xhsEngagementTier(engagementRate) {
  if (engagementRate === null || engagementRate === undefined) return '—';
  if (engagementRate >= XHS_REFERENCE_LINES.engagementExcellent) return '优秀';
  if (engagementRate >= XHS_REFERENCE_LINES.engagementGood) return '良好';
  if (engagementRate >= XHS_REFERENCE_LINES.engagementFair) return '一般';
  return '偏弱';
}

/**
 * 统计代表性评论中的提问（关键词粗分，可能误判）。
 * @param {string[]} maskedCommentsText 已脱敏的代表性评论
 * @returns {{total:number, questionCount:number, questions:string[]}}
 */
export function countQuestionComments(maskedCommentsText) {
  const questions = [];
  for (const text of maskedCommentsText || []) {
    if (!text) continue;
    const hit = XHS_QUESTION_KEYWORDS.some((kw) => text.includes(kw));
    if (hit) questions.push(text);
  }
  return { total: (maskedCommentsText || []).length, questionCount: questions.length, questions };
}

/**
 * 计算小红书整批笔记指标（复用知乎 computeBatchMetrics 的五率/排名/合计）。
 * @param {import('../types.js').ParsedAnswer[]} items
 * @param {{asOfUtcMs: number|null, settings: import('../types.js').Settings}} options
 * @returns {import('../types.js').XhsBatchMetrics}
 */
export function computeXhsNoteMetrics(items, options) {
  const batch = computeBatchMetrics(items, options);

  /** @type {import('../types.js').XhsNoteMetrics[]} */
  const xhsItems = batch.items.map((m) => ({
    raw: m.raw,
    blockIndex: m.raw.blockIndex,
    title: m.raw.title,
    views: m.raw.views,
    likes: m.raw.upvotes,
    collects: m.raw.collects,
    comments: m.raw.comments,
    shares: m.raw.shares ?? 0,
    likeRate: m.upvoteRate,
    collectRate: m.collectRate,
    commentRate: m.commentRate,
    engagementRate: m.engagementRate,
    collectLikeRatio: m.collectUpvoteRatio,
    engagementTier: xhsEngagementTier(m.engagementRate),
    ageDays: m.ageDays,
    isSmallSample: m.isSmallSample,
    isImmature: m.isImmature,
    rank: m.rank,
  }));

  const ranked = [...xhsItems].sort((a, b) => {
    const ea = a.engagementRate !== null ? a.engagementRate : -1;
    const eb = b.engagementRate !== null ? b.engagementRate : -1;
    return eb - ea;
  });

  return {
    asOfUtcMs: batch.asOfUtcMs,
    asOfDisplay: batch.asOfDisplay,
    items: xhsItems,
    ranked,
    totals: {
      views: batch.totals.views,
      likes: batch.totals.upvotes,
      collects: batch.totals.collects,
      comments: batch.totals.comments,
      interactions: batch.totals.interactions,
      shares: batch.totals.shares,
      hasShares: batch.totals.hasShares,
    },
    weightedEngagementRate: batch.weightedEngagementRate,
    medians: {
      likeRate: batch.medians.upvoteRate,
      collectRate: batch.medians.collectRate,
      commentRate: batch.medians.commentRate,
      engagementRate: batch.medians.engagementRate,
    },
    timeSpanDays: batch.timeSpan.spanDays,
    earliestDate: batch.timeSpan.earliestDate,
    latestDate: batch.timeSpan.latestDate,
  };
}

/**
 * 相对中位数对照的中文等级：偏高 / 偏低 / 持平 / —。
 * @param {number|null} value
 * @param {number|null} median
 * @returns {string|null}
 */
function relLevel(value, median) {
  const r = evaluateRelativeToMedian(value, median);
  if (r.level === 'high') return '偏高';
  if (r.level === 'low') return '偏低';
  if (r.level === 'normal') return '持平';
  return null;
}

/**
 * @param {import('../types.js').XhsNoteMetrics} m
 * @param {import('../types.js').XhsBatchMetrics} metrics
 * @returns {string}
 */
function buildStructureSignal(m, metrics) {
  const ratio = m.collectLikeRatio;
  const likeRel = relLevel(m.likeRate, metrics.medians.likeRate);
  const collectRel = relLevel(m.collectRate, metrics.medians.collectRate);
  if (ratio !== null && ratio >= XHS_REFERENCE_LINES.collectLikeDryGoods) {
    return `收藏点赞比 ${formatFixedHalfEven(ratio, 2)}（收藏 ${m.collects} ≥ 点赞 ${m.likes}），干货型笔记，读者想留着慢慢看。`;
  }
  if (ratio !== null && ratio < 0.5 && likeRel === '偏高') {
    return `收藏点赞比 ${formatFixedHalfEven(ratio, 2)} 且点赞率高于中位水平，属于共鸣/种草型笔记，读者愿意公开点赞，但留存需求偏弱。`;
  }
  if (collectRel === '偏低' || (m.collectRate !== null && m.collectRate < XHS_REFERENCE_LINES.collectWeak)) {
    return `收藏率 ${formatPercent(m.collectRate)}，收藏点赞比 ${ratio === null ? '—' : formatFixedHalfEven(ratio, 2)}，实用留存抓手偏弱。`;
  }
  return `收藏点赞比 ${ratio === null ? '—' : formatFixedHalfEven(ratio, 2)}，点赞与收藏结构均衡。`;
}

/**
 * @param {import('../types.js').XhsNoteMetrics} m
 * @param {import('../types.js').XhsBatchMetrics} metrics
 * @returns {import('../types.js').XhsNoteDiagnosis}
 */
function diagnoseOneNote(m, metrics) {
  return {
    blockIndex: m.blockIndex,
    title: m.title,
    likeRel: metrics.items.length >= 3 ? relLevel(m.likeRate, metrics.medians.likeRate) : null,
    collectRel: metrics.items.length >= 3 ? relLevel(m.collectRate, metrics.medians.collectRate) : null,
    commentRel: metrics.items.length >= 3 ? relLevel(m.commentRate, metrics.medians.commentRate) : null,
    engagementRel: metrics.items.length >= 3 ? relLevel(m.engagementRate, metrics.medians.engagementRate) : null,
    structureSignal: buildStructureSignal(m, metrics),
    questionComments: countQuestionComments(m.raw.maskedCommentsText),
  };
}

/**
 * @param {import('../types.js').XhsNoteMetrics} m
 * @param {string} roleTitle
 * @param {string[]} bullets
 * @returns {import('../types.js').RoleCard}
 */
function roleCard(m, roleTitle, bullets) {
  return {
    key: m.title,
    roleTitle,
    answerTitle: m.title,
    blockIndex: m.blockIndex,
    isImmature: m.isImmature,
    isSmallSample: m.isSmallSample,
    tiedTitles: [],
    bullets,
  };
}

/**
 * 评估小红书整批笔记：角色诊断、特殊情形、改进清单。
 * @param {import('../types.js').XhsBatchMetrics} metrics
 * @param {import('../types.js').Settings} settings
 * @returns {import('../types.js').XhsDiagnosisResult}
 */
export function evaluateXhsNote(metrics, settings) {
  const items = metrics.items;
  const canRank = items.length >= 3;
  const validEngagement = items
    .map((m) => m.engagementRate)
    .filter((v) => typeof v === 'number');
  const engagementSpreadPp =
    validEngagement.length >= 2
      ? Math.max(...validEngagement) - Math.min(...validEngagement)
      : null;
  const allEngagementTied =
    validEngagement.length >= 2 &&
    validEngagement.every((v) => v === validEngagement[0]);
  const allSmallSample = items.length > 0 && items.every((m) => m.isSmallSample);

  /** @type {string[]} */
  const ageAndSampleWarnings = [];
  if (items.some((m) => m.isImmature)) {
    const names = items.filter((m) => m.isImmature).map((m) => `《${m.title}》`);
    ageAndSampleWarnings.push(
      `${names.join('、')}发布未满 ${settings.ageThresholdDays} 天，数据还没跑完，排名参考价值有限。`,
    );
  }
  if (allSmallSample) {
    ageAndSampleWarnings.push(
      `本批全部笔记阅读量均低于 ${settings.smallSampleThreshold}，属于小样本，排名与参考线对照仅供参考。`,
    );
  }
  if ((metrics.timeSpanDays ?? 0) > 7) {
    ageAndSampleWarnings.push(
      `本批笔记发布时间跨度 ${metrics.timeSpanDays} 天（> 7 天），新笔记数据还没跑完，排名只比同龄数据更公平。`,
    );
  }

  const perNote = items.map((m) => diagnoseOneNote(m, metrics));

  // —— 角色诊断（仅当 ≥3 篇且有有效互动率时排名）——
  /** @type {import('../types.js').XhsNoteMetrics[]} */
  const rankedValid = metrics.ranked.filter((m) => m.engagementRate !== null);
  const best = canRank && rankedValid.length > 0 ? rankedValid[0] : null;
  const worst =
    canRank && rankedValid.length > 1 && !allEngagementTied
      ? rankedValid[rankedValid.length - 1]
      : null;

  // 最值得学的一篇：收藏点赞比最高，且互动率 ≥ 本批中位数；无符合者时退到收藏率最高。
  let benchmark = null;
  if (canRank) {
    const medianEng = metrics.medians.engagementRate;
    const candidates = rankedValid.filter(
      (m) =>
        m.collectLikeRatio !== null &&
        m.collectLikeRatio >= XHS_REFERENCE_LINES.collectLikeDryGoods &&
        (medianEng === null || (m.engagementRate ?? 0) >= medianEng),
    );
    const pool = candidates.length > 0 ? candidates : rankedValid;
    pool.sort((a, b) => {
      const ra = a.collectLikeRatio ?? -1;
      const rb = b.collectLikeRatio ?? -1;
      if (rb !== ra) return rb - ra;
      const ca = a.collectRate ?? -1;
      const cb = b.collectRate ?? -1;
      if (cb !== ca) return cb - ca;
      return b.views - a.views;
    });
    benchmark = pool[0] ?? null;
  }

  /** @type {import('../types.js').RoleCard|null} */
  let bestCard = null;
  /** @type {import('../types.js').RoleCard|null} */
  let benchmarkCard = null;
  /** @type {import('../types.js').RoleCard|null} */
  let worstCard = null;

  if (best) {
    bestCard = roleCard(best, '最好的一篇', [
      `互动率 ${formatPercent(best.engagementRate)}（${best.engagementTier}），本批最高；点赞率 ${formatPercent(best.likeRate)}、收藏率 ${formatPercent(best.collectRate)}、评论率 ${formatPercent(best.commentRate)}。`,
      buildStructureSignal(best, metrics),
    ]);
  }
  if (benchmark) {
    const lowestViews = Math.min(...items.map((m) => m.views));
    const bullets = [
      `收藏点赞比 ${benchmark.collectLikeRatio === null ? '—' : formatFixedHalfEven(benchmark.collectLikeRatio, 2)}，收藏率 ${formatPercent(benchmark.collectRate)}，互动率 ${formatPercent(benchmark.engagementRate)}；${buildStructureSignal(benchmark, metrics)}`,
    ];
    if (benchmark.views === lowestViews && items.length >= 2) {
      bullets.push('但阅读量是本批最低，问题在封面标题没把人拉进来，内容结构值得复用。');
    }
    benchmarkCard = roleCard(benchmark, '最值得学的一篇', bullets);
  }
  if (worst) {
    worstCard = roleCard(worst, '最差的一篇', [
      `互动率 ${formatPercent(worst.engagementRate)}（${worst.engagementTier}），本批最低；点赞率 ${formatPercent(worst.likeRate)}、收藏率 ${formatPercent(worst.collectRate)}、评论率 ${formatPercent(worst.commentRate)}。`,
      buildStructureSignal(worst, metrics),
    ]);
  }

  // —— 特殊情形（与 Skill §第四步一致）——
  /** @type {string[]} */
  const specialNotes = [];
  const maxViews = Math.max(...items.map((m) => m.views));
  const topViewNote = items.find((m) => m.views === maxViews);
  if (topViewNote && best && worst) {
    if (topViewNote.title === worst.title) {
      specialNotes.push(
        `《${topViewNote.title}》阅读量最高（${topViewNote.views}），互动率却最低（${formatPercent(topViewNote.engagementRate)}），标题封面吸量、内容留不住人，是最值得先改的一篇。`,
      );
    } else if (topViewNote.title === best.title) {
      specialNotes.push(
        `《${topViewNote.title}》阅读量最高、互动率也最高，是本期标杆，下一篇可以照着它的选题和结构写。`,
      );
    }
  }
  const maxCollectRate = Math.max(...items.map((m) => m.collectRate ?? -1));
  const topCollectNote = items.find((m) => m.collectRate === maxCollectRate);
  if (topCollectNote && topCollectNote.collects > topCollectNote.likes && maxCollectRate >= 0) {
    const lowestViews = Math.min(...items.map((m) => m.views));
    specialNotes.push(
      `《${topCollectNote.title}》收藏率最高（${formatPercent(topCollectNote.collectRate)}），收藏 ${topCollectNote.collects} 超过点赞 ${topCollectNote.likes}，是典型的干货型笔记；${topCollectNote.views === lowestViews ? '但阅读量最低，问题在封面标题。' : '内容结构值得复用。'}`,
    );
  }
  const maxComments = Math.max(...items.map((m) => m.comments));
  const topCommentNote = items.find((m) => m.comments === maxComments);
  if (
    topCommentNote &&
    maxComments > 0 &&
    topCommentNote.commentRate !== null &&
    topCommentNote.commentRate < XHS_REFERENCE_LINES.commentHot
  ) {
    specialNotes.push(
      `《${topCommentNote.title}》评论数最多（${topCommentNote.comments} 条），但评论率只有 ${formatPercent(topCommentNote.commentRate)}，讨论多是争议和追问，不是认可，先读评论再下结论。`,
    );
  }

  // —— 改进清单（≤ 5 条；优先级：立刻改 > 下一版改 > 记下来以后看）——
  /** @type {import('../types.js').XhsActionItem[]} */
  const candidates = [];
  const push = (/** @type {import('../types.js').XhsActionItem} */ item) => {
    if (!candidates.some((c) => c.title === item.title)) candidates.push(item);
  };

  // R1：阅读最高且互动最低 → 立刻改（先给结论再展开；顺带回追问）
  if (topViewNote && worst && topViewNote.title === worst.title) {
    const qc = countQuestionComments(topViewNote.raw.maskedCommentsText);
    const qPart =
      qc.questionCount > 0
        ? `把评论区追问（${qc.questions.slice(0, 2).map((q) => `“${q}”`).join('、')}）的答案写进正文，不要只在评论区回答。`
        : '把结论前置，正文第一段先写结果与适用人群。';
    push({
      title: `先给结论再展开：《${topViewNote.title}》`,
      problem: `阅读量最高（${topViewNote.views}），互动率却最低（${formatPercent(topViewNote.engagementRate)}），标题封面吸量、内容留不住人。`,
      evidence: `《${topViewNote.title}》阅读 ${topViewNote.views}、互动率 ${formatPercent(topViewNote.engagementRate)}（本批最低），收藏率 ${formatPercent(topViewNote.collectRate)}、评论率 ${formatPercent(topViewNote.commentRate)}。`,
      action: `正文第一段先写结论（结果 / 适合谁 / 不适合谁）再展开过程。${qPart}`,
      priority: '立刻改',
    });
  }

  // R2：代表性评论中提问 ≥ 2 条 → 立刻改（补读者追问的信息）
  for (const diag of perNote) {
    if (diag.questionComments.questionCount >= 2) {
      const m = items.find((x) => x.blockIndex === diag.blockIndex);
      if (!m) continue;
      push({
        title: `补上读者追问的信息：《${m.title}》`,
        problem: `评论区已有明确追问，正文没给答案，读者只能在评论区等。`,
        evidence: `《${m.title}》${diag.questionComments.total} 条代表性评论里有 ${diag.questionComments.questionCount} 条是提问，例如${diag.questionComments.questions.slice(0, 2).map((q) => `“${q}”`).join('、')}。`,
        action: '正文加一段直接回答追问（列出具体信息），并在评论区置顶汇总回答。',
        priority: '立刻改',
      });
    }
  }

  // R3：最值得学的一篇阅读最低 → 下一版改（换封面标题，内容结构不动）
  if (benchmark) {
    const lowestViews = Math.min(...items.map((m) => m.views));
    if (benchmark.views === lowestViews && items.length >= 2) {
      push({
        title: `《${benchmark.title}》换个封面标题，内容结构不动`,
        problem: '内容是干货型标杆，但封面标题没把人拉进来。',
        evidence: `《${benchmark.title}》收藏率 ${formatPercent(benchmark.collectRate)}（本批最高）、收藏点赞比 ${benchmark.collectLikeRatio === null ? '—' : formatFixedHalfEven(benchmark.collectLikeRatio, 2)}，阅读量却是本批最低（${benchmark.views}）。`,
        action: '保留可收藏的干货结构，封面标题改成痛点句式（人群 + 困扰 + 结果），换个发布时间段测试。',
        priority: '下一版改',
      });
    }
  }

  // R4：收藏率最低且 < 2% → 下一版改（提升留存抓手）
  const minCollectRate = Math.min(...items.map((m) => m.collectRate ?? Infinity));
  const lowCollectNote = items.find((m) => m.collectRate === minCollectRate);
  if (
    lowCollectNote &&
    lowCollectNote.collectRate !== null &&
    lowCollectNote.collectRate < XHS_REFERENCE_LINES.collectWeak
  ) {
    push({
      title: `提升《${lowCollectNote.title}》的留存抓手`,
      problem: '收藏率低于 2%，读者看完不想留存。',
      evidence: `《${lowCollectNote.title}》收藏率 ${formatPercent(lowCollectNote.collectRate)}（本批最低），收藏点赞比 ${lowCollectNote.collectLikeRatio === null ? '—' : formatFixedHalfEven(lowCollectNote.collectLikeRatio, 2)}。`,
      action: '正文加可收藏的清单 / 模板 / 价目表，结尾加“收藏后照着做”的引导。',
      priority: '下一版改',
    });
  }

  // R5：发布时间跨度 > 7 天或有未满 7 天的笔记 → 记下来以后看（只比同龄数据）
  if ((metrics.timeSpanDays ?? 0) > 7 || items.some((m) => m.isImmature)) {
    push({
      title: '以后复盘只比同龄数据',
      problem: '新笔记数据还没跑完，和老笔记直接比排名不公平。',
      evidence: `本批笔记发布时间跨度 ${metrics.timeSpanDays ?? 0} 天${items.some((m) => m.isImmature) ? '，有笔记发布未满 7 天' : ''}。`,
      action: '固定每周日复盘一次，只复盘发布满 7 天的笔记；不满 7 天的只记数据，不排名。',
      priority: '记下来以后看',
    });
  }

  // R6：< 3 篇时不排名 → 记下来以后看（建立固定周期习惯）
  if (!canRank) {
    push({
      title: '建立固定周期抄录与排查习惯',
      problem: '本批不足 3 篇，排名与参考线对照没有统计意义。',
      evidence: `本批共 ${items.length} 篇笔记，未达到 3 篇的排名门槛。`,
      action: '每周固定抄录一次数据，攒够 3 篇再做一次完整复盘。',
      priority: '记下来以后看',
    });
  }

  const priorityRank = { 立刻改: 0, 下一版改: 1, 记下来以后看: 2 };
  const actions = candidates
    .sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority])
    .slice(0, 5);

  return {
    canRank,
    allSmallSample,
    allEngagementTied,
    engagementSpreadPp,
    ageAndSampleWarnings,
    perNote,
    roles: { best: bestCard, benchmark: benchmarkCard, worst: worstCard },
    specialNotes,
    actions,
    totalCandidateActions: candidates.length,
  };
}

/**
 * 下次复盘粘贴模板（小红书口径）。
 * @param {import('../types.js').XhsBatchMetrics} metrics
 * @returns {string}
 */
export function buildXhsNextTemplate(metrics) {
  const blocks = metrics.items.map((m) => {
    const lines = [
      `标题：${m.title}`,
      `发布时间：${m.raw.publishedDateStr ?? 'YYYY-MM-DD HH:mm'}`,
      `阅读量：${m.views}`,
      `点赞：${m.likes}`,
      `收藏：${m.collects}`,
      `评论：${m.comments}`,
    ];
    if (m.shares > 0) lines.push(`分享：${m.shares}`);
    return lines.join('\n');
  });
  return blocks.join('\n\n---\n\n');
}

/**
 * 本批中位数（用于测试与报告对照）。
 * @param {import('../types.js').XhsBatchMetrics} metrics
 * @returns {{likeRate:number|null, collectRate:number|null, commentRate:number|null, engagementRate:number|null}}
 */
export function xhsMedians(metrics) {
  return {
    likeRate: calcMedian(metrics.items.map((m) => m.likeRate)),
    collectRate: calcMedian(metrics.items.map((m) => m.collectRate)),
    commentRate: calcMedian(metrics.items.map((m) => m.commentRate)),
    engagementRate: calcMedian(metrics.items.map((m) => m.engagementRate)),
  };
}
