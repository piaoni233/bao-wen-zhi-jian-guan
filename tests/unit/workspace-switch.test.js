// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { bootstrapApp } from '../../src/main.js';
import { parseDraftText } from '../../src/ui/workspace-view.js';

describe('爆文质检官 T1：平台 / 模式切换', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '#/workspace');
  });

  it('默认知乎复盘模式可用，品牌为爆文质检官', async () => {
    const root = document.getElementById('app');
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: new IDBFactory(), dbName: 'switch_test_db_1' },
    });

    expect(document.body.textContent).toContain('爆文质检官');
    expect(document.body.textContent).toContain('小红书 + 知乎爆款诊断');
    const tabs = [...document.querySelectorAll('.mode-tab')].map((b) => b.textContent);
    expect(tabs).toEqual(['知乎', '小红书', '复盘', '草稿诊断']);
    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.textContent).toBe('一键生成复盘报告');
  });

  it('切到小红书复盘已就绪：可载入小红书示例并生成报告', async () => {
    const root = document.getElementById('app');
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: new IDBFactory(), dbName: 'switch_test_db_2' },
    });

    const xhsTab = [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '小红书');
    xhsTab.click();
    expect(document.body.textContent).toContain('粘贴小红书笔记数据');
    expect(document.body.textContent).not.toContain('小红书复盘引擎开发中');
    const textarea = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    expect(textarea.placeholder).toContain('打工人一周减脂餐');
    const loadBtn = /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn'));
    expect(loadBtn).not.toBeNull();
    loadBtn.click();
    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.disabled).toBe(false);
  });

  it('切到草稿诊断已就绪：可载入草稿示例并诊断', async () => {
    const root = document.getElementById('app');
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: new IDBFactory(), dbName: 'switch_test_db_3' },
    });

    const draftTab = [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '草稿诊断');
    draftTab.click();
    expect(document.body.textContent).toContain('粘贴知乎回答草稿');
    expect(document.body.textContent).not.toContain('草稿诊断引擎开发中');
    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.textContent).toBe('开始草稿诊断');
    expect(genBtn.disabled).toBe(true);
    const loadBtn = /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn'));
    expect(loadBtn).not.toBeNull();
    loadBtn.click();
    expect(genBtn.disabled).toBe(false);

    expect(parseDraftText('')).toEqual({ title: '', coverText: '', body: '' });
    expect(
      parseDraftText('打工人一周减脂餐\n封面文案：一周减脂餐｜不到 100 块\n这一周全部自己做'),
    ).toEqual({
      title: '打工人一周减脂餐',
      coverText: '一周减脂餐｜不到 100 块',
      body: '这一周全部自己做',
    });
    expect(parseDraftText('为什么学 Python 写不出脚本？\n正文第一段\n正文第二段')).toEqual({
      title: '为什么学 Python 写不出脚本？',
      coverText: '',
      body: '正文第一段\n正文第二段',
    });
  });

  it('切回知乎复盘后示例流程仍可用', async () => {
    const root = document.getElementById('app');
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: new IDBFactory(), dbName: 'switch_test_db_4' },
    });

    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '小红书').click();
    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '知乎').click();
    const loadBtn = /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn'));
    expect(loadBtn).not.toBeNull();
    loadBtn.click();
    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.disabled).toBe(false);
  });
});
