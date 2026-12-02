import { describe, it, expect } from 'vitest';
import { parseInputBlocks } from '../../src/core/parser.js';
import { validateBatch } from '../../src/core/validator.js';
import {
  XHS_FIELD_ALIASES,
  XHS_QUESTION_KEYWORDS,
  computeXhsNoteMetrics,
  countQuestionComments,
  evaluateXhsNote,
  xhsEngagementTier,
} from '../../src/xhs/noteReview.js';
import {
  buildXhsReportModel,
  serializeReportToMarkdown,
  serializeXhsReportToMarkdown,
} from '../../src/core/report.js';
import { XHS_SAMPLE_TEXT, XHS_SAMPLE_AS_OF_UTC_MS } from '../../src/core/xhs-sample.js';
import { ENGINE_VERSION } from '../../src/types.js';

const DEFAULT_SETTINGS = {
  ageThresholdDays: 7,
  smallSampleThreshold: 200,
  maskMentionHandles: true,
  aiProviderId: 'deepseek',
  aiModel: 'deepseek-chat',
  rememberApiKey: false,
};

function runSample() {
  const parsed = parseInputBlocks(XHS_SAMPLE_TEXT, { platform: 'xhs' });
  const metrics = computeXhsNoteMetrics(parsed.items, {
    asOfUtcMs: XHS_SAMPLE_AS_OF_UTC_MS,
    settings: DEFAULT_SETTINGS,
  });
  const diagnosis = evaluateXhsNote(metrics, DEFAULT_SETTINGS);
  return { parsed, metrics, diagnosis };
}

