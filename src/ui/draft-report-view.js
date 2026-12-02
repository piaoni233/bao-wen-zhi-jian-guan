// @ts-check

import { el, showManualCopyModal, showToast } from './dom.js';
import { copyTextWithFallback, downloadTextFile } from '../storage/backup.js';
import { formatUtcDate } from '../core/date.js';
import { renderRewriteSection } from '../pay/paywall.js';

/**
 * 草稿诊断报告视图（T3）
 * 展示总分/档位、各维得分、核心问题、限流词命中与置顶警告。
 * 免费诊断到此为止；爆款改写区（T5）接在报告末尾，未解锁时打码展示。
 */

/**
 * @param {number} score
 * @param {number} max
 * @returns {string}
 */
function tierBadgeClass(score, max) {
  const ratio = max > 0 ? score / max : 0;
  if (ratio >= 0.85) return 'badge-green';
  if (ratio >= 0.6) return 'badge-blue';
  if (ratio >= 0.4) return 'badge-amber';
  return 'badge-red';
}

/**
 * @param {{
 *   draftReport: import('../types.js').DraftReportModel,
 *   onGoWorkspace: () => void,
 *   rewriteSection?: Parameters<typeof renderRewriteSection>[0]|null
 * }} props
 * @returns {HTMLElement}
 */
export function renderDraftReportView(props) {
  const { draftReport } = props;
  const root = el('div', { className: 'report-view draft-report-view' });
  const isXhs = draftReport.platform === 'xhs';

  const handleDownloadMd = () => {
    const compact = formatUtcDate(draftReport.createdAtUtcMs).replace(/-/g, '');
    const filename = `${isXhs ? '小红书笔记草稿诊断' : '知乎回答草稿诊断'}-${compact}.md`;
    const ok = downloadTextFile(filename, draftReport.markdown, 'text/markdown;charset=utf-8', true);
    if (ok) {
      showToast(`已触发下载：${filename}`, 'success');
    } else {
      showManualCopyModal('导出 Markdown（手动复制兜底）', draftReport.markdown);
    }
  };

  const handleCopyMd = async () => {
    const res = await copyTextWithFallback(draftReport.markdown);
    if (res.copied) {
      showToast('已复制草稿诊断 Markdown 到剪贴板', 'success');
    } else {
      showManualCopyModal('复制 Markdown 全文', draftReport.markdown);
    }
  };

  root.appendChild(
    el('section', { className: 'card report-toolbar-card' }, [
      el('div', { className: 'badge-row' }, [
        el('span', { className: 'badge badge-blue' }, [isXhs ? '小红书 · 草稿诊断' : '知乎 · 草稿诊断']),
        el('span', { className: 'badge badge-neutral' }, [`诊断时间 ${draftReport.createdAtDisplay}`]),
        el('span', { className: 'badge badge-neutral' }, ['本地确定性引擎']),
      ]),
      el('div', { className: 'action-btn-group' }, [
        el(
          'button',
          { type: 'button', id: 'export-md-btn', className: 'btn btn-primary', onClick: handleDownloadMd },
          ['导出 Markdown（下载）'],
        ),
        el(
          'button',
          { type: 'button', id: 'copy-md-btn', className: 'btn btn-secondary', onClick: handleCopyMd },
          ['复制 Markdown 全文'],
        ),
        el(
          'button',
          { type: 'button', className: 'btn btn-ghost', onClick: props.onGoWorkspace },
          ['返回工作台'],
        ),
      ]),
    ]),
  );

  // 总分卡片
  root.appendChild(
    el('section', { className: 'card' }, [
      el('h2', { className: 'section-title' }, ['草稿诊断总分']),
      el('div', { className: 'kpi-grid' }, [
        el('div', { className: 'kpi-item kpi-highlight' }, [
          el('div', { className: 'kpi-label' }, ['总分']),
          el('div', { className: 'kpi-value tabular-nums', id: 'draft-total-score' }, [
            `${draftReport.totalScore} 分`,
          ]),
        ]),
        el('div', { className: 'kpi-item' }, [
          el('div', { className: 'kpi-label' }, ['档位']),
          el('div', { className: 'kpi-value' }, [
            el('span', { className: `badge ${tierBadgeClass(draftReport.totalScore, 100)}`, id: 'draft-tier-badge' }, [
              draftReport.tier,
            ]),
          ]),
        ]),
      ]),
      el('p', { className: 'summary-headline' }, [`《${draftReport.title}》`]),
      draftReport.coverText
        ? el('p', { className: 'muted-text' }, [`封面文案：${draftReport.coverText}`])
        : null,
      el('p', { className: 'disclaimer-note' }, [
        '档位：≥85 优秀 / 60–84 良好 / 40–59 一般 / <40 偏弱。分数由本地确定性规则计算，不调用服务端 AI。',
      ]),
    ]),
  );

  // 置顶警告
  if (draftReport.warnings.length > 0) {
    root.appendChild(
      el('section', { className: 'card' }, [
        el('h2', { className: 'section-title' }, ['⚠️ 置顶警告']),
        el(
          'ul',
          { className: 'plain-list' },
          draftReport.warnings.map((w) => el('li', {}, [w])),
        ),
      ]),
    );
  }

  // 各维得分
  const dimsSection = el('section', { className: 'card' }, [
    el('h2', { className: 'section-title' }, ['各维得分']),
  ]);
  for (const d of draftReport.dimensions) {
    const pct = Math.round((d.score / d.weight) * 100);
    dimsSection.appendChild(
      el('article', { className: 'draft-dimension' }, [
        el('div', { className: 'ranking-head' }, [
          el('strong', { className: 'rank-title' }, [d.name]),
          el('span', { className: `badge ${tierBadgeClass(d.score, d.weight)}` }, [`${d.score}/${d.weight} 分`]),
        ]),
        el('div', { className: 'rank-bar-track' }, [
          el('div', { className: 'rank-bar-fill', style: `width: ${Math.max(6, pct)}%` }),
        ]),
        el(
          'ul',
          { className: 'plain-list' },
          d.findings.map((f) => el('li', {}, [f])),
        ),
      ]),
    );
  }
  root.appendChild(dimsSection);

  // 核心问题
  root.appendChild(
    el('section', { className: 'card' }, [
      el('h2', { className: 'section-title' }, ['核心问题（最值得先改的 3 条）']),
      el(
        'ol',
        { className: 'plain-list' },
        draftReport.coreIssues.map((issue) => el('li', {}, [issue])),
      ),
    ]),
  );

  // 限流词命中（小红书）
  if (draftReport.bannedHits.length > 0) {
    root.appendChild(
      el('section', { className: 'card' }, [
        el('h2', { className: 'section-title' }, ['限流词命中']),
        el('p', { className: 'disclaimer-note' }, [
          '词库为确定性启发式规则，不代表平台官方标准；命中不等于一定限流，仅提示建议改写。',
        ]),
        el(
          'ul',
          { className: 'plain-list tabular-nums' },
          draftReport.bannedHits.map((h) => el('li', {}, [`“${h.word}”×${h.count}（${h.category}）`])),
        ),
      ]),
    );
  }

  // 爆款改写区（T5 付费墙；免费诊断不受影响）
  if (props.rewriteSection) {
    root.appendChild(renderRewriteSection(props.rewriteSection));
  }

  return root;
}
