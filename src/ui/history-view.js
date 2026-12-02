// @ts-check

import { el, showModal, showToast } from './dom.js';
import { formatUtcMinute } from '../core/date.js';
import { calcMedian, calcRate, computeAnswerDelta } from '../core/calculator.js';
import { formatFixedHalfEven, formatPercent } from '../core/round.js';
import { normalizeTitle } from '../core/parser.js';

/**
 * 历史与跨期对比视图（详细设计 §6.1）
 * - 历史复盘列表（按时间倒序、支持原样回看、手动勾选两份报告并排对比与删除）
 * - 个人历史基线达标进度（累计 ≥ 10 篇真实回答）
 * - 同回答跨期追踪时间线与阶段增量对比
 */

/**
 * 格式化带正负号的整数差值。
 * @param {number} diff
 * @returns {string}
 */
function formatSignedInt(diff) {
  if (diff > 0) return `+${diff}`;
  return String(diff);
}

/**
 * 格式化带正负号的百分点差值（严格使用半偶舍入）。
 * @param {number|null} diffPp
 * @returns {string}
 */
function formatSignedPp(diffPp) {
  if (diffPp === null || !Number.isFinite(diffPp)) return '—';
  const absStr = formatFixedHalfEven(Math.abs(diffPp), 2);
  if (absStr === '0.00') return '0.00 pp';
  return diffPp > 0 ? `+${absStr} pp` : `-${absStr} pp`;
}

/**
 * 构造历史复盘报告中单篇回答的匹配键（用于两份报告共同回答对比）。
 * @param {import('../types.js').ParsedAnswer} ans
 * @returns {string}
 */
function makeReportAnswerKey(ans) {
  return `${normalizeTitle(ans.title)}::${ans.publishedDateStr || 'unknown'}`;
}

/**
 * 构建两份历史报告的并排对比面板。
 * @param {import('../types.js').ReviewRecord} first
 * @param {import('../types.js').ReviewRecord} second
 * @param {() => void} onClearSelection
 * @returns {HTMLElement}
 */