describe('xhs/noteReview：示例数据与原 Skill 输出一致', () => {
  it('合计 49200/2630/2130/414，平均互动率 10.52%', () => {
    const { metrics } = runSample();
    expect(metrics.totals).toMatchObject({ views: 49200, likes: 2630, collects: 2130, comments: 414 });
    expect(metrics.totals.interactions).toBe(5174);
    expect(metrics.weightedEngagementRate).toBeCloseTo(10.52, 2);
  });

  it('排名 13.05% / 12.27% / 7.57%，顺序与原 Skill 一致', () => {
    const { metrics } = runSample();
    expect(metrics.ranked.map((m) => m.title)).toEqual([
      '减脂餐｜5分钟搞定的高蛋白早餐，好吃不长肉',
      '宿舍早餐｜不用开火也能吃好的3种搭配',
      '轻断食挑战第7天｜体重变化和真实感受',
    ]);
    expect(metrics.ranked.map((m) => Number(m.engagementRate.toFixed(2)))).toEqual([13.05, 12.27, 7.57]);
  });

  it('逐篇五率与收藏点赞比与原 Skill 一致', () => {
    const { metrics } = runSample();
    const byTitle = new Map(metrics.items.map((m) => [m.title, m]));
    const a = byTitle.get('减脂餐｜5分钟搞定的高蛋白早餐，好吃不长肉');
    expect(a.likeRate).toBeCloseTo(6.81, 2);
    expect(a.collectRate).toBeCloseTo(5.38, 2);
    expect(a.commentRate).toBeCloseTo(0.86, 2);
    expect(a.collectLikeRatio).toBeCloseTo(0.79, 2);
    expect(a.engagementTier).toBe('优秀');
    const b = byTitle.get('宿舍早餐｜不用开火也能吃好的3种搭配');
    expect(b.likeRate).toBeCloseTo(4.27, 2);
    expect(b.collectRate).toBeCloseTo(7.5, 2);
    expect(b.commentRate).toBeCloseTo(0.5, 2);
    expect(b.collectLikeRatio).toBeCloseTo(1.76, 2);
    const c = byTitle.get('轻断食挑战第7天｜体重变化和真实感受');
    expect(c.likeRate).toBeCloseTo(4.58, 2);
    expect(c.collectRate).toBeCloseTo(2.01, 2);
    expect(c.commentRate).toBeCloseTo(0.98, 2);
    expect(c.collectLikeRatio).toBeCloseTo(0.44, 2);
  });

  it('中位数：互动率 12.27%、收藏率 5.38%、点赞率 4.58%', () => {
    const { metrics } = runSample();
    expect(metrics.medians.engagementRate).toBeCloseTo(12.27, 2);
    expect(metrics.medians.collectRate).toBeCloseTo(5.38, 2);
    expect(metrics.medians.likeRate).toBeCloseTo(4.58, 2);
  });

  it('角色诊断：最好减脂餐 / 最值得学宿舍早餐 / 最差轻断食', () => {
    const { diagnosis } = runSample();
    expect(diagnosis.roles.best?.answerTitle).toContain('减脂餐');
    expect(diagnosis.roles.benchmark?.answerTitle).toContain('宿舍早餐');
    expect(diagnosis.roles.worst?.answerTitle).toContain('轻断食');
    expect(diagnosis.roles.best?.roleTitle).toBe('最好的一篇');
    expect(diagnosis.roles.benchmark?.roleTitle).toBe('最值得学的一篇');
    expect(diagnosis.roles.worst?.roleTitle).toBe('最差的一篇');
  });

  it('特殊情形：轻断食阅读最高互动最低；宿舍早餐干货型但阅读最低', () => {
    const { diagnosis } = runSample();
    expect(diagnosis.specialNotes.some((n) => n.includes('轻断食') && n.includes('最值得先改'))).toBe(true);
    expect(
      diagnosis.specialNotes.some((n) => n.includes('宿舍早餐') && n.includes('干货型') && n.includes('封面标题')),
    ).toBe(true);
  });

  it('改进清单 ≤ 5 条：含两条立刻改与一条下一版改，按优先级排序', () => {
    const { diagnosis } = runSample();
    expect(diagnosis.actions.length).toBeLessThanOrEqual(5);
    expect(diagnosis.actions.length).toBeGreaterThanOrEqual(3);
    const priorities = diagnosis.actions.map((a) => a.priority);
    expect(priorities[0]).toBe('立刻改');
    expect(diagnosis.actions.some((a) => a.priority === '立刻改' && a.title.includes('轻断食'))).toBe(true);
    expect(diagnosis.actions.some((a) => a.priority === '立刻改' && a.title.includes('减脂餐'))).toBe(true);
    expect(
      diagnosis.actions.some((a) => a.priority === '下一版改' && a.title.includes('宿舍早餐')),
    ).toBe(true);
    expect(diagnosis.actions.some((a) => a.priority === '记下来以后看')).toBe(true);
  });

  it('提问识别：减脂餐 2 条、轻断食 1 条、宿舍早餐 0 条', () => {
    const { diagnosis } = runSample();
    const byTitle = new Map(diagnosis.perNote.map((d) => [d.title, d]));
    expect(byTitle.get('减脂餐｜5分钟搞定的高蛋白早餐，好吃不长肉').questionComments.questionCount).toBe(2);
    expect(byTitle.get('轻断食挑战第7天｜体重变化和真实感受').questionComments.questionCount).toBe(1);
    expect(byTitle.get('宿舍早餐｜不用开火也能吃好的3种搭配').questionComments.questionCount).toBe(0);
  });

  it('数据龄与跨度提示：轻断食未满 7 天、跨度 9 天', () => {
    const { metrics, diagnosis } = runSample();
    const c = metrics.items.find((m) => m.title.includes('轻断食'));
    expect(c.isImmature).toBe(true);
    expect(c.ageDays).toBe(0);
    expect(metrics.timeSpanDays).toBe(9);
    expect(diagnosis.ageAndSampleWarnings.some((w) => w.includes('未满 7 天'))).toBe(true);
    expect(diagnosis.ageAndSampleWarnings.some((w) => w.includes('9 天'))).toBe(true);
  });
});

