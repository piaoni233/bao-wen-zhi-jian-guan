import { describe, it, expect } from 'vitest';
import { checkXhsDraft } from '../../src/xhs/draftCheck.js';
import { BANNED_WORDS, countWordOccurrences, findBannedWords, findDrainageWords } from '../../src/xhs/bannedWords.js';
import { buildDraftCoreIssues, checkZhihuDraft, draftTier } from '../../src/core/draftCheck.js';
import { buildDraftReportModel, serializeDraftReportToMarkdown } from '../../src/core/report.js';
import { parseDraftText } from '../../src/ui/workspace-view.js';
import { XHS_DRAFT_SAMPLE_TEXT } from '../../src/core/xhs-sample.js';
import { ZHIHU_DRAFT_SAMPLE_TEXT } from '../../src/core/zhihu-sample.js';

const XHS_BAD_DRAFT_TEXT = `写在深夜的一点随想
大家好，今天来分享一下我最近的一些想法。
最近天气不错，心情也还行，做了很多事情。
感觉生活就是这样，平平淡淡才是真。
希望大家都能开开心心，快快乐乐。
就写到这里吧，下次再见。`;

const ZHIHU_BAD_DRAFT_TEXT = `关于学习的一点看法
学习是一件很重要的事情，所有人都应该重视学习。
我觉得学习就是要努力，不努力肯定学不好，这是必然的。
最厉害的人都是最努力的，没有之一，绝对如此。
学习的方法有很多，但最好的方法就是我的方法。
写到这里就结束了。`;

describe('xhs/draftCheck：好坏草稿分差 ≥ 20 分', () => {
  it('好草稿 94 分（优秀），差草稿 58 分，分差 36 分', () => {
    const good = checkXhsDraft(parseDraftText(XHS_DRAFT_SAMPLE_TEXT));
    expect(good.platform).toBe('xhs');
    expect(good.totalScore).toBe(94);
    expect(good.tier).toBe('优秀');
    expect(good.coverText).toBe('一周减脂餐｜不到100块');
    const bad = checkXhsDraft(parseDraftText(XHS_BAD_DRAFT_TEXT));
    expect(bad.totalScore).toBe(58);
    expect(bad.tier).toBe('一般');
    expect(good.totalScore - bad.totalScore).toBeGreaterThanOrEqual(20);
  });

  it('好草稿各维得分：标题 22 / 开头 25 / 结构 20 / 关键词 12 / 风险 15', () => {
    const good = checkXhsDraft(parseDraftText(XHS_DRAFT_SAMPLE_TEXT));
    const byKey = new Map(good.dimensions.map((d) => [d.key, d.score]));
    expect(byKey.get('title')).toBe(22);
    expect(byKey.get('opening')).toBe(25);
    expect(byKey.get('structure')).toBe(20);
    expect(byKey.get('keywords')).toBe(12);
    expect(byKey.get('risk')).toBe(15);
    expect(good.dimensions).toHaveLength(5);
    expect(good.coreIssues).toHaveLength(3);
  });

  it('差草稿各维得分：标题 15 / 开头 13 / 结构 11 / 关键词 4 / 风险 15', () => {
    const bad = checkXhsDraft(parseDraftText(XHS_BAD_DRAFT_TEXT));
    const byKey = new Map(bad.dimensions.map((d) => [d.key, d.score]));
    expect(byKey.get('title')).toBe(15);
    expect(byKey.get('opening')).toBe(13);
    expect(byKey.get('structure')).toBe(11);
    expect(byKey.get('keywords')).toBe(4);
    expect(byKey.get('risk')).toBe(15);
  });

  it('标题超 20 字提示折叠；标题含绝对化用语扣分并警告', () => {
    const long = checkXhsDraft({
      title: '这是全网最全的最详细的减脂餐合集一定要看完',
      body: '先说结论：照着吃就行。\n第二段内容。\n第三段内容。',
    });
    const titleDim = long.dimensions.find((d) => d.key === 'title');
    expect(titleDim.findings.some((f) => f.includes('折叠'))).toBe(true);
    expect(titleDim.findings.some((f) => f.includes('绝对化用语'))).toBe(true);
    expect(long.warnings.some((w) => w.includes('绝对化用语'))).toBe(true);
  });

  it('话题标签给关键词维加分', () => {
    const base = checkXhsDraft({
      title: '减脂餐做法',
      body: '减脂餐的做法很简单。\n减脂餐的成本也不高。\n减脂餐适合打工人。',
    });
    const tagged = checkXhsDraft({
      title: '减脂餐做法',
      body: '减脂餐的做法很简单。\n减脂餐的成本也不高。\n减脂餐适合打工人。\n#减脂餐 #宿舍做饭',
    });
    const baseScore = base.dimensions.find((d) => d.key === 'keywords').score;
    const taggedScore = tagged.dimensions.find((d) => d.key === 'keywords').score;
    expect(taggedScore).toBe(baseScore + 3);
  });
});