function buildReportComparisonPanel(first, second, onClearSelection) {
  // 按数据截至时间升序排列（较早为 A，较新为 B；若一致则按保存时间升序）
  const ordered = [first, second].sort((a, b) => {
    if (a.asOfUtcMs !== b.asOfUtcMs) return a.asOfUtcMs - b.asOfUtcMs;
    return a.createdAtUtcMs - b.createdAtUtcMs;
  });
  const revA = ordered[0];
  const revB = ordered[1];
  const rmA = revA.reportModel;
  const rmB = revB.reportModel;

  const weightedA = calcRate(rmA.totals.interactions, rmA.totals.views);
  const weightedB = calcRate(rmB.totals.interactions, rmB.totals.views);
  const weightedDiffPp =
    weightedA !== null && weightedB !== null ? weightedB - weightedA : null;

  const medianA = calcMedian(
    revA.answers.map((a) => calcRate(a.upvotes + a.collects + a.comments, a.views)),
  );
  const medianB = calcMedian(
    revB.answers.map((a) => calcRate(a.upvotes + a.collects + a.comments, a.views)),
  );
  const medianDiffPp = medianA !== null && medianB !== null ? medianB - medianA : null;

  /** @type {Array<{label:string, valA:string, valB:string, diff:string, diffClass?:string}>} */
  const metricRows = [
    {
      label: '回答篇数',
      valA: `${rmA.meta.itemCount} 篇`,
      valB: `${rmB.meta.itemCount} 篇`,
      diff: `${formatSignedInt(rmB.meta.itemCount - rmA.meta.itemCount)} 篇`,
    },
    {
      label: '总阅读',
      valA: String(rmA.totals.views),
      valB: String(rmB.totals.views),
      diff: formatSignedInt(rmB.totals.views - rmA.totals.views),
      diffClass: rmB.totals.views - rmA.totals.views < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '总赞同',
      valA: String(rmA.totals.upvotes),
      valB: String(rmB.totals.upvotes),
      diff: formatSignedInt(rmB.totals.upvotes - rmA.totals.upvotes),
      diffClass: rmB.totals.upvotes - rmA.totals.upvotes < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '总收藏',
      valA: String(rmA.totals.collects),
      valB: String(rmB.totals.collects),
      diff: formatSignedInt(rmB.totals.collects - rmA.totals.collects),
      diffClass: rmB.totals.collects - rmA.totals.collects < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '总评论',
      valA: String(rmA.totals.comments),
      valB: String(rmB.totals.comments),
      diff: formatSignedInt(rmB.totals.comments - rmA.totals.comments),
      diffClass: rmB.totals.comments - rmA.totals.comments < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '总互动',
      valA: String(rmA.totals.interactions),
      valB: String(rmB.totals.interactions),
      diff: formatSignedInt(rmB.totals.interactions - rmA.totals.interactions),
      diffClass: rmB.totals.interactions - rmA.totals.interactions < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '加权平均互动率',
      valA: rmA.summary.weightedEngagementRate,
      valB: rmB.summary.weightedEngagementRate,
      diff: formatSignedPp(weightedDiffPp),
      diffClass: weightedDiffPp !== null && weightedDiffPp < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '批内互动率中位数',
      valA: rmA.summary.medianEngagementRate,
      valB: rmB.summary.medianEngagementRate,
      diff: formatSignedPp(medianDiffPp),
      diffClass: medianDiffPp !== null && medianDiffPp < 0 ? 'delta-anomaly' : '',
    },
    {
      label: '本期表现最优',
      valA: rmA.roles.best ? `《${rmA.roles.best.answerTitle}》` : '—',
      valB: rmB.roles.best ? `《${rmB.roles.best.answerTitle}》` : '—',
      diff: '—',
    },
  ];

  const labelA = `报告 A（${rmA.meta.asOfDisplay}${revA.isSample ? ' · 示例' : ''}）`;
  const labelB = `报告 B（${rmB.meta.asOfDisplay}${revB.isSample ? ' · 示例' : ''}）`;

  const panel = el('div', { className: 'compare-panel' }, [
    el('div', { className: 'compare-panel-head' }, [
      el('div', {}, [
        el('h3', { className: 'subsection-title compare-panel-title' }, ['两份报告关键指标并排对比']),
        el('div', { className: 'muted-text small-note' }, [
          `报告 A：保存于 ${formatUtcMinute(revA.createdAtUtcMs)} ｜ 报告 B：保存于 ${formatUtcMinute(revB.createdAtUtcMs)}`,
        ]),
      ]),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-ghost btn-sm',
          onClick: onClearSelection,
        },
        ['关闭对比'],
      ),
    ]),
    el('div', { className: 'table-scroll-wrap' }, [
      el('table', { className: 'metrics-table tabular-nums compare-table' }, [
        el('thead', {}, [
          el('tr', {}, [
            el('th', {}, ['指标']),
            el('th', { className: 'num' }, [labelA]),
            el('th', { className: 'num' }, [labelB]),
            el('th', { className: 'num' }, ['B 较 A 变化']),
          ]),
        ]),
        el(
          'tbody',
          {},
          metricRows.map((row) =>
            el('tr', {}, [
              el('td', {}, [row.label]),
              el('td', { className: 'num' }, [row.valA]),
              el('td', { className: 'num' }, [row.valB]),
              el('td', { className: `num strong-cell ${row.diffClass || ''}` }, [row.diff]),
            ]),
          ),
        ),
      ]),
    ]),
  ]);

  // 共同回答对照（若两份报告包含同一篇回答）
  /** @type {Map<string, import('../types.js').ParsedAnswer>} */
  const mapA = new Map();
  for (const ans of revA.answers) {
    const key = makeReportAnswerKey(ans);
    if (!mapA.has(key)) mapA.set(key, ans);
  }
  const sharedPairs = [];
  for (const ansB of revB.answers) {
    const key = makeReportAnswerKey(ansB);
    const ansA = mapA.get(key);
    if (ansA) {
      sharedPairs.push({ ansA, ansB });
    }
  }

  if (sharedPairs.length > 0) {
    const sharedRows = sharedPairs.map(({ ansA, ansB }) => {
      const delta = computeAnswerDelta(ansA, ansB);
      const engA = calcRate(ansA.upvotes + ansA.collects + ansA.comments, ansA.views);
      const engB = calcRate(ansB.upvotes + ansB.collects + ansB.comments, ansB.views);
      const engDiffPp = engA !== null && engB !== null ? engB - engA : null;
      return el('tr', {}, [
        el('td', {}, [`《${ansB.title}》`]),
        el('td', { className: 'num' }, [`${ansA.views} → ${ansB.views} (${formatSignedInt(delta.viewsDelta)})`]),
        el('td', { className: 'num' }, [`${ansA.upvotes} → ${ansB.upvotes} (${formatSignedInt(delta.upvotesDelta)})`]),
        el('td', { className: 'num' }, [`${ansA.collects} → ${ansB.collects} (${formatSignedInt(delta.collectsDelta)})`]),
        el('td', { className: 'num' }, [`${ansA.comments} → ${ansB.comments} (${formatSignedInt(delta.commentsDelta)})`]),
        el('td', { className: 'num strong-cell' }, [
          `${formatPercent(engA)} → ${formatPercent(engB)} (${formatSignedPp(engDiffPp)})`,
        ]),
      ]);
    });

    panel.appendChild(
      el('div', { className: 'compare-shared-section' }, [
        el('h4', { className: 'subsection-title' }, [`共同回答明细变化（共 ${sharedPairs.length} 篇）`]),
        el('div', { className: 'table-scroll-wrap' }, [
          el('table', { className: 'metrics-table tabular-nums' }, [
            el('thead', {}, [
              el('tr', {}, [
                el('th', {}, ['问题标题']),
                el('th', { className: 'num' }, ['阅读 (A→B)']),
                el('th', { className: 'num' }, ['赞同 (A→B)']),
                el('th', { className: 'num' }, ['收藏 (A→B)']),
                el('th', { className: 'num' }, ['评论 (A→B)']),
                el('th', { className: 'num' }, ['互动率 (A→B)']),
              ]),
            ]),
            el('tbody', {}, sharedRows),
          ]),
        ]),
      ]),
    );
  }

  return panel;
}

