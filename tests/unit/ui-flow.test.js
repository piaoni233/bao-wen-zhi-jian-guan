// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { bootstrapApp } from '../../src/main.js';

describe('UI core flows (JSDOM integration)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '#/workspace');
  });

  it('runs sample flow with A′ pre-generated AI, exports Markdown (copy fallback), and keeps sample out of real baseline', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();
    const app = await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_1' },
    });

    // Click load sample
    const loadBtn = /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn'));
    loadBtn.click();

    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.disabled).toBe(false);
    genBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector('.report-view')).not.toBeNull();
    });

    const reportText = document.body.textContent || '';
    expect(reportText).toContain('示例数据（虚构）');
    expect(reportText).toContain('AI 示例输出（预先生成，非实时）');
    expect(reportText).toContain('54400');
    expect(reportText).toContain('4.00%');
    expect(reportText).toContain('行动建议清单');
    expect(reportText).toContain('下次复盘粘贴块');

    // Copy Markdown fallback modal (jsdom has no navigator.clipboard)
    const copyBtn = /** @type {HTMLButtonElement} */ (document.getElementById('copy-md-btn'));
    copyBtn.click();
    await vi.waitFor(() => {
      expect(document.querySelector('.manual-copy-textarea')).not.toBeNull();
    });
    const fallbackTa = /** @type {HTMLTextAreaElement} */ (document.querySelector('.manual-copy-textarea'));
    expect(fallbackTa.value).toContain('# 知乎回答表现复盘报告');
    expect(fallbackTa.value).toContain('4.00%');

    // Close modal & switch to history
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-close')).click();
    app.navigate('history');
    expect(document.body.textContent).toContain('已累计 0 / 10 篇不重复真实回答');
    expect(document.body.textContent).toContain('历史复盘记录（共 1 条）');

  });

  it('supports two consecutive real reviews and displays cross-period deltas in report and history', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();
    const app = await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_2' },
    });

    const batch1 = `标题：回答甲
发布时间：2026-11-10 10:00
阅读：2000
赞同：80
收藏：100
评论：10

标题：回答乙
发布时间：2026-11-12 10:00
阅读：3000
赞同：90
收藏：60
评论：15

标题：回答丙
发布时间：2026-11-14 10:00
阅读：5000
赞同：100
收藏：50
评论：20`;

    const asOfInput = /** @type {HTMLInputElement} */ (document.getElementById('as-of-input'));
    const pasteInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));

    asOfInput.value = '2026-11-20T18:00';
    asOfInput.dispatchEvent(new Event('change'));
    pasteInput.value = batch1;
    pasteInput.dispatchEvent(new Event('input'));

    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.report-view')).not.toBeNull();
    });

    // Return to workspace, advance asOf and increase views/upvotes for 回答甲
    app.navigate('workspace');
    const asOfInput2 = /** @type {HTMLInputElement} */ (document.getElementById('as-of-input'));
    const pasteInput2 = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    asOfInput2.value = '2026-11-25T18:00';
    asOfInput2.dispatchEvent(new Event('change'));
    pasteInput2.value = batch1
      .replace('阅读：2000', '阅读：3000')
      .replace('赞同：80', '赞同：130')
      .replace('收藏：100', '收藏：140')
      .replace('评论：10', '评论：20');
    pasteInput2.dispatchEvent(new Event('input'));

    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('同回答跨期增量对比');
    });
    expect(document.body.textContent).toContain('阅读 +1000');
    expect(document.body.textContent).toContain('赞同 +50');

    // History view shows tracked timeline
    app.navigate('history');
    expect(document.body.textContent).toContain('同回答跨期增量追踪');
    expect(document.body.textContent).toContain('已追踪 2 次');
  });

  it('enforces blocking errors, soft-warning confirmation modal, <3 notice, and degraded storage banner', async () => {
    const root = document.getElementById('app');
    await bootstrapApp(root, { storageOptions: { forceMemory: true } });

    // Degraded banner visible
    expect(document.querySelector('.degraded-banner')).not.toBeNull();

    const pasteInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    const asOfInput = /** @type {HTMLInputElement} */ (document.getElementById('as-of-input'));
    asOfInput.value = '2026-11-25T18:00';
    asOfInput.dispatchEvent(new Event('change'));

    // Soft warning: upvotes > views -> opens confirmation modal
    pasteInput.value = `标题：异常高赞同测试
发布时间：2026-11-20 10:00
阅读：100
赞同：150
收藏：10
评论：5`;
    pasteInput.dispatchEvent(new Event('input'));

    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.disabled).toBe(false);
    genBtn.click();

    // Confirmation modal appears before generating
    expect(document.querySelector('.modal-backdrop')).not.toBeNull();
    expect(document.querySelector('.modal-title')?.textContent).toContain('数据异常核对确认');

    // Confirm -> generates <3 report without ranking
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.report-view')).not.toBeNull();
    });
    expect(document.body.textContent).toContain('当前录入少于 3 篇回答');
  });

  it('supports R1 sample AI regeneration (no-key fallback, live success, failure fallback), R2 custom provider, R3 unverified tags, and R4 connectivity test in UI', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();

    let nextChatBehavior = 'success';
    const mockFetch = vi.fn(async (url) => {
      if (String(url).endsWith('/models')) {
        return /** @type {any} */ ({
          ok: true,
          json: async () => ({ data: [{ id: 'my-custom-model' }] }),
        });
      }
      if (nextChatBehavior === 'quota') {
        return /** @type {any} */ ({
          ok: false,
          status: 429,
          text: async () => 'insufficient_quota',
        });
      }
      return /** @type {any} */ ({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  overallInsight: '实时自定义接口复盘：总阅读 54400，加权互动率 4.00%。',
                  commentReinterpretation: ['评论区要求给出通过率出处。'],
                  rewriteSuggestions: [
                    {
                      targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
                      diagnosis: '阅读 32000，互动率 2.00%。',
                      concreteEdit: '开头先写分场景结论。',
                    },
                  ],
                }),
              },
            },
          ],
        }),
      });
    });

    const app = await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_r1_r4' },
      fetchImpl: mockFetch,
    });

    // 1. Load sample & generate report
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('regenerate-sample-ai-btn')).not.toBeNull();
    });

    // 2. Click "重新生成 AI 诊断" with NO API key -> immediate fallback notice
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('sample-ai-fallback-notice')).not.toBeNull();
    });
    expect(document.getElementById('sample-ai-fallback-notice')?.textContent).toContain('未配置 Key');
    expect(document.getElementById('ai-mode-badge')?.textContent).toContain('预先生成示例');

    // 3. Go to Settings: verify 4 new built-in providers are labelled "待验证"
    app.navigate('settings');
    const settingsText = document.body.textContent || '';
    expect(settingsText).toContain('智谱 AI（BigModel）');
    expect(settingsText).toContain('豆包（火山方舟）');
    expect(settingsText).toContain('硅基流动（SiliconFlow）');
    expect(settingsText).toContain('OpenRouter');
    expect(settingsText).toContain('待验证');

    // Reject non-HTTPS custom provider
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-name')).value = '明文测试';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-url')).value = 'http://bad.example.com/v1';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-model')).value = 'bad-model';
    /** @type {HTMLButtonElement} */ (document.getElementById('add-custom-provider-btn')).click();
    expect(document.getElementById('custom-provider-error')?.textContent).toContain('https://');

    // Add valid HTTPS custom provider with key (remembered to localStorage by default, Bug 3)
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-name')).value = '我的自建接口';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-url')).value = 'https://my-llm.example.com/v1';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-model')).value = 'my-custom-model';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-key')).value = 'mock-custom-key-999';
    /** @type {HTMLButtonElement} */ (document.getElementById('add-custom-provider-btn')).click();

    expect(document.body.textContent).toContain('我的自建接口');
    expect(window.localStorage.getItem('zhihu_review_ai_provider_keys_persisted_v1')).toContain(
      'mock-custom-key-999',
    );

    // User can uncheck "记住 Key" to switch back to sessionStorage-only
    const rememberBox = /** @type {HTMLInputElement} */ (document.getElementById('setting-remember-key'));
    expect(rememberBox.checked).toBe(true);
    rememberBox.checked = false;
    /** @type {HTMLButtonElement} */ (document.getElementById('save-ai-settings-btn')).click();
    expect(window.localStorage.getItem('zhihu_review_ai_provider_keys_persisted_v1')).toBeNull();
    expect(window.sessionStorage.getItem('zhihu_review_ai_provider_keys_v1')).toContain(
      'mock-custom-key-999',
    );

    // 4. Run R4 connectivity test in Settings -> persists success + latency
    /** @type {HTMLButtonElement} */ (document.getElementById('test-active-provider-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('active-connectivity-box')?.textContent).toContain('已通过连通性测试');
    });
    expect(document.getElementById('active-connectivity-box')?.textContent).toContain('ms');

    // 5. Return to sample report: run R4 connectivity test in AI diagnosis panel
    app.navigate('report');
    /** @type {HTMLButtonElement} */ (document.getElementById('report-test-connectivity-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('report-connectivity-summary')?.textContent).toContain('成功');
    });

    // 6. Click "重新生成 AI 诊断" with custom provider -> consent modal -> live real-time result
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    expect(document.querySelector('.modal-backdrop')).not.toBeNull();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('ai-mode-badge')?.textContent).toContain('实时 AI 诊断 · 我的自建接口');
    });
    expect(document.body.textContent).toContain('实时自定义接口复盘');

    // 7. Trigger 429 quota failure on sample regeneration -> falls back to pre-generated sample with exact error notice
    nextChatBehavior = 'quota';
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('sample-ai-fallback-notice')).not.toBeNull();
    });
    expect(document.getElementById('sample-ai-fallback-notice')?.textContent).toContain('额度已耗尽');
    expect(document.getElementById('ai-mode-badge')?.textContent).toContain('预先生成示例');
  });

  it('covers Bug 2 repeated generation, Bug 4 draft restore on reload, Bug 5 manual report comparison, Item 6 AI empty guidance, and Item 7 immediate modal close', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();

    /** @type {() => void} */
    let resolveDelayedFetch = () => {};
    const delayedFetch = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDelayedFetch = () =>
            resolve(
              /** @type {any} */ ({
                ok: true,
                json: async () => ({
                  choices: [
                    {
                      message: {
                        content: JSON.stringify({
                          overallInsight: '总阅读 54400，加权互动率 4.00%。',
                          commentReinterpretation: ['信源补充建议。'],
                          rewriteSuggestions: [],
                        }),
                      },
                    },
                  ],
                }),
              }),
            );
        }),
    );

    const app = await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_buglog' },
      fetchImpl: delayedFetch,
    });

    // Save a key first (defaults to remembered in localStorage)
    app.navigate('settings');
    /** @type {HTMLInputElement} */ (document.getElementById('setting-ai-key')).value = 'mock-persist-key-123';
    /** @type {HTMLButtonElement} */ (document.getElementById('save-ai-settings-btn')).click();
    expect(window.localStorage.getItem('zhihu_review_ai_provider_keys_persisted_v1')).toContain(
      'mock-persist-key-123',
    );

    // 1. Load sample & generate report #1
    app.navigate('workspace');
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('regenerate-sample-ai-btn')).not.toBeNull();
    });

    // Item 7: clicking confirm on AI consent modal must close modal IMMEDIATELY before async request settles
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    expect(document.querySelector('.modal-backdrop')).not.toBeNull();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    expect(document.querySelector('.modal-backdrop')).toBeNull();
    expect(document.querySelector('.ai-loading-bar')).not.toBeNull();
    await vi.waitFor(() => {
      expect(delayedFetch).toHaveBeenCalledTimes(1);
    });
    resolveDelayedFetch();
    await vi.waitFor(() => {
      expect(document.getElementById('ai-mode-badge')?.textContent).toContain('实时 AI 诊断');
    });

    // 2. Bug 2: return to workspace & generate report #2 (direct) and #3 (after editing 16000 -> 16001)
    app.navigate('workspace');
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.nav-count')?.textContent).toBe('2');
    });

    app.navigate('workspace');
    const ta = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    ta.value = ta.value.replace('阅读：16000', '阅读：16001');
    ta.dispatchEvent(new Event('input'));
    const asOf = /** @type {HTMLInputElement} */ (document.getElementById('as-of-input'));
    asOf.value = '2026-11-26T18:00';
    asOf.dispatchEvent(new Event('change'));
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.nav-count')?.textContent).toBe('3');
    });

    // Item 6: edited report has no applicable pre-generated diagnosis -> guides user to generate rather than "未启用（可选）"
    expect(document.getElementById('ai-mode-badge')?.textContent).toBe('待生成实时诊断');
    expect(document.getElementById('ai-mode-badge')?.textContent).not.toContain('未启用');
    expect(document.getElementById('ai-empty-guide')).not.toBeNull();
    expect(document.getElementById('guide-run-live-ai-btn')).not.toBeNull();

    // 3. Bug 5: History manual comparison between 2 reports
    app.navigate('history');
    const historyCards = Array.from(document.querySelectorAll('.history-item-card'));
    expect(historyCards.length).toBe(3);

    const card54401 = historyCards.find((c) => c.textContent?.includes('54401'));
    const card54400 = historyCards.find((c) => c.textContent?.includes('54400'));
    const cardThird = historyCards.find((c) => c !== card54401 && c !== card54400);
    expect(card54401).toBeDefined();
    expect(card54400).toBeDefined();
    expect(cardThird).toBeDefined();

    const cb54401 = /** @type {HTMLInputElement} */ (card54401?.querySelector('.history-compare-checkbox'));
    const cb54400 = /** @type {HTMLInputElement} */ (card54400?.querySelector('.history-compare-checkbox'));
    const cbThird = /** @type {HTMLInputElement} */ (cardThird?.querySelector('.history-compare-checkbox'));

    cb54401.checked = true;
    cb54401.dispatchEvent(new Event('change'));
    cb54400.checked = true;
    cb54400.dispatchEvent(new Event('change'));

    // 3rd checkbox is disabled once 2 are selected
    expect(cbThird.disabled).toBe(true);
    const comparePanel = document.getElementById('history-compare-panel');
    expect(comparePanel?.textContent).toContain('两份报告关键指标并排对比');
    expect(comparePanel?.textContent).toContain('54400');
    expect(comparePanel?.textContent).toContain('54401');
    expect(comparePanel?.textContent).toContain('+1');
    expect(comparePanel?.textContent).toContain('共同回答明细变化');

    // Clear selection closes comparison panel
    /** @type {HTMLButtonElement} */ (document.getElementById('clear-compare-btn')).click();
    expect(document.getElementById('history-compare-panel')?.textContent).toBe('');
    expect(cbThird.disabled).toBe(false);

    // 4. Bug 4: Simulate full page reload -> workspace draft (text 16001 + date 2026-11-26) restores automatically
    document.body.innerHTML = '<div id="app"></div>';
    window.history.replaceState(null, '', '#/workspace');
    await bootstrapApp(/** @type {HTMLElement} */ (document.getElementById('app')), {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_buglog' },
    });

    const restoredTa = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    const restoredAsOf = /** @type {HTMLInputElement} */ (document.getElementById('as-of-input'));
    const restoredGenBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(restoredTa.value).toContain('阅读：16001');
    expect(restoredTa.value).toContain('软考高项');
    expect(restoredAsOf.value).toBe('2026-11-26T18:00');
    expect(document.body.textContent).toContain('已识别 3 / 3 篇有效回答');
    expect(restoredGenBtn.disabled).toBe(false);

  });

  it('refreshes effective saved model in settings provider rows, renders unverified sources, and distinguishes cancel copy between sample and live AI', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();

    /** @type {Array<(res: any) => void>} */
    const pendingResolvers = [];
    let fetchCount = 0;
    const controlledFetch = vi.fn((_url, init) => {
      fetchCount += 1;
      const callIdx = fetchCount;
      return new Promise((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
        pendingResolvers.push(() => {
          const content =
            callIdx === 2
              ? JSON.stringify({
                  overallInsight: '本批总阅读 54400，加权互动率 4.00%。',
                  commentReinterpretation: ['读者关注信源核验。'],
                  rewriteSuggestions: [
                    {
                      targetTitle: '2026 年普通人还有必要花精力考软考高项吗？',
                      diagnosis: '阅读 32000，互动率 2.00%。',
                      concreteEdit:
                        '以下数据参考自[XX省人社厅2025-2026年度通过率公示]及内部统计，投入产出比约X%。',
                    },
                  ],
                })
              : JSON.stringify({
                  overallInsight: '本批总阅读 54401，加权互动率 4.00%。',
                  commentReinterpretation: ['建议补全真实出处。'],
                  rewriteSuggestions: [],
                });
          resolve(
            /** @type {any} */ ({
              ok: true,
              json: async () => ({ choices: [{ message: { content } }] }),
            }),
          );
        });
      });
    });

    const app = await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_batch_20261130' },
      fetchImpl: controlledFetch,
    });

    // 1. Settings: add custom provider with initial model deepseek-v4.1-flash, then update & save to workbuddy/glm-5.3-flash
    app.navigate('settings');
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-name')).value = 'sjlz';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-url')).value =
      'https://sjlz.example.com/v1';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-model')).value =
      'deepseek-v4.1-flash';
    /** @type {HTMLInputElement} */ (document.getElementById('custom-provider-key')).value =
      'mock-sjlz-key-123';
    /** @type {HTMLButtonElement} */ (document.getElementById('add-custom-provider-btn')).click();

    const customId = app.state.settings.aiProviderId;
    const modelCellBefore = document.querySelector(`[data-provider-model-cell="${customId}"]`);
    expect(modelCellBefore?.textContent).toContain('deepseek-v4.1-flash');

    const modelInput = /** @type {HTMLInputElement} */ (document.getElementById('setting-ai-model'));
    modelInput.value = 'workbuddy/glm-5.3-flash';
    /** @type {HTMLButtonElement} */ (document.getElementById('save-ai-settings-btn')).click();

    const modelCellAfter = document.querySelector(`[data-provider-model-cell="${customId}"]`);
    expect(modelCellAfter?.textContent).toContain('workbuddy/glm-5.3-flash');
    expect(modelCellAfter?.textContent).not.toContain('deepseek-v4.1-flash');

    // Built-in provider custom model save also refreshes immediately and persists across provider switches
    const providerSelect = /** @type {HTMLSelectElement} */ (
      document.getElementById('setting-ai-provider')
    );
    providerSelect.value = 'deepseek';
    providerSelect.dispatchEvent(new Event('change'));
    /** @type {HTMLInputElement} */ (document.getElementById('setting-ai-model')).value =
      'deepseek-reasoner';
    /** @type {HTMLButtonElement} */ (document.getElementById('save-ai-settings-btn')).click();
    expect(
      document.querySelector('[data-provider-model-cell="deepseek"]')?.textContent,
    ).toContain('deepseek-reasoner');

    // Switch back to custom provider via select -> restores saved GLM model
    const providerSelect2 = /** @type {HTMLSelectElement} */ (
      document.getElementById('setting-ai-provider')
    );
    providerSelect2.value = customId;
    providerSelect2.dispatchEvent(new Event('change'));
    expect(
      /** @type {HTMLInputElement} */ (document.getElementById('setting-ai-model')).value,
    ).toBe('workbuddy/glm-5.3-flash');
    /** @type {HTMLButtonElement} */ (document.getElementById('save-ai-settings-btn')).click();
    // DeepSeek inactive row still displays its saved model
    expect(
      document.querySelector('[data-provider-model-cell="deepseek"]')?.textContent,
    ).toContain('deepseek-reasoner');

    // 2. Sample report cancel copy: when showing pre-generated sample AI, cancel keeps "示例 AI 诊断" wording
    app.navigate('workspace');
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('regenerate-sample-ai-btn')).not.toBeNull();
    });

    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.ai-loading-bar button')).not.toBeNull();
    });
    /** @type {HTMLButtonElement} */ (document.querySelector('.ai-loading-bar button')).click();
    expect(document.getElementById('ai-status-box')?.textContent).toContain(
      '已取消本次实时生成，当前继续展示示例 AI 诊断。',
    );

    // 3. Complete one real live AI generation (containing fabricated source + placeholder) -> verify UI alerts & marks
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(pendingResolvers.length).toBe(2);
    });
    pendingResolvers[1]();
    await vi.waitFor(() => {
      expect(document.getElementById('ai-mode-badge')?.textContent).toContain('实时 AI 诊断');
    });
    expect(document.getElementById('ai-unverified-sources-alert')?.textContent).toContain(
      '信源出处',
    );
    expect(document.getElementById('ai-unverified-numbers-alert')?.textContent).toContain(
      '数字或占位符',
    );
    expect(document.querySelector('mark.unverified-source')?.textContent).toContain(
      'XX省人社厅2025-2026年度通过率公示',
    );
    expect(document.querySelector('mark.unverified-num')?.textContent).toContain('约X%');

    // 4. Now that current AI is live_byok, cancelling another regeneration must say "上一次实时生成的 AI 诊断"
    /** @type {HTMLButtonElement} */ (document.getElementById('regenerate-sample-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.ai-loading-bar button')).not.toBeNull();
    });
    /** @type {HTMLButtonElement} */ (document.querySelector('.ai-loading-bar button')).click();
    const cancelTextAfterLive = document.getElementById('ai-status-box')?.textContent || '';
    expect(cancelTextAfterLive).toContain(
      '已取消本次实时生成，当前继续展示上一次实时生成的 AI 诊断。',
    );
    expect(cancelTextAfterLive).not.toContain('示例 AI 诊断');

    // 5. Non-sample BYOK flow: first cancel says "已取消本次 AI 请求。"; after live AI succeeds, cancel says "上一次实时生成的 AI 诊断"
    app.navigate('workspace');
    const ta = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    ta.value = ta.value.replace('阅读：16000', '阅读：16001');
    ta.dispatchEvent(new Event('input'));
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.getElementById('panel-run-live-ai-btn')).not.toBeNull();
    });

    // First run on non-sample (no existing AI yet) -> cancel
    /** @type {HTMLButtonElement} */ (document.getElementById('panel-run-live-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.ai-loading-bar button')).not.toBeNull();
    });
    /** @type {HTMLButtonElement} */ (document.querySelector('.ai-loading-bar button')).click();
    expect(document.getElementById('ai-status-box')?.textContent).toContain('已取消本次 AI 请求。');

    // Complete one live run on non-sample
    /** @type {HTMLButtonElement} */ (document.getElementById('panel-run-live-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(pendingResolvers.length).toBe(5);
    });
    pendingResolvers[4]();
    await vi.waitFor(() => {
      expect(document.getElementById('ai-mode-badge')?.textContent).toContain('实时 AI 诊断');
    });

    // Re-run and cancel on non-sample -> must say "上一次实时生成的 AI 诊断"
    /** @type {HTMLButtonElement} */ (document.getElementById('panel-run-live-ai-btn')).click();
    /** @type {HTMLButtonElement} */ (document.querySelector('.modal-footer .btn-primary')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.ai-loading-bar button')).not.toBeNull();
    });
    /** @type {HTMLButtonElement} */ (document.querySelector('.ai-loading-bar button')).click();
    expect(document.getElementById('ai-status-box')?.textContent).toContain(
      '已取消本次实时生成，当前继续展示上一次实时生成的 AI 诊断。',
    );

  });

  it('T2 xhs sample flow: loads XHS sample, generates report with 10.52% and XHS roles, no AI button', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_xhs' },
    });

    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '小红书').click();
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    const genBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(genBtn.disabled).toBe(false);
    genBtn.click();

    await vi.waitFor(() => {
      expect(document.querySelector('.report-view')).not.toBeNull();
    });

    const reportText = document.body.textContent || '';
    expect(reportText).toContain('10.52%');
    expect(reportText).toContain('最好的一篇');
    expect(reportText).toContain('最值得学的一篇');
    expect(reportText).toContain('最差的一篇');
    expect(reportText).toContain('减脂餐');
    expect(reportText).toContain('总点赞');
    expect(reportText).toContain('收藏点赞比');
    expect(reportText).toContain('示例数据（虚构）');
    // 小红书模式暂无 AI 诊断按钮；T5 改写区已接线（未解锁打码展示）
    expect(document.getElementById('run-live-ai-btn')).toBeNull();
    expect(reportText).toContain('爆款改写（一键重构）');
    expect(reportText).toContain('改写内容已锁定');
    expect(document.querySelector('#rewrite-section .rewrite-masked')).not.toBeNull();

    // Copy Markdown fallback modal (jsdom has no navigator.clipboard)
    const copyBtn = /** @type {HTMLButtonElement} */ (document.getElementById('copy-md-btn'));
    copyBtn.click();
    await vi.waitFor(() => {
      expect(document.querySelector('.manual-copy-textarea')).not.toBeNull();
    });
    const fallbackTa = /** @type {HTMLTextAreaElement} */ (document.querySelector('.manual-copy-textarea'));
    expect(fallbackTa.value).toContain('# 小红书笔记数据复盘报告');
    expect(fallbackTa.value).toContain('10.52%');
    expect(fallbackTa.value).toContain('改进清单');
  });

  it('T3 draft flows: XHS and Zhihu draft samples diagnose end to end', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_draft' },
    });

    // 小红书草稿：载入示例 -> 诊断 94 分（优秀）
    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '小红书').click();
    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '草稿诊断').click();
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    const xhsGenBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(xhsGenBtn.disabled).toBe(false);
    xhsGenBtn.click();
    await vi.waitFor(() => {
      expect(document.querySelector('.draft-report-view')).not.toBeNull();
    });
    let reportText = document.body.textContent || '';
    expect(reportText).toContain('94 分');
    expect(reportText).toContain('优秀');
    expect(reportText).toContain('核心问题');
    // T5：草稿报告末尾接改写区（未解锁打码展示），不再是边界说明文案
    expect(reportText).toContain('爆款改写（一键重构）');
    expect(reportText).toContain('改写内容已锁定');
    expect(document.querySelector('#rewrite-section .rewrite-masked')).not.toBeNull();

    // 知乎草稿：返回工作台，切回知乎，载入示例 -> 诊断 98 分（优秀）
    [...document.querySelectorAll('button')].find((b) => b.textContent === '返回工作台').click();
    [...document.querySelectorAll('.mode-tab')].find((b) => b.textContent === '知乎').click();
    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    const zhGenBtn = /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn'));
    expect(zhGenBtn.disabled).toBe(false);
    zhGenBtn.click();
    await vi.waitFor(() => {
      expect(document.querySelector('.draft-report-view')).not.toBeNull();
    });
    reportText = document.body.textContent || '';
    expect(reportText).toContain('98 分');
    expect(reportText).toContain('优秀');
  });
});