describe('xhs/bannedWords：限流词命中与误伤排除', () => {
  it('词库约 80 词，分 5 类', () => {
    expect(BANNED_WORDS.length).toBe(80);
    const cats = new Set(BANNED_WORDS.map((w) => w.category));
    expect(cats).toEqual(new Set(['绝对化用语', '引流', '医疗功效', '金融收益', '违规营销']));
  });

  it('命中按词统计次数：微信 2 次、私信 1 次', () => {
    const hits = findBannedWords('有问题加微信，微信详聊，也可以私信我');
    const byWord = new Map(hits.map((h) => [h.word, h]));
    expect(byWord.get('微信').count).toBe(2);
    expect(byWord.get('私信').count).toBe(1);
    expect(byWord.get('微信').category).toBe('引流');
  });

  it('引流词命中使风险维 0 分并置顶警告', () => {
    const result = checkXhsDraft({
      title: '减脂餐做法',
      body: '减脂餐的做法很简单。\n想了解更多加微信咨询，私信我发食谱。',
    });
    const risk = result.dimensions.find((d) => d.key === 'risk');
    expect(risk.score).toBe(0);
    expect(result.warnings.some((w) => w.includes('引流词'))).toBe(true);
    expect(findDrainageWords('加微信私信我').map((h) => h.word)).toEqual(
      expect.arrayContaining(['微信', '私信']),
    );
  });

  it('误伤排除：最近/必须/第一步不计为绝对化用语，最好计入', () => {
    expect(countWordOccurrences('最近天气不错，必须出门，第一步先热身', '最')).toBe(0);
    expect(countWordOccurrences('最近天气不错，必须出门，第一步先热身', '必')).toBe(0);
    expect(countWordOccurrences('最近天气不错，必须出门，第一步先热身', '第一')).toBe(0);
    expect(countWordOccurrences('这是最好的方法', '最')).toBe(1);
    expect(countWordOccurrences('必看清单', '必')).toBe(1);
    expect(findBannedWords('最近天气不错').some((h) => h.word === '最')).toBe(false);
  });

  it('非引流限流词按词扣分：根治 1 个词扣 3 分', () => {
    const clean = checkXhsDraft({
      title: '护肤分享',
      body: '先说结论：坚持防晒很重要。\n第二段内容。\n第三段内容。',
    });
    const hit = checkXhsDraft({
      title: '护肤分享',
      body: '先说结论：这个方法能根治痘痘。\n第二段内容。\n第三段内容。',
    });
    const cleanRisk = clean.dimensions.find((d) => d.key === 'risk').score;
    const hitRisk = hit.dimensions.find((d) => d.key === 'risk').score;
    expect(hitRisk).toBe(cleanRisk - 3);
    expect(hit.bannedHits.some((h) => h.word === '根治' && h.category === '医疗功效')).toBe(true);
  });
});