describe('xhs/noteReview：档位、边界与别名', () => {
  it('互动率档位：10% 优秀 / 5% 良好 / 3% 一般 / 2.99% 偏弱 / null 为 —', () => {
    expect(xhsEngagementTier(10)).toBe('优秀');
    expect(xhsEngagementTier(5)).toBe('良好');
    expect(xhsEngagementTier(3)).toBe('一般');
    expect(xhsEngagementTier(2.99)).toBe('偏弱');
    expect(xhsEngagementTier(null)).toBe('—');
  });

  it('不足 3 篇不排名，改进清单给出记下来以后看', () => {
    const text = `标题：笔记甲
发布时间：2026-12-01 10:00
阅读量：1000
点赞：50
收藏：40
评论：10

标题：笔记乙
发布时间：2026-12-02 10:00
阅读量：2000
点赞：80
收藏：30
评论：20`;
    const parsed = parseInputBlocks(text, { platform: 'xhs' });
    const metrics = computeXhsNoteMetrics(parsed.items, {
      asOfUtcMs: Date.UTC(2026, 11, 5, 9, 0, 0),
      settings: DEFAULT_SETTINGS,
    });
    const diagnosis = evaluateXhsNote(metrics, DEFAULT_SETTINGS);
    expect(diagnosis.canRank).toBe(false);
    expect(diagnosis.roles.best).toBeNull();
    expect(diagnosis.actions.some((a) => a.priority === '记下来以后看')).toBe(true);
  });

  it('全批小样本时给出小样本提示', () => {
    const text = [1, 2, 3]
      .map(
        (i) => `标题：笔记${i}
发布时间：2026-12-0${i} 10:00
阅读量：${100 + i}
点赞：10
收藏：5
评论：2`,
      )
      .join('\n\n');
    const parsed = parseInputBlocks(text, { platform: 'xhs' });
    const metrics = computeXhsNoteMetrics(parsed.items, {
      asOfUtcMs: Date.UTC(2026, 11, 5, 9, 0, 0),
      settings: DEFAULT_SETTINGS,
    });
    const diagnosis = evaluateXhsNote(metrics, DEFAULT_SETTINGS);
    expect(diagnosis.allSmallSample).toBe(true);
    expect(diagnosis.ageAndSampleWarnings.some((w) => w.includes('小样本'))).toBe(true);
  });

  it('全批互动率一致时无最差一篇', () => {
    const text = [1, 2, 3]
      .map(
        (i) => `标题：笔记${i}
发布时间：2026-12-0${i} 10:00
阅读量：1000
点赞：50
收藏：30
评论：20`,
      )
      .join('\n\n');
    const parsed = parseInputBlocks(text, { platform: 'xhs' });
    const metrics = computeXhsNoteMetrics(parsed.items, {
      asOfUtcMs: Date.UTC(2026, 11, 5, 9, 0, 0),
      settings: DEFAULT_SETTINGS,
    });
    const diagnosis = evaluateXhsNote(metrics, DEFAULT_SETTINGS);
    expect(diagnosis.allEngagementTied).toBe(true);
    expect(diagnosis.roles.worst).toBeNull();
  });

  it('提问关键词与 Python 校验脚本同源', () => {
    expect(XHS_QUESTION_KEYWORDS).toEqual(
      expect.arrayContaining(['吗', '怎么', '能不能', '可以吗', '求', '哪里', '多少', '第几', '有没有', '?', '？']),
    );
    expect(countQuestionComments(['请问能换吗？', '收藏了', '哪里可以买？']).questionCount).toBe(2);
    expect(countQuestionComments(['收藏了', '好看']).questionCount).toBe(0);
  });

  it('别名表：点赞/阅读量/笔记标题映射到标准字段', () => {
    expect(XHS_FIELD_ALIASES['点赞']).toBe('upvotes');
    expect(XHS_FIELD_ALIASES['赞']).toBe('upvotes');
    expect(XHS_FIELD_ALIASES['阅读量']).toBe('views');
    expect(XHS_FIELD_ALIASES['笔记标题']).toBe('title');
    expect(XHS_FIELD_ALIASES['分享']).toBe('shares');
  });
});

