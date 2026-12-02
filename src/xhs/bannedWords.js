// @ts-check

/**
 * 小红书限流词库（T3）
 * 约 80 个常见高风险词，分 5 类；命中按词提示。
 * 词库为确定性启发式规则，不代表平台官方标准；命中不等于一定限流，
 * 仅提示“建议改写”，由创作者自行判断。
 */

export const BANNED_WORD_CATEGORIES = {
  ABSOLUTE: '绝对化用语',
  DRAINAGE: '引流',
  MEDICAL: '医疗功效',
  FINANCIAL: '金融收益',
  MARKETING: '违规营销',
};

/**
 * @type {Array<{word: string, category: '绝对化用语'|'引流'|'医疗功效'|'金融收益'|'违规营销'}>}
 */
export const BANNED_WORDS = [
  // 绝对化用语（20）
  { word: '最', category: '绝对化用语' },
  { word: '第一', category: '绝对化用语' },
  { word: '必', category: '绝对化用语' },
  { word: '首选', category: '绝对化用语' },
  { word: '顶级', category: '绝对化用语' },
  { word: '最佳', category: '绝对化用语' },
  { word: '第一名', category: '绝对化用语' },
  { word: '国家级', category: '绝对化用语' },
  { word: '世界级', category: '绝对化用语' },
  { word: '最高级', category: '绝对化用语' },
  { word: '无敌', category: '绝对化用语' },
  { word: '100%', category: '绝对化用语' },
  { word: '保证', category: '绝对化用语' },
  { word: '肯定', category: '绝对化用语' },
  { word: '绝对', category: '绝对化用语' },
  { word: '必然', category: '绝对化用语' },
  { word: '唯一', category: '绝对化用语' },
  { word: '首创', category: '绝对化用语' },
  { word: '零风险', category: '绝对化用语' },
  { word: '永不', category: '绝对化用语' },
  // 引流（14）
  { word: '微信', category: '引流' },
  { word: '加微信', category: '引流' },
  { word: '微❤', category: '引流' },
  { word: 'VX', category: '引流' },
  { word: 'V信', category: '引流' },
  { word: '私信', category: '引流' },
  { word: '私聊', category: '引流' },
  { word: '加我', category: '引流' },
  { word: '联系我', category: '引流' },
  { word: '扫码', category: '引流' },
  { word: '公众号', category: '引流' },
  { word: '进群', category: '引流' },
  { word: '加群', category: '引流' },
  { word: '留联系方式', category: '引流' },
  // 医疗功效（16）
  { word: '根治', category: '医疗功效' },
  { word: '治愈', category: '医疗功效' },
  { word: '药到病除', category: '医疗功效' },
  { word: '排毒', category: '医疗功效' },
  { word: '祛痘神器', category: '医疗功效' },
  { word: '美白神器', category: '医疗功效' },
  { word: '瘦身神器', category: '医疗功效' },
  { word: '减肥神药', category: '医疗功效' },
  { word: '去皱', category: '医疗功效' },
  { word: '抗衰', category: '医疗功效' },
  { word: '增高', category: '医疗功效' },
  { word: '丰胸', category: '医疗功效' },
  { word: '生发', category: '医疗功效' },
  { word: '防脱', category: '医疗功效' },
  { word: '包治', category: '医疗功效' },
  { word: '特效药', category: '医疗功效' },
  // 金融收益（12）
  { word: '稳赚', category: '金融收益' },
  { word: '暴富', category: '金融收益' },
  { word: '日入过万', category: '金融收益' },
  { word: '躺赚', category: '金融收益' },
  { word: '月入十万', category: '金融收益' },
  { word: '零风险投资', category: '金融收益' },
  { word: '保本', category: '金融收益' },
  { word: '保收益', category: '金融收益' },
  { word: '高回报', category: '金融收益' },
  { word: '稳赚不赔', category: '金融收益' },
  { word: '一夜暴富', category: '金融收益' },
  { word: '财富自由', category: '金融收益' },
  // 违规营销（18）
  { word: '免费领取', category: '违规营销' },
  { word: '点击链接', category: '违规营销' },
  { word: '下单立减', category: '违规营销' },
  { word: '限时抢购', category: '违规营销' },
  { word: '最后一天', category: '违规营销' },
  { word: '清仓大甩卖', category: '违规营销' },
  { word: '亏本', category: '违规营销' },
  { word: '跳楼价', category: '违规营销' },
  { word: '买一送一', category: '违规营销' },
  { word: '秒杀', category: '违规营销' },
  { word: '拼单', category: '违规营销' },
  { word: '代购', category: '违规营销' },
  { word: '原单', category: '违规营销' },
  { word: 'A货', category: '违规营销' },
  { word: '高仿', category: '违规营销' },
  { word: '复刻', category: '违规营销' },
  { word: '盗版', category: '违规营销' },
  { word: '破解版', category: '违规营销' },
];

/** 引流词子集：命中则违规/限流风险维直接 0 分，并置顶警告。 */
export const DRAINAGE_WORDS = BANNED_WORDS.filter((w) => w.category === '引流').map((w) => w.word);

/** 绝对化用语子集（用于标题扣分）。 */
export const ABSOLUTE_WORDS = BANNED_WORDS.filter((w) => w.category === '绝对化用语').map((w) => w.word);

/** 单字绝对词的误伤排除：最近/最新/最后/最初、必须/必要/不必、第一天/第一步等不是绝对化表达。 */
const ABSOLUTE_EXCLUSIONS = {
  最: { next: new Set(['近', '新', '后', '初']) },
  必: { next: new Set(['须', '要']), prev: new Set(['不']) },
  第一: { next: new Set(['天', '次', '步', '个', '篇', '章', '节', '课', '批', '轮']) },
};

/**
 * 统计词在文本中的出现次数（带单字绝对词误伤排除）。
 * @param {string} text
 * @param {string} word
 * @returns {number}
 */
export function countWordOccurrences(text, word) {
  const haystack = String(text || '');
  if (!haystack || !word) return 0;
  const excl = ABSOLUTE_EXCLUSIONS[word];
  let count = 0;
  let idx = haystack.indexOf(word);
  while (idx !== -1) {
    const nextChar = haystack[idx + word.length] ?? '';
    const prevChar = idx > 0 ? haystack[idx - 1] : '';
    const skipped =
      excl && ((excl.next && excl.next.has(nextChar)) || (excl.prev && excl.prev.has(prevChar)));
    if (!skipped) count += 1;
    idx = haystack.indexOf(word, idx + word.length);
  }
  return count;
}

/**
 * 统计文本中命中的限流词（子串匹配，按出现次数倒序）。
 * @param {string} text
 * @returns {Array<{word: string, count: number, category: string}>}
 */
export function findBannedWords(text) {
  const haystack = String(text || '');
  if (!haystack) return [];
  /** @type {Array<{word: string, count: number, category: string}>} */
  const hits = [];
  for (const { word, category } of BANNED_WORDS) {
    const count = countWordOccurrences(haystack, word);
    if (count > 0) hits.push({ word, count, category });
  }
  hits.sort((a, b) => b.count - a.count || a.word.localeCompare(b.word, 'zh-Hans-CN'));
  return hits;
}

/**
 * 统计文本中命中的引流词。
 * @param {string} text
 * @returns {Array<{word: string, count: number, category: string}>}
 */
export function findDrainageWords(text) {
  return findBannedWords(text).filter((h) => h.category === '引流');
}
