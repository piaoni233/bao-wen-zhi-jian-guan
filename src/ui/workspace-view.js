// @ts-check

import { el, showModal, showToast } from './dom.js';
import { parseInputBlocks } from '../core/parser.js';
import { validateBatch } from '../core/validator.js';
import {
  formatUtcDateTimeLocal,
  parseDateTimeLocalValue,
  formatUtcMinute,
} from '../core/date.js';
import { ZHIHU_SAMPLE_TEXT, SAMPLE_AS_OF_UTC_MS, ZHIHU_DRAFT_SAMPLE_TEXT } from '../core/zhihu-sample.js';
import { XHS_SAMPLE_TEXT, XHS_SAMPLE_AS_OF_UTC_MS, XHS_DRAFT_SAMPLE_TEXT } from '../core/xhs-sample.js';

/**
 * 复盘工作台视图（详细设计 §2.6、§6.1、§6.2）
 * 支持文本粘贴、折叠式逐篇添加助手、实时定位校验、软警示确认框与虚构示例载入。
 */

const PLACEHOLDER_TEXT = `标题：为什么很多人学完 Python 语法还是写不出实用脚本？
发布时间：2026-11-15 10:00
阅读：16000
赞同：480
收藏：560
评论：80
回答类型：干货
代表性评论：
- 讲透了，从报错反推需求那段很受教
- 请问初学者做自动化脚本推荐先用哪个标准库？

---
标题：粘贴第 2 篇、第 3 篇回答数据（用空行或 --- 分隔）`;

const XHS_PLACEHOLDER_TEXT = `标题：打工人一周减脂餐，花费不到 100 块
发布时间：2026-11-16 12:00
阅读量：18200
点赞：1240
收藏：980
评论：156
代表性评论：
- 调料价格能不能写清楚，怕超预算

---
标题：粘贴第 2 篇、第 3 篇笔记数据（用空行或 --- 分隔）`;

const ZHIHU_DRAFT_PLACEHOLDER_TEXT = `第一行写回答标题，其余写草稿正文。

示例：
为什么很多人学完 Python 语法还是写不出实用脚本？
学完语法却写不出脚本，问题不在语法本身，而在缺少“从需求反推”的练习路径。本文先给结论，再拆三步……`;

const XHS_DRAFT_PLACEHOLDER_TEXT = `第一行写笔记标题，第二行可写「封面文案：……」，其余写正文。

示例：
打工人一周减脂餐，花费不到 100 块
封面文案：一周减脂餐｜不到 100 块
这一周的减脂餐全部自己做，花费不到 100 块，先说结论……`;

/**
 * 聚焦并选中 textarea 中指定 1-based 行号。
 * @param {HTMLTextAreaElement} textarea
 * @param {number} lineNo
 */
function focusLineInTextarea(textarea, lineNo) {
  const lines = textarea.value.split('\n');
  const clamped = Math.max(1, Math.min(lineNo, lines.length));
  let offset = 0;
  for (let i = 0; i < clamped - 1; i += 1) {
    offset += lines[i].length + 1;
  }
  const lineLen = lines[clamped - 1]?.length ?? 0;
  textarea.focus();
  textarea.setSelectionRange(offset, offset + lineLen);
}

/**
 * 解析草稿文本：第一行非空行是标题；小红书草稿可选第二行「封面文案：」。
 * @param {string} text
 * @returns {{title: string, coverText: string, body: string}}
 */
export function parseDraftText(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim());
  const nonEmpty = lines.filter(Boolean);
  if (nonEmpty.length === 0) {
    return { title: '', coverText: '', body: '' };
  }
  const title = nonEmpty[0];
  let coverText = '';
  let bodyLines = nonEmpty.slice(1);
  const coverMatch = /^封面文案[：:]\s*(.+)$/.exec(bodyLines[0] ?? '');
  if (coverMatch) {
    coverText = coverMatch[1].trim();
    bodyLines = bodyLines.slice(1);
  }
  return { title, coverText, body: bodyLines.join('\n') };
}