/**
 * @param {{
 *   reviews: import('../types.js').ReviewRecord[],
 *   trackedAnswers: import('../types.js').AnswerIndexRecord[],
 *   baseline: import('../types.js').HistoryBaseline,
 *   onOpenReview: (review: import('../types.js').ReviewRecord) => void,
 *   onDeleteReview: (id: string) => Promise<void>,
 *   onGoWorkspace: () => void
 * }} props
 * @returns {HTMLElement}
 */
export function renderHistoryView(props) {
  const root = el('div', { className: 'history-view' });

  // 1. 个人历史基线进度卡
  const count = props.baseline.sampleCount;
  const pct = Math.min(100, Math.round((count / 10) * 100));
  const baselineText =
    count >= 10
      ? `已累计 ${count} 篇不重复真实回答，个人历史基线已激活（历史互动率中位数 ${formatPercent(props.baseline.medianEngagementRate)}）。`
      : `已累计 ${count} / 10 篇不重复真实回答（示例数据不计入），满 10 篇后自动开启“与你本人历史中位数对比”。`;

  root.appendChild(
    el('section', { className: 'card' }, [
      el('h2', { className: 'section-title' }, ['个人历史基线进度']),
      el('p', { className: 'muted-text' }, [baselineText]),
      el('div', { className: 'progress-track' }, [
        el('div', { className: 'progress-fill', style: `width: ${pct}%` }),
      ]),
    ]),
  );

  // 2. 同回答跨期追踪面板
  const multiTracked = props.trackedAnswers.filter((a) => a.timeline.length >= 2);
  const trackingCard = el('section', { className: 'card' }, [
    el('h2', { className: 'section-title' }, ['同回答跨期增量追踪']),
  ]);

  if (multiTracked.length === 0) {
    trackingCard.appendChild(
      el('p', { className: 'muted-text' }, [
        '暂无累计出现 ≥ 2 次的真实回答。对同一篇回答（相同问题标题 + 发布日期）在不同时间点再次复盘，即可在此查看各阶段阅读与互动增量趋势。',
      ]),
    );
  } else {
    for (const rec of multiTracked) {
      const rows = [];
      for (let i = 0; i < rec.timeline.length; i += 1) {
        const snap = rec.timeline[i];
        let deltaText = '首次基线';
        if (i > 0) {
          const prev = rec.timeline[i - 1];
          const delta = computeAnswerDelta(prev, snap);
          const sign = (n) => (n >= 0 ? `+${n}` : `${n}`);
          if (delta.hasAnomaly) {
            deltaText = `阅读 ${sign(delta.viewsDelta)} / 赞同 ${sign(delta.upvotesDelta)}（⚠️ 负增量）`;
          } else if (delta.viewsDelta === 0) {
            deltaText = '阅读 +0（无增长）';
          } else {
            deltaText = `阅读 ${sign(delta.viewsDelta)} / 赞同 ${sign(delta.upvotesDelta)} / 收藏 ${sign(delta.collectsDelta)} / 评论 ${sign(delta.commentsDelta)}（增量互动率 ${formatPercent(delta.incrementalEngagementRate)}）`;
          }
        }
        rows.push(
          el('tr', {}, [
            el('td', { className: 'nowrap' }, [snap.asOfDisplay || formatUtcMinute(snap.asOfUtcMs)]),
            el('td', { className: 'num' }, [String(snap.views)]),
            el('td', { className: 'num' }, [String(snap.upvotes)]),
            el('td', { className: 'num' }, [String(snap.collects)]),
            el('td', { className: 'num' }, [String(snap.comments)]),
            el('td', { className: 'num' }, [formatPercent(snap.engagementRate)]),
            el('td', {}, [deltaText]),
          ]),
        );
      }

      trackingCard.appendChild(
        el('div', { className: 'tracked-answer-card' }, [
          el('div', { className: 'tracked-head' }, [
            el('strong', {}, [`《${rec.title}》`]),
            el('span', { className: 'muted-text' }, [
              `发布日期 ${rec.publishedDateStr} · 已追踪 ${rec.timeline.length} 次`,
            ]),
          ]),
          el('div', { className: 'table-scroll-wrap' }, [
            el('table', { className: 'metrics-table tabular-nums' }, [
              el('thead', {}, [
                el('tr', {}, [
                  el('th', {}, ['数据截至时间']),
                  el('th', { className: 'num' }, ['阅读']),
                  el('th', { className: 'num' }, ['赞同']),
                  el('th', { className: 'num' }, ['收藏']),
                  el('th', { className: 'num' }, ['评论']),
                  el('th', { className: 'num' }, ['累计互动率']),
                  el('th', {}, ['较上次增量']),
                ]),
              ]),
              el('tbody', {}, rows),
            ]),
          ]),
        ]),
      );
    }
  }
  root.appendChild(trackingCard);

  // 3. 历史复盘记录列表（支持勾选两份报告手动并排对比）
  const listCard = el('section', { className: 'card' }, [
    el('h2', { className: 'section-title' }, [`历史复盘记录（共 ${props.reviews.length} 条）`]),
  ]);

  if (props.reviews.length === 0) {
    listCard.appendChild(
      el('div', { className: 'empty-inline' }, [
        el('p', { className: 'muted-text' }, [
          '暂无本地复盘记录，完成首次复盘后将自动保存在当前浏览器。',
        ]),
        el(
          'button',
          { type: 'button', className: 'btn btn-primary', onClick: props.onGoWorkspace },
          ['去复盘工作台开始第一次复盘'],
        ),
      ]),
    );
  } else {
    /** @type {string[]} */
    let selectedIds = [];
    const reviewById = new Map(props.reviews.map((r) => [r.id, r]));
    /** @type {Map<string, {checkbox: HTMLInputElement, card: HTMLElement}>} */
    const rowControls = new Map();

    const compareStatusEl = el('span', {
      className: 'muted-text small-note',
      id: 'compare-selection-status',
    });
    const compareBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        {
          type: 'button',
          id: 'compare-selected-btn',
          className: 'btn btn-primary btn-sm',
          disabled: true,
        },
        ['对比已选报告'],
      )
    );
    const clearSelectBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        {
          type: 'button',
          id: 'clear-compare-btn',
          className: 'btn btn-ghost btn-sm',
          disabled: true,
        },
        ['清空选择'],
      )
    );
    const comparePanelHost = el('div', { id: 'history-compare-panel' });

    const syncCompareUi = () => {
      const countSelected = selectedIds.length;
      if (props.reviews.length < 2) {
        compareStatusEl.textContent = '累计至少 2 条历史复盘记录后，可勾选任意 2 份报告并排对比关键指标。';
      } else if (countSelected === 0) {
        compareStatusEl.textContent = '勾选下方任意 2 份历史报告，即可并排对比总阅读、互动率等关键指标。';
      } else if (countSelected === 1) {
        compareStatusEl.textContent = '已勾选 1 / 2 份报告，再勾选 1 份即可并排对比。';
      } else {
        compareStatusEl.textContent = '已勾选 2 / 2 份报告，下方已展示并排对比（取消任意勾选可重选）。';
      }

      compareBtn.disabled = countSelected !== 2;
      clearSelectBtn.disabled = countSelected === 0;

      for (const [id, ctrl] of rowControls.entries()) {
        const isChecked = selectedIds.includes(id);
        ctrl.checkbox.checked = isChecked;
        ctrl.checkbox.disabled = !isChecked && countSelected >= 2;
        ctrl.card.classList.toggle('is-selected', isChecked);
      }

      comparePanelHost.replaceChildren();
      if (countSelected === 2) {
        const rev1 = reviewById.get(selectedIds[0]);
        const rev2 = reviewById.get(selectedIds[1]);
        if (rev1 && rev2) {
          comparePanelHost.appendChild(
            buildReportComparisonPanel(rev1, rev2, () => {
              selectedIds = [];
              syncCompareUi();
            }),
          );
        }
      }
    };

    compareBtn.addEventListener('click', () => {
      if (selectedIds.length !== 2) {
        showToast('请先勾选 2 份历史报告再进行对比', 'warning');
        return;
      }
      syncCompareUi();
      if (typeof comparePanelHost.scrollIntoView === 'function') {
        comparePanelHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });

    clearSelectBtn.addEventListener('click', () => {
      selectedIds = [];
      syncCompareUi();
    });

    listCard.appendChild(
      el('div', { className: 'compare-toolbar' }, [
        compareStatusEl,
        props.reviews.length >= 2
          ? el('div', { className: 'compare-toolbar-actions' }, [compareBtn, clearSelectBtn])
          : null,
      ]),
    );
    listCard.appendChild(comparePanelHost);

    const listEl = el('div', { className: 'history-list' });
    for (const rev of props.reviews) {
      const rm = rev.reportModel;
      const checkbox = /** @type {HTMLInputElement} */ (
        el('input', {
          type: 'checkbox',
          className: 'history-compare-checkbox',
          dataset: { compareReviewId: rev.id },
          'aria-label': `勾选对比：复盘截至 ${rm.meta.asOfDisplay}`,
        })
      );

      checkbox.addEventListener('change', () => {
        if (checkbox.checked) {
          if (!selectedIds.includes(rev.id) && selectedIds.length < 2) {
            selectedIds = [...selectedIds, rev.id];
          }
        } else {
          selectedIds = selectedIds.filter((id) => id !== rev.id);
        }
        syncCompareUi();
      });

      const selectWrap =
        props.reviews.length >= 2
          ? el('label', { className: 'history-select-label' }, [
              checkbox,
              el('span', { className: 'muted-text small-note' }, ['对比']),
            ])
          : null;

      const cardEl = el('article', { className: 'history-item-card' }, [
        selectWrap,
        el('div', { className: 'history-item-main' }, [
          el('div', { className: 'badge-row' }, [
            rev.isSample ? el('span', { className: 'badge badge-amber' }, ['示例']) : null,
            rev.aiDiagnosis ? el('span', { className: 'badge badge-green' }, ['含 AI 诊断']) : null,
            el('span', { className: 'badge badge-blue' }, [`${rm.meta.itemCount} 篇`]),
            el('span', { className: 'badge badge-neutral tabular-nums' }, [
              `加权互动率 ${rm.summary.weightedEngagementRate}`,
            ]),
          ]),
          el('div', { className: 'history-item-title' }, [
            `复盘截至 ${rm.meta.asOfDisplay}（总阅读 ${rm.totals.views}）`,
          ]),
          el('div', { className: 'muted-text small-note' }, [
            `保存于 ${formatUtcMinute(rev.createdAtUtcMs)} · 引擎 v${rev.engineVersion}`,
          ]),
        ]),
        el('div', { className: 'history-item-actions' }, [
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              onClick: () => props.onOpenReview(rev),
            },
            ['查看原报告'],
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn-ghost btn-sm text-danger',
              onClick: () => {
                showModal({
                  title: '删除复盘记录',
                  body: `确定要删除“复盘截至 ${rm.meta.asOfDisplay}”这条记录吗？删除后将自动重建同回答跨期索引。`,
                  confirmText: '确认删除',
                  danger: true,
                  onConfirm: async () => {
                    await props.onDeleteReview(rev.id);
                    showToast('已删除该条复盘记录', 'info');
                  },
                });
              },
            },
            ['删除'],
          ),
        ]),
      ]);

      rowControls.set(rev.id, { checkbox, card: cardEl });
      listEl.appendChild(cardEl);
    }
    listCard.appendChild(listEl);
    syncCompareUi();
  }
  root.appendChild(listCard);

  return root;
}