describe('xhs parser/validator：小红书口径', () => {
  it('小红书模式下“点赞”不触发 D5 提示', () => {
    const parsed = parseInputBlocks(XHS_SAMPLE_TEXT, { platform: 'xhs' });
    expect(parsed.notices.filter((n) => n.code === 'D5_ALIAS_MAPPED')).toHaveLength(0);
    const zhParsed = parseInputBlocks(XHS_SAMPLE_TEXT);
    expect(zhParsed.notices.filter((n) => n.code === 'D5_ALIAS_MAPPED').length).toBeGreaterThan(0);
  });

  it('小红书模式缺标题提示用“笔记标题”', () => {
    const parsed = parseInputBlocks('阅读量：100\n点赞：10\n收藏：5\n评论：2', { platform: 'xhs' });
    expect(parsed.blockingErrors.some((e) => e.code === 'MISSING_TITLE' && e.message.includes('笔记标题'))).toBe(
      true,
    );
  });

  it('小红书模式空输入提示用“笔记数据”', () => {
    const parsed = parseInputBlocks('', { platform: 'xhs' });
    const val = validateBatch(parsed, DEFAULT_SETTINGS, null, { platform: 'xhs' });
    expect(val.blockingErrors[0].message).toContain('笔记数据');
  });
});

describe('core/report：小红书 ReportModel 与 Markdown', () => {
  it('ReportModel 平台为 xhs： headline 含 10.52%，AI 为空，跨期为空', () => {
    const { metrics, diagnosis } = runSample();
    const model = buildXhsReportModel(metrics, diagnosis, {
      reviewId: 'rev_xhs_test',
      createdAtUtcMs: XHS_SAMPLE_AS_OF_UTC_MS,
      engineVersion: ENGINE_VERSION,
      isSample: true,
      settings: DEFAULT_SETTINGS,
    });
    expect(model.meta.platform).toBe('xhs');
    expect(model.summary.headline).toContain('10.52%');
    expect(model.summary.headline).toContain('49200');
    expect(model.formulasNote.some((f) => f.includes('收藏点赞比'))).toBe(true);
    expect(model.summary.disclaimer).toContain('经验值，非小红书官方标准');
    expect(model.aiSection).toBeNull();
    expect(model.crossPeriodDeltas).toEqual([]);
    expect(model.specialNotes.length).toBeGreaterThan(0);
    expect(model.commentInsights.items[0].questionCount).toBe(2);
  });

  it('小红书 Markdown：标题、10.52%、角色、改进清单、下次模板齐全', () => {
    const { metrics, diagnosis } = runSample();
    const model = buildXhsReportModel(metrics, diagnosis, {
      reviewId: 'rev_xhs_test',
      createdAtUtcMs: XHS_SAMPLE_AS_OF_UTC_MS,
      engineVersion: ENGINE_VERSION,
      isSample: true,
      settings: DEFAULT_SETTINGS,
    });
    const md = serializeXhsReportToMarkdown(model);
    expect(md).toContain('# 小红书笔记数据复盘报告');
    expect(md).toContain('10.52%');
    expect(md).toContain('最好的一篇');
    expect(md).toContain('最值得学的一篇');
    expect(md).toContain('最差的一篇');
    expect(md).toContain('改进清单');
    expect(md).toContain('立刻改');
    expect(md).toContain('下次复盘模板');
    expect(md).toContain('阅读量：18200');
    expect(md).toContain('经验值，非小红书官方标准');
    // serializeReportToMarkdown 按平台分发
    expect(serializeReportToMarkdown(model)).toBe(md);
  });
});