describe('core/draftCheck：知乎草稿好坏分差 ≥ 20 分', () => {
  it('好草稿 98 分（优秀），差草稿 31 分，分差 67 分', () => {
    const good = checkZhihuDraft(parseDraftText(ZHIHU_DRAFT_SAMPLE_TEXT));
    expect(good.platform).toBe('zhihu');
    expect(good.totalScore).toBe(98);
    expect(good.tier).toBe('优秀');
    const bad = checkZhihuDraft(parseDraftText(ZHIHU_BAD_DRAFT_TEXT));
    expect(bad.totalScore).toBe(31);
    expect(bad.tier).toBe('偏弱');
    expect(good.totalScore - bad.totalScore).toBeGreaterThanOrEqual(20);
  });

  it('好草稿各维得分：开头 30 / 结构 25 / 论据 25 / 评论风险 18', () => {
    const good = checkZhihuDraft(parseDraftText(ZHIHU_DRAFT_SAMPLE_TEXT));
    const byKey = new Map(good.dimensions.map((d) => [d.key, d.score]));
    expect(byKey.get('opening')).toBe(30);
    expect(byKey.get('structure')).toBe(25);
    expect(byKey.get('evidence')).toBe(25);
    expect(byKey.get('commentRisk')).toBe(18);
    expect(good.dimensions).toHaveLength(4);
    expect(good.coreIssues).toHaveLength(3);
  });

  it('无信源断言扣分并警告；补来源后不扣', () => {
    const noSource = checkZhihuDraft({
      title: '测试',
      body: '先说结论：这个方法有效。\n研究表明，80% 的人都能学会。\n第二段。',
    });
    const withSource = checkZhihuDraft({
      title: '测试',
      body: '先说结论：这个方法有效。\n研究表明，80% 的人都能学会，来源：《2025 学习报告》。\n第二段。',
    });
    const noSourceEvidence = noSource.dimensions.find((d) => d.key === 'evidence').score;
    const withSourceEvidence = withSource.dimensions.find((d) => d.key === 'evidence').score;
    expect(withSourceEvidence).toBeGreaterThan(noSourceEvidence);
    expect(noSource.warnings.some((w) => w.includes('无信源断言'))).toBe(true);
    expect(withSource.warnings.some((w) => w.includes('无信源断言'))).toBe(false);
  });

  it('超 3000 字建议拆篇', () => {
    const longBody = `先说结论：很长。\n${'一、论点内容填充文字。'.repeat(300)}`;
    const result = checkZhihuDraft({ title: '测试', body: longBody });
    const structure = result.dimensions.find((d) => d.key === 'structure');
    expect(structure.findings.some((f) => f.includes('拆成上下两篇'))).toBe(true);
  });

  it('档位边界：85 优秀 / 60 良好 / 40 一般 / 39 偏弱；核心问题取最差 3 维', () => {
    expect(draftTier(85)).toBe('优秀');
    expect(draftTier(84)).toBe('良好');
    expect(draftTier(60)).toBe('良好');
    expect(draftTier(59)).toBe('一般');
    expect(draftTier(40)).toBe('一般');
    expect(draftTier(39)).toBe('偏弱');
    expect(
      buildDraftCoreIssues([
        { key: 'a', name: '甲', weight: 30, score: 30, findings: ['甲好'] },
        { key: 'b', name: '乙', weight: 25, score: 5, findings: ['乙差'] },
        { key: 'c', name: '丙', weight: 20, score: 20, findings: ['丙好'] },
        { key: 'd', name: '丁', weight: 15, score: 3, findings: ['丁差'] },
      ]),
    ).toEqual(['乙（5/25 分）：乙差', '丁（3/15 分）：丁差', '甲（30/30 分）：甲好']);
  });
});

describe('core/report：草稿报告模型与 Markdown', () => {
  it('草稿报告含总分/档位/核心问题，Markdown 可导出', () => {
    const result = checkXhsDraft(parseDraftText(XHS_DRAFT_SAMPLE_TEXT));
    const model = buildDraftReportModel(result, Date.UTC(2026, 11, 5, 9, 0, 0));
    expect(model.platform).toBe('xhs');
    expect(model.totalScore).toBe(94);
    expect(model.tier).toBe('优秀');
    expect(model.createdAtDisplay).toBe('2026-12-05 09:00');
    const md = serializeDraftReportToMarkdown(model);
    expect(md).toContain('# 小红书笔记草稿诊断报告');
    expect(md).toContain('总分：94 分（优秀）');
    expect(md).toContain('核心问题');
    expect(md).toContain('免费诊断到此为止');
    expect(model.markdown).toBe(md);
  });

  it('含引流词的草稿报告 Markdown 含限流词命中与警告', () => {
    const result = checkXhsDraft({
      title: '减脂餐做法',
      body: '减脂餐的做法很简单。\n想了解更多加微信咨询。',
    });
    const model = buildDraftReportModel(result, Date.UTC(2026, 11, 5, 9, 0, 0));
    const md = serializeDraftReportToMarkdown(model);
    expect(md).toContain('限流词命中');
    expect(md).toContain('微信');
    expect(md).toContain('置顶警告');
  });
});