/**
 * @param {{
 *   rawText: string,
 *   asOfUtcMs: number,
 *   isSample: boolean,
 *   settings: import('../types.js').Settings,
 *   platform: import('../types.js').Platform,
 *   workMode: import('../types.js').WorkMode,
 *   onChangePlatform: (platform: import('../types.js').Platform) => void,
 *   onChangeWorkMode: (mode: import('../types.js').WorkMode) => void,
 *   onChangeText: (text: string, isSample: boolean) => void,
 *   onChangeAsOf: (utcMs: number) => void,
 *   onGenerate: (parsed: import('../types.js').ParseResult, validation: import('../types.js').ValidationResult) => Promise<void>,
 *   onGenerateDraft: (draft: {title: string, coverText: string, body: string}) => Promise<void>
 * }} props
 * @returns {HTMLElement}
 */
export function renderWorkspaceView(props) {
  const wrapper = el('div', { className: 'workspace-view' });

  const platform = props.platform;
  const workMode = props.workMode;
  const isDraft = workMode === 'draft';
  // T3 已落地草稿诊断引擎：复盘与草稿模式全平台就绪
  const isXhs = platform === 'xhs';
  const activeSampleText = isXhs ? XHS_SAMPLE_TEXT : ZHIHU_SAMPLE_TEXT;
  const activeSampleAsOfUtcMs = isXhs ? XHS_SAMPLE_AS_OF_UTC_MS : SAMPLE_AS_OF_UTC_MS;
  const activeDraftSampleText = isXhs ? XHS_DRAFT_SAMPLE_TEXT : ZHIHU_DRAFT_SAMPLE_TEXT;
  const itemNoun = isXhs ? '笔记' : '回答';
  const likeLabel = isXhs ? '点赞' : '赞同';

  let currentText = props.rawText;
  let currentAsOfUtcMs = props.asOfUtcMs;
  let currentIsSample = props.isSample;

  const placeholderText = isDraft
    ? platform === 'xhs'
      ? XHS_DRAFT_PLACEHOLDER_TEXT
      : ZHIHU_DRAFT_PLACEHOLDER_TEXT
    : platform === 'xhs'
      ? XHS_PLACEHOLDER_TEXT
      : PLACEHOLDER_TEXT;

  const editorTitle = isDraft
    ? platform === 'xhs'
      ? '粘贴小红书笔记草稿'
      : '粘贴知乎回答草稿'
    : platform === 'xhs'
      ? '粘贴小红书笔记数据'
      : '粘贴知乎回答数据';

  /** @param {string} label @param {boolean} active @param {() => void} onClick */
  const modeTab = (label, active, onClick) =>
    el(
      'button',
      {
        type: 'button',
        className: `mode-tab ${active ? 'is-active' : ''}`,
        onClick,
      },
      [label],
    );

  const switchBar = el('section', { className: 'card switch-bar-card' }, [
    el('div', { className: 'switch-group' }, [
      el('span', { className: 'switch-label' }, ['平台']),
      modeTab('知乎', platform === 'zhihu', () => props.onChangePlatform('zhihu')),
      modeTab('小红书', platform === 'xhs', () => props.onChangePlatform('xhs')),
    ]),
    el('div', { className: 'switch-group' }, [
      el('span', { className: 'switch-label' }, ['模式']),
      modeTab('复盘', workMode === 'review', () => props.onChangeWorkMode('review')),
      modeTab('草稿诊断', workMode === 'draft', () => props.onChangeWorkMode('draft')),
    ]),
  ]);

  const asOfInput = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'datetime-local',
      id: 'as-of-input',
      className: 'input-control',
      value: formatUtcDateTimeLocal(currentAsOfUtcMs),
    })
  );

  const sampleBadge = el(
    'span',
    { className: `badge badge-amber ${currentIsSample ? '' : 'is-hidden'}` },
    ['示例数据（虚构）'],
  );

  const textarea = /** @type {HTMLTextAreaElement} */ (
    el('textarea', {
      id: 'paste-input',
      className: 'paste-textarea',
      rows: 15,
      placeholder: placeholderText,
      value: currentText,
    })
  );

  const feedbackBox = el('div', { className: 'feedback-panel', id: 'validation-feedback' });

  const generateBtn = /** @type {HTMLButtonElement} */ (
    el(
      'button',
      {
        type: 'button',
        id: 'generate-report-btn',
        className: 'btn btn-primary btn-lg',
      },
      [isDraft ? '开始草稿诊断' : '一键生成复盘报告'],
    )
  );

  /** @type {import('../types.js').ParseResult} */
  let latestParse = parseInputBlocks(currentText, { maskHandles: props.settings.maskMentionHandles, platform });
  /** @type {import('../types.js').ValidationResult} */
  let latestValidation = validateBatch(latestParse, props.settings, currentAsOfUtcMs, { platform });

  const updateValidationUi = () => {
    sampleBadge.classList.toggle('is-hidden', !currentIsSample);
    feedbackBox.replaceChildren();

    if (isDraft) {
      // 草稿模式：只校验标题 + 正文是否齐全，不走复盘的数据块解析
      const draft = parseDraftText(currentText);
      const hasTitle = Boolean(draft.title);
      const hasBody = Boolean(draft.body);
      feedbackBox.replaceChildren();
      if (!hasTitle || !hasBody) {
        feedbackBox.appendChild(
          el('div', { className: 'alert-box alert-info' }, [
            el('div', { className: 'alert-title' }, ['请先粘贴草稿']),
            el('div', { className: 'issue-msg' }, [
              '第一行写标题，其余写正文；小红书草稿第二行可写「封面文案：……」。',
            ]),
          ]),
        );
      } else {
        feedbackBox.appendChild(
          el('div', { className: 'parse-status-bar' }, [
            el('span', { className: 'status-pill' }, [`标题：${draft.title}`]),
            el('span', { className: 'muted-text' }, [
              `正文 ${[...draft.body].length} 字${draft.coverText ? ' · 含封面文案' : ''}`,
            ]),
          ]),
        );
      }
      generateBtn.disabled = !hasTitle || !hasBody;
      generateBtn.textContent = '开始草稿诊断';
      return;
    }

    latestParse = parseInputBlocks(currentText, { maskHandles: props.settings.maskMentionHandles, platform });
    latestValidation = validateBatch(latestParse, props.settings, currentAsOfUtcMs, { platform });

    sampleBadge.classList.toggle('is-hidden', !currentIsSample);
    feedbackBox.replaceChildren();

    const summaryBar = el('div', { className: 'parse-status-bar' }, [
      el('span', { className: 'status-pill' }, [
        `已识别 ${latestParse.items.length} / ${latestParse.totalBlocks} 篇有效${itemNoun}`,
      ]),
      el('span', { className: 'muted-text' }, [
        `数据截至：${formatUtcMinute(currentAsOfUtcMs)}（用于计算每篇数据龄）`,
      ]),
    ]);
    feedbackBox.appendChild(summaryBar);

    if (latestValidation.blockingErrors.length > 0) {
      const errList = el('ul', { className: 'issue-list' });
      for (const err of latestValidation.blockingErrors) {
        const jumpBtn =
          err.blockIndex > 0
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'link-btn',
                  onClick: () => focusLineInTextarea(textarea, err.line),
                },
                [`定位第 ${err.line} 行`],
              )
            : null;
        errList.appendChild(
          el('li', { className: 'issue-item issue-error' }, [
            el('div', { className: 'issue-head' }, [
              el('span', { className: 'issue-msg' }, [err.message]),
              jumpBtn,
            ]),
            err.fixHint ? el('div', { className: 'issue-hint' }, [`修改建议：${err.fixHint}`]) : null,
          ]),
        );
      }
      feedbackBox.appendChild(
        el('div', { className: 'alert-box alert-error', role: 'alert' }, [
          el('div', { className: 'alert-title' }, [
            `发现 ${latestValidation.blockingErrors.length} 处阻断问题，请修正后再生成报告：`,
          ]),
          errList,
        ]),
      );
    }

    if (latestValidation.softWarnings.length > 0) {
      const warnList = el('ul', { className: 'issue-list' });
      for (const w of latestValidation.softWarnings) {
        warnList.appendChild(
          el('li', { className: 'issue-item issue-warning' }, [
            el('div', { className: 'issue-msg' }, [w.message]),
            w.fixHint ? el('div', { className: 'issue-hint' }, [w.fixHint]) : null,
          ]),
        );
      }
      feedbackBox.appendChild(
        el('div', { className: 'alert-box alert-warning' }, [
          el('div', { className: 'alert-title' }, [
            `发现 ${latestValidation.softWarnings.length} 条数据核对警示（点击生成时需二次确认）：`,
          ]),
          warnList,
        ]),
      );
    }

    if (latestValidation.notices.length > 0) {
      const noticeList = el('ul', { className: 'issue-list' });
      for (const n of latestValidation.notices) {
        noticeList.appendChild(
          el('li', { className: 'issue-item issue-notice' }, [
            el('div', { className: 'issue-msg' }, [n.message]),
            n.fixHint ? el('div', { className: 'issue-hint' }, [n.fixHint]) : null,
          ]),
        );
      }
      feedbackBox.appendChild(
        el('div', { className: 'alert-box alert-info' }, [
          el('div', { className: 'alert-title' }, ['口径与状态提示：']),
          noticeList,
        ]),
      );
    }

    generateBtn.disabled = !latestValidation.canGenerate;
  };

  let isGenerating = false;

  const syncFromInputs = () => {
    const nextText = textarea.value;
    if (nextText !== currentText) {
      currentText = nextText;
      if (currentIsSample && currentText.trim() !== activeSampleText.trim()) {
        currentIsSample = false;
      }
      props.onChangeText(currentText, currentIsSample);
    }
    const parsedMs = parseDateTimeLocalValue(asOfInput.value);
    if (parsedMs !== null && parsedMs !== currentAsOfUtcMs) {
      currentAsOfUtcMs = parsedMs;
      props.onChangeAsOf(parsedMs);
    }
  };

  const handleAsOfUpdate = () => {
    const parsedMs = parseDateTimeLocalValue(asOfInput.value);
    if (parsedMs !== null && parsedMs !== currentAsOfUtcMs) {
      currentAsOfUtcMs = parsedMs;
      props.onChangeAsOf(parsedMs);
      updateValidationUi();
    }
  };

  asOfInput.addEventListener('change', handleAsOfUpdate);
  asOfInput.addEventListener('input', handleAsOfUpdate);

  const handleTextUpdate = () => {
    currentText = textarea.value;
    if (currentIsSample && currentText.trim() !== activeSampleText.trim()) {
      currentIsSample = false;
    }
    props.onChangeText(currentText, currentIsSample);
    updateValidationUi();
  };

  textarea.addEventListener('input', handleTextUpdate);
  textarea.addEventListener('change', handleTextUpdate);

  const loadSampleBtn = el(
    'button',
    {
      type: 'button',
      id: 'load-sample-btn',
      className: 'btn btn-secondary',
      onClick: () => {
        if (isDraft) {
          currentText = activeDraftSampleText;
          currentIsSample = false;
          textarea.value = currentText;
          props.onChangeText(currentText, false);
          updateValidationUi();
          showToast(isXhs ? '已载入小红书草稿诊断示例' : '已载入知乎草稿诊断示例', 'info');
          return;
        }
        currentText = activeSampleText;
        currentAsOfUtcMs = activeSampleAsOfUtcMs;
        currentIsSample = true;
        textarea.value = currentText;
        asOfInput.value = formatUtcDateTimeLocal(currentAsOfUtcMs);
        props.onChangeAsOf(currentAsOfUtcMs);
        props.onChangeText(currentText, true);
        updateValidationUi();
        showToast(
          isXhs
            ? '已载入 3 篇小红书虚构示例数据'
            : '已载入 3 篇知乎虚构示例数据（含预生成 A′ AI 诊断示例）',
          'info',
        );
      },
    },
    ['载入示例（虚构）'],
  );

  const clearBtn = el(
    'button',
    {
      type: 'button',
      id: 'clear-input-btn',
      className: 'btn btn-ghost',
      onClick: () => {
        currentText = '';
        currentIsSample = false;
        textarea.value = '';
        props.onChangeText('', false);
        updateValidationUi();
      },
    },
    ['清空'],
  );

  const runGenerate = async () => {
    if (isGenerating) return;
    isGenerating = true;
    generateBtn.disabled = true;
    generateBtn.textContent = isDraft ? '正在诊断草稿…' : '正在生成复盘报告…';
    try {
      if (isDraft) {
        await props.onGenerateDraft(parseDraftText(currentText));
      } else {
        await props.onGenerate(latestParse, latestValidation);
      }
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : '生成时发生异常，请重试';
      showToast(msg, 'error', 4500);
    } finally {
      isGenerating = false;
      generateBtn.textContent = isDraft ? '开始草稿诊断' : '一键生成复盘报告';
      generateBtn.disabled = isDraft ? !parseDraftText(currentText).title : !latestValidation.canGenerate;
    }
  };

  generateBtn.addEventListener('click', async () => {
    if (isGenerating) return;
    syncFromInputs();
    updateValidationUi();
    if (isDraft) {
      const draft = parseDraftText(currentText);
      if (!draft.title || !draft.body) {
        showToast('请先粘贴草稿：第一行写标题，其余写正文', 'error');
        return;
      }
      await runGenerate();
      return;
    }
    if (!latestValidation.canGenerate) {
      showToast('请先修正上方阻断错误再生成报告', 'error');
      return;
    }
    if (latestValidation.needsConfirmation) {
      const warnBody = el('div', {}, [
        el('p', {}, [`检测到以下数据在常规${isXhs ? '小红书' : '知乎'}统计中较为少见，请核对是否误填了字段：`]),
        el(
          'ul',
          { className: 'modal-warn-list' },
          latestValidation.softWarnings.map((w) => el('li', {}, [w.message])),
        ),
      ]);
      showModal({
        title: '数据异常核对确认',
        body: warnBody,
        confirmText: '确认数据无误，继续生成',
        cancelText: '返回修改',
        onConfirm: async () => {
          await runGenerate();
        },
      });
      return;
    }
    await runGenerate();
  });

  // 折叠式逐篇添加助手（详细设计 §2.6）
  const helperTitle = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'text',
      className: 'input-control',
      placeholder: isXhs ? '例如：打工人一周减脂餐，花费不到 100 块' : '例如：如何系统提升技术写作能力？',
    })
  );
  const helperDate = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'datetime-local',
      className: 'input-control',
      value: formatUtcDateTimeLocal(currentAsOfUtcMs - 3 * 86_400_000),
    })
  );
  const helperViews = /** @type {HTMLInputElement} */ (
    el('input', { type: 'text', className: 'input-control', placeholder: '如 12000 或 1.2万' })
  );
  const helperUpvotes = /** @type {HTMLInputElement} */ (
    el('input', { type: 'text', className: 'input-control', placeholder: '如 320' })
  );
  const helperCollects = /** @type {HTMLInputElement} */ (
    el('input', { type: 'text', className: 'input-control', placeholder: '如 410' })
  );
  const helperComments = /** @type {HTMLInputElement} */ (
    el('input', { type: 'text', className: 'input-control', placeholder: '如 45' })
  );
  const helperCategory = /** @type {HTMLSelectElement} */ (
    el('select', { className: 'input-control' }, [
      el('option', { value: '' }, [isXhs ? '不指定笔记类型（可选）' : '不指定回答类型（可选）']),
      el('option', { value: '干货' }, ['干货']),
      ...(isXhs
        ? [
            el('option', { value: '种草' }, ['种草']),
            el('option', { value: '教程' }, ['教程']),
            el('option', { value: '测评' }, ['测评']),
            el('option', { value: '日常' }, ['日常']),
          ]
        : [
            el('option', { value: '观点' }, ['观点']),
            el('option', { value: '经历' }, ['经历']),
            el('option', { value: '测评' }, ['测评']),
          ]),
    ])
  );
  const helperCommentsText = /** @type {HTMLTextAreaElement} */ (
    el('textarea', {
      className: 'input-control',
      rows: 3,
      placeholder: '每行粘贴一条代表性评论（可选，建议 ≤ 5 条）',
    })
  );

  const appendBlockBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: () => {
        const title = helperTitle.value.trim();
        if (!title) {
          showToast(isXhs ? '请先填写笔记标题' : '请先填写问题标题', 'warning');
          helperTitle.focus();
          return;
        }
        const pub = helperDate.value ? helperDate.value.replace('T', ' ') : '';
        const lines = [
          `标题：${title}`,
          `发布时间：${pub}`,
          `${isXhs ? '阅读量' : '阅读'}：${helperViews.value.trim() || '0'}`,
          `${likeLabel}：${helperUpvotes.value.trim() || '0'}`,
          `收藏：${helperCollects.value.trim() || '0'}`,
          `评论：${helperComments.value.trim() || '0'}`,
        ];
        if (helperCategory.value) {
          lines.push(`${isXhs ? '类型' : '回答类型'}：${helperCategory.value}`);
        }
        const cLines = helperCommentsText.value
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (cLines.length > 0) {
          lines.push('代表性评论：');
          for (const cl of cLines) {
            lines.push(cl.startsWith('-') ? cl : `- ${cl}`);
          }
        }
        const block = lines.join('\n');
        currentText = currentText.trim() ? `${currentText.trim()}\n\n---\n${block}` : block;
        currentIsSample = false;
        textarea.value = currentText;
        props.onChangeText(currentText, false);
        updateValidationUi();
        helperTitle.value = '';
        helperViews.value = '';
        helperUpvotes.value = '';
        helperCollects.value = '';
        helperComments.value = '';
        helperCommentsText.value = '';
        showToast('已按标准格式追加到待复盘文本', 'success');
      },
    },
    ['加入待复盘文本'],
  );

  const helperDetails = el('details', { className: 'helper-accordion' }, [
    el('summary', { className: 'helper-summary' }, ['逐篇添加助手（表单填写，防格式出错）']),
    el('div', { className: 'helper-form-grid' }, [
      el('label', { className: 'form-field form-field-full' }, [
        el('span', {}, [isXhs ? '笔记标题 *' : '问题标题 *']),
        helperTitle,
      ]),
      el('label', { className: 'form-field' }, [el('span', {}, ['发布时间 *']), helperDate]),
      el('label', { className: 'form-field' }, [
        el('span', {}, [isXhs ? '笔记类型（可选）' : '回答类型（可选）']),
        helperCategory,
      ]),
      el('label', { className: 'form-field' }, [el('span', {}, [isXhs ? '阅读量 *' : '阅读 *']), helperViews]),
      el('label', { className: 'form-field' }, [el('span', {}, [`${likeLabel} *`]), helperUpvotes]),
      el('label', { className: 'form-field' }, [el('span', {}, ['收藏 *']), helperCollects]),
      el('label', { className: 'form-field' }, [el('span', {}, ['评论 *']), helperComments]),
      el('label', { className: 'form-field form-field-full' }, [
        el('span', {}, ['代表性评论（每行一条，可选）']),
        helperCommentsText,
      ]),
      el('div', { className: 'form-field-full' }, [appendBlockBtn]),
    ]),
  ]);

  const toolbarNote = isDraft
    ? '草稿诊断只看文本本身，不需要历史数据：第一行写标题，其余写正文；小红书草稿第二行可写「封面文案：……」。'
    : platform === 'xhs'
      ? '建议粘贴 3 篇以上小红书笔记数据（用空行或 --- 分隔）。支持“18,200 / 1.2万 / 3千”写法，拒绝“10万+ / 1.2w”等模糊估算；所有计算均在本地完成。'
      : '建议粘贴 3 篇以上知乎回答数据（用空行或 --- 分隔）。支持“18,200 / 1.2万 / 3千”写法，拒绝“10万+ / 1.2w”等模糊估算；所有计算均在本地完成。';

  const topToolbar = el('section', { className: 'card toolbar-card' }, [
    el('div', { className: 'toolbar-row' }, [
      isDraft
        ? null
        : el('label', { className: 'as-of-group', for: 'as-of-input' }, [
            el('span', { className: 'toolbar-label' }, ['数据截至时间']),
            asOfInput,
          ]),
      el('div', { className: 'toolbar-actions' }, [
        sampleBadge,
        loadSampleBtn,
        clearBtn,
      ]),
    ]),
    el('p', { className: 'muted-text small-note' }, [toolbarNote]),
  ]);

  const editorCard = el('section', { className: 'card' }, [
    el('div', { className: 'card-header' }, [
      el('h2', { className: 'section-title' }, [editorTitle]),
      el('span', { className: 'muted-text' }, [
        isDraft
          ? '标题 + 正文即可诊断，无需任何数据'
          : isXhs
            ? '支持别名：笔记标题 / 发布日期 / 阅读量 / 点赞 / 收藏数 / 评论数 / 分享'
            : '支持别名：问题标题 / 发布日期 / 阅读量 / 赞同数 / 收藏数 / 评论数 / 喜欢 / 分享',
      ]),
    ]),
    textarea,
    isDraft ? null : helperDetails,
    feedbackBox,
    el('div', { className: 'workspace-cta' }, [generateBtn]),
  ]);

  wrapper.appendChild(switchBar);
  wrapper.appendChild(topToolbar);
  wrapper.appendChild(editorCard);

  updateValidationUi();
  return wrapper;
}
