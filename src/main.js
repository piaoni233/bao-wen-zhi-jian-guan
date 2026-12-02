// @ts-check

import './ui/styles.css';
import { ENGINE_VERSION } from './types.js';
import { localDateToWallUtcMs } from './core/date.js';
import { computeBatchMetrics } from './core/calculator.js';
import { diagnoseBatch } from './core/diagnoser.js';
import { buildReportModel, buildXhsReportModel, buildDraftReportModel } from './core/report.js';
import { computeXhsNoteMetrics, evaluateXhsNote } from './xhs/noteReview.js';
import { checkXhsDraft } from './xhs/draftCheck.js';
import { checkZhihuDraft } from './core/draftCheck.js';
import { SAMPLE_AI_DIAGNOSIS } from './core/zhihu-sample.js';
import { createStorageAdapter } from './storage/idb.js';
import { createReviewStore, generateReviewId } from './storage/review-store.js';
import {
  clearProviderApiKey,
  loadProviderApiKey,
  loadSettings,
  loadWorkspaceDraft,
  saveProviderApiKey,
  saveProviderConnectivityResult,
  saveSettings,
  saveWorkspaceDraft,
  syncApiKeyPersistence,
} from './storage/settings-store.js';
import {
  createBackupPayload,
  downloadTextFile,
  importBackupIntoStore,
  makeBackupFilename,
} from './storage/backup.js';
import { getEffectiveProviderModel, getProviderById } from './ai/providers.js';
import {
  generateSampleAiWithFallback,
  requestLiveAiDiagnosis,
  testProviderConnectivity,
} from './ai/client.js';
import { renderAppShell } from './ui/app-shell.js';
import { renderWorkspaceView } from './ui/workspace-view.js';
import { renderReportView } from './ui/report-view.js';
import { renderDraftReportView } from './ui/draft-report-view.js';
import { renderHistoryView } from './ui/history-view.js';
import { renderSettingsView } from './ui/settings-view.js';
import { showManualCopyModal, showToast } from './ui/dom.js';

/**
 * 应用入口：存储探测、单向状态流、Hash 路由与 4 视图协调。
 */

/** @typedef {import('./ui/app-shell.js').ViewName} ViewName */

/**
 * 初始化并挂载整个单页应用（导出供集成测试复用）。
 * @param {HTMLElement} root
 * @param {{storageOptions?: {forceMemory?:boolean, indexedDBImpl?:IDBFactory, dbName?:string}, fetchImpl?: typeof fetch}} [deps]
 */
export async function bootstrapApp(root, deps = {}) {
  const adapter = await createStorageAdapter(deps.storageOptions);
  const reviewStore = createReviewStore(adapter);

  const savedDraft = loadWorkspaceDraft();

  /**
   * @type {{
   *   activeView: ViewName,
   *   platform: import('./types.js').Platform,
   *   workMode: import('./types.js').WorkMode,
   *   rawText: string,
   *   asOfUtcMs: number,
   *   isSample: boolean,
   *   settings: import('./types.js').Settings,
   *   currentReview: import('./types.js').ReviewRecord|null,
   *   currentMetrics: import('./types.js').BatchMetrics|null,
   *   currentDiagnosis: import('./types.js').DiagnosisResult|null,
   *   currentXhsMetrics: import('./types.js').XhsBatchMetrics|null,
   *   currentXhsDiagnosis: import('./types.js').XhsDiagnosisResult|null,
   *   currentDraftReport: import('./types.js').DraftReportModel|null,
   *   reviews: import('./types.js').ReviewRecord[],
   *   trackedAnswers: import('./types.js').AnswerIndexRecord[],
   *   baseline: import('./types.js').HistoryBaseline
   * }}
   */
  const state = {
    activeView: 'workspace',
    platform: /** @type {import('./types.js').Platform} */ ('zhihu'),
    workMode: /** @type {import('./types.js').WorkMode} */ ('review'),
    rawText: savedDraft ? savedDraft.rawText : '',
    asOfUtcMs:
      savedDraft && savedDraft.asOfUtcMs !== null
        ? savedDraft.asOfUtcMs
        : localDateToWallUtcMs(new Date()),
    isSample: savedDraft ? savedDraft.isSample : false,
    settings: loadSettings(),
    currentReview: null,
    currentMetrics: null,
    currentDiagnosis: null,
    currentXhsMetrics: null,
    currentXhsDiagnosis: null,
    currentDraftReport: null,
    reviews: [],
    trackedAnswers: [],
    baseline: {
      sampleCount: 0,
      medianEngagementRate: null,
      medianUpvoteRate: null,
      medianCollectRate: null,
      medianCommentRate: null,
      byCategory: {},
    },
  };

  /** @type {AbortController|null} */
  let activeAiController = null;

  function persistWorkspaceDraft() {
    saveWorkspaceDraft({
      rawText: state.rawText,
      asOfUtcMs: state.asOfUtcMs,
      isSample: state.isSample,
    });
  }

  async function refreshStorageCache() {
    state.reviews = await reviewStore.listReviews();
    state.trackedAnswers = await reviewStore.listTrackedAnswers();
    state.baseline = await reviewStore.getHistoryBaseline();
  }

  /** @param {ViewName} view */
  function navigate(view) {
    if (state.activeView === 'report' && view !== 'report' && activeAiController) {
      activeAiController.abort();
      activeAiController = null;
    }
    state.activeView = view;
    if (typeof window !== 'undefined' && window.location) {
      const targetHash = `#/${view}`;
      if (window.location.hash !== targetHash) {
        window.history.replaceState(null, '', targetHash);
      }
    }
    render();
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.scrollTop = 0;
    }
  }

  /**
   * 轻量连通性测试并按服务商持久化最新测试时间与结果（R4）。
   * @param {string} providerId
   * @param {string} [overrideKey]
   * @param {string} [overrideModel]
   * @returns {Promise<import('./types.js').ProviderConnectivityResult>}
   */
  async function handleTestConnectivity(providerId, overrideKey = '', overrideModel = '') {
    const provider = getProviderById(providerId, state.settings.customProviders);
    const apiKey = (overrideKey || '').trim() || loadProviderApiKey(provider.id);
    const model = (overrideModel || '').trim() || getEffectiveProviderModel(provider, state.settings);

    const result = await testProviderConnectivity({
      provider,
      model,
      apiKey,
      fetchImpl: deps.fetchImpl,
    });
    state.settings = saveProviderConnectivityResult(provider.id, result);
    render();
    return result;
  }

  /**
   * 核心链路：计算 -> 跨期增量 -> 诊断 -> ReportModel -> 本地持久化 -> 跳转报告页
   * 确定性报告永远不被 AI 阻塞。
   * 小红书分支：不走知乎历史基线与跨期增量（小红书笔记不进知乎跨期索引）。
   * @param {import('./types.js').ParseResult} parsed
   */
  async function handleGenerateReport(parsed) {
    if (state.platform === 'xhs') {
      await handleGenerateXhsReport(parsed);
      return;
    }
    const metrics = computeBatchMetrics(parsed.items, {
      asOfUtcMs: state.asOfUtcMs,
      settings: state.settings,
    });

    /** @type {import('./types.js').HistoryBaseline} */
    let baseline = state.baseline;
    try {
      baseline = await reviewStore.getHistoryBaseline();
    } catch {
      // 读取历史基线异常时不阻断本次报告生成
    }

    /** @type {import('./types.js').AnswerDelta[]} */
    let deltas = [];
    if (!state.isSample) {
      try {
        deltas = await reviewStore.findCrossPeriodDeltas(parsed.items, state.asOfUtcMs);
      } catch {
        deltas = [];
      }
    }

    const diagnosis = diagnoseBatch(metrics, baseline, state.settings);
    const reviewId = generateReviewId();
    const nowMs = localDateToWallUtcMs(new Date());
    const initialAi = state.isSample ? { ...SAMPLE_AI_DIAGNOSIS, fallbackNotice: null } : null;

    const reportModel = buildReportModel(metrics, diagnosis, {
      reviewId,
      createdAtUtcMs: nowMs,
      engineVersion: ENGINE_VERSION,
      isSample: state.isSample,
      settings: state.settings,
      deltas,
      aiDiagnosis: initialAi,
    });

    /** @type {import('./types.js').ReviewRecord} */
    const record = {
      id: reviewId,
      createdAtUtcMs: nowMs,
      asOfUtcMs: state.asOfUtcMs,
      engineVersion: ENGINE_VERSION,
      settingsSnapshot: { ...state.settings },
      isSample: state.isSample,
      rawInputText: state.rawText,
      answers: parsed.items,
      reportModel,
      aiDiagnosis: initialAi,
    };

    let savedOk = true;
    try {
      await reviewStore.saveReview(record);
    } catch (err) {
      savedOk = false;
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        showToast(err.message, 'error', 5000);
      } else {
        showToast('保存到本地历史失败，本次报告仍可正常阅读与导出', 'warning', 4500);
      }
    }

    state.currentReview = record;
    state.currentMetrics = metrics;
    state.currentDiagnosis = diagnosis;
    state.currentXhsMetrics = null;
    state.currentXhsDiagnosis = null;
    state.currentDraftReport = null;
    try {
      await refreshStorageCache();
    } catch {
      // 缓存刷新失败不阻断跳转报告页
    }
    navigate('report');
    if (savedOk) {
      showToast('复盘报告已生成并保存至本地历史', 'success');
    }
  }

  /**
   * 草稿诊断链路（T3）：本地确定性评分 -> 草稿报告模型 -> 跳转报告页。
   * 草稿不写入历史（不参与基线与跨期索引），仅当次会话展示与导出。
   * @param {{title: string, coverText: string, body: string}} draft
   */
  async function handleGenerateDraft(draft) {
    const result =
      state.platform === 'xhs' ? checkXhsDraft(draft) : checkZhihuDraft(draft);
    const nowMs = localDateToWallUtcMs(new Date());
    state.currentDraftReport = buildDraftReportModel(result, nowMs);
    state.currentReview = null;
    state.currentMetrics = null;
    state.currentDiagnosis = null;
    state.currentXhsMetrics = null;
    state.currentXhsDiagnosis = null;
    navigate('report');
    showToast(`草稿诊断完成：${result.totalScore} 分（${result.tier}）`, 'success');
  }

  /**
   * 小红书复盘链路：计算 -> 诊断 -> ReportModel -> 本地持久化 -> 跳转报告页。
   * 本地确定性引擎，不调服务端 AI；不走知乎历史基线与跨期增量。
   * @param {import('./types.js').ParseResult} parsed
   */
  async function handleGenerateXhsReport(parsed) {
    const metrics = computeXhsNoteMetrics(parsed.items, {
      asOfUtcMs: state.asOfUtcMs,
      settings: state.settings,
    });
    const diagnosis = evaluateXhsNote(metrics, state.settings);
    const reviewId = generateReviewId();
    const nowMs = localDateToWallUtcMs(new Date());

    const reportModel = buildXhsReportModel(metrics, diagnosis, {
      reviewId,
      createdAtUtcMs: nowMs,
      engineVersion: ENGINE_VERSION,
      isSample: state.isSample,
      settings: state.settings,
    });

    /** @type {import('./types.js').ReviewRecord} */
    const record = {
      id: reviewId,
      createdAtUtcMs: nowMs,
      asOfUtcMs: state.asOfUtcMs,
      engineVersion: ENGINE_VERSION,
      settingsSnapshot: { ...state.settings },
      isSample: state.isSample,
      rawInputText: state.rawText,
      answers: parsed.items,
      reportModel,
      aiDiagnosis: null,
    };

    let savedOk = true;
    try {
      await reviewStore.saveReview(record);
    } catch (err) {
      savedOk = false;
      if (err instanceof Error && err.name === 'QuotaExceededError') {
        showToast(err.message, 'error', 5000);
      } else {
        showToast('保存到本地历史失败，本次报告仍可正常阅读与导出', 'warning', 4500);
      }
    }

    state.currentReview = record;
    state.currentMetrics = null;
    state.currentDiagnosis = null;
    state.currentXhsMetrics = metrics;
    state.currentXhsDiagnosis = diagnosis;
    state.currentDraftReport = null;
    try {
      await refreshStorageCache();
    } catch {
      // 缓存刷新失败不阻断跳转报告页
    }
    navigate('report');
    if (savedOk) {
      showToast('复盘报告已生成并保存至本地历史', 'success');
    }
  }

  function render() {
    const viewContainer = renderAppShell({
      root,
      activeView: state.activeView,
      isDegraded: reviewStore.isDegraded,
      degradedReason: reviewStore.degradedReason,
      reviewCount: state.reviews.length,
      onNavigate: (view) => navigate(view),
    });

    if (state.activeView === 'workspace') {
      viewContainer.appendChild(
        renderWorkspaceView({
          rawText: state.rawText,
          asOfUtcMs: state.asOfUtcMs,
          isSample: state.isSample,
          settings: state.settings,
          platform: state.platform,
          workMode: state.workMode,
          onChangePlatform: (platform) => {
            state.platform = platform;
            render();
          },
          onChangeWorkMode: (workMode) => {
            state.workMode = workMode;
            render();
          },
          onChangeText: (text, isSample) => {
            state.rawText = text;
            state.isSample = isSample;
            persistWorkspaceDraft();
          },
          onChangeAsOf: (utcMs) => {
            state.asOfUtcMs = utcMs;
            persistWorkspaceDraft();
          },
          onGenerate: async (parsed) => {
            await handleGenerateReport(parsed);
          },
          onGenerateDraft: async (draft) => {
            await handleGenerateDraft(draft);
          },
        }),
      );
      return;
    }

    if (state.activeView === 'report') {
      // 草稿诊断报告与复盘报告共用报告页，按当前报告类型分发
      if (state.currentDraftReport) {
        viewContainer.appendChild(
          renderDraftReportView({
            draftReport: state.currentDraftReport,
            onGoWorkspace: () => navigate('workspace'),
          }),
        );
        return;
      }
      const activeProvider = getProviderById(state.settings.aiProviderId, state.settings.customProviders);
      const apiKey = loadProviderApiKey(activeProvider.id);
      const canRunLiveAi = Boolean(state.currentReview && state.currentMetrics && state.currentDiagnosis);

      viewContainer.appendChild(
        renderReportView({
          report: state.currentReview ? state.currentReview.reportModel : null,
          settings: state.settings,
          activeProvider,
          hasApiKey: Boolean(apiKey),
          canRunLiveAi,
          onGoWorkspace: () => navigate('workspace'),
          onGoSettings: () => navigate('settings'),
          onRegisterAiAbort: (controller) => {
            activeAiController = controller;
          },
          onTestConnectivity: async () => handleTestConnectivity(activeProvider.id),
          onRunLiveAi: async (signal, tempKey) => {
            if (!state.currentReview || !state.currentMetrics || !state.currentDiagnosis) return;
            const targetReviewId = state.currentReview.id;
            const effectiveKey = tempKey || loadProviderApiKey(activeProvider.id);
            const aiResult = await requestLiveAiDiagnosis({
              provider: activeProvider,
              model: state.settings.aiModel,
              apiKey: effectiveKey,
              metrics: state.currentMetrics,
              diagnosis: state.currentDiagnosis,
              fetchImpl: deps.fetchImpl,
              signal,
            });
            if (signal.aborted) {
              throw new DOMException('已取消 AI 请求', 'AbortError');
            }
            await reviewStore.attachAiDiagnosis(targetReviewId, aiResult);
            await refreshStorageCache();
            if (state.currentReview?.id === targetReviewId) {
              state.currentReview.aiDiagnosis = aiResult;
              state.currentReview.reportModel = {
                ...state.currentReview.reportModel,
                aiSection: aiResult,
              };
            }
            if (state.activeView === 'report' && !signal.aborted) {
              render();
            }
          },
          onRegenerateSampleAi: async (signal, tempKey) => {
            if (!state.currentReview || !state.currentMetrics || !state.currentDiagnosis) {
              return {
                result: SAMPLE_AI_DIAGNOSIS,
                usedFallback: true,
                fallbackReasonCode: 'NO_API_KEY',
                fallbackReasonText: '未配置 Key',
                fallbackNotice: '未检测到当前示例报告上下文，继续展示预先生成的示例 AI 诊断。',
              };
            }
            const targetReviewId = state.currentReview.id;
            const effectiveKey = tempKey || loadProviderApiKey(activeProvider.id);
            const outcome = await generateSampleAiWithFallback({
              provider: activeProvider,
              model: state.settings.aiModel,
              apiKey: effectiveKey,
              metrics: state.currentMetrics,
              diagnosis: state.currentDiagnosis,
              fallbackDiagnosis: SAMPLE_AI_DIAGNOSIS,
              fetchImpl: deps.fetchImpl,
              signal,
            });
            if (signal.aborted) {
              throw new DOMException('已取消 AI 请求', 'AbortError');
            }
            await reviewStore.attachAiDiagnosis(targetReviewId, outcome.result);
            await refreshStorageCache();
            if (state.currentReview?.id === targetReviewId) {
              state.currentReview.aiDiagnosis = outcome.result;
              state.currentReview.reportModel = {
                ...state.currentReview.reportModel,
                aiSection: outcome.result,
              };
            }
            if (state.activeView === 'report' && !signal.aborted) {
              render();
            }
            return outcome;
          },
        }),
      );
      return;
    }

    if (state.activeView === 'history') {
      viewContainer.appendChild(
        renderHistoryView({
          reviews: state.reviews,
          trackedAnswers: state.trackedAnswers,
          baseline: state.baseline,
          onOpenReview: (rev) => {
            state.currentReview = rev;
            state.currentDraftReport = null;
            if (rev.reportModel?.meta?.platform === 'xhs') {
              state.currentMetrics = null;
              state.currentDiagnosis = null;
              state.currentXhsMetrics = computeXhsNoteMetrics(rev.answers, {
                asOfUtcMs: rev.asOfUtcMs,
                settings: rev.settingsSnapshot,
              });
              state.currentXhsDiagnosis = evaluateXhsNote(state.currentXhsMetrics, rev.settingsSnapshot);
            } else {
              state.currentXhsMetrics = null;
              state.currentXhsDiagnosis = null;
              state.currentMetrics = computeBatchMetrics(rev.answers, {
                asOfUtcMs: rev.asOfUtcMs,
                settings: rev.settingsSnapshot,
              });
              state.currentDiagnosis = diagnoseBatch(state.currentMetrics, null, rev.settingsSnapshot);
            }
            navigate('report');
          },
          onDeleteReview: async (id) => {
            await reviewStore.deleteReview(id);
            if (state.currentReview?.id === id) {
              state.currentReview = null;
              state.currentMetrics = null;
              state.currentDiagnosis = null;
              state.currentXhsMetrics = null;
              state.currentXhsDiagnosis = null;
              state.currentDraftReport = null;
            }
            await refreshStorageCache();
            render();
          },
          onGoWorkspace: () => navigate('workspace'),
        }),
      );
      return;
    }

    if (state.activeView === 'settings') {
      viewContainer.appendChild(
        renderSettingsView({
          settings: state.settings,
          getProviderApiKey: (providerId) => loadProviderApiKey(providerId),
          onSaveSettings: (partial) => {
            state.settings = saveSettings(partial);
            render();
          },
          onSaveProviderApiKey: (providerId, key, remember) => {
            saveProviderApiKey(providerId, key, remember);
            render();
          },
          onClearProviderApiKey: (providerId) => {
            clearProviderApiKey(providerId);
            render();
          },
          onSyncKeyPersistence: (remember) => {
            syncApiKeyPersistence(remember);
            render();
          },
          onAddCustomProvider: (provider, apiKey, remember) => {
            const nextCustom = [...(state.settings.customProviders || []), provider];
            state.settings = saveSettings({
              customProviders: nextCustom,
              aiProviderId: provider.id,
              aiModel: provider.defaultModel,
              rememberApiKey: remember,
            });
            if (apiKey) {
              saveProviderApiKey(provider.id, apiKey, remember);
            }
            syncApiKeyPersistence(remember);
            render();
          },
          onDeleteCustomProvider: (providerId) => {
            const nextCustom = (state.settings.customProviders || []).filter((p) => p.id !== providerId);
            const nextConn = { ...(state.settings.connectivityResults || {}) };
            delete nextConn[providerId];
            const nextProviderModels = { ...(state.settings.providerModels || {}) };
            delete nextProviderModels[providerId];
            clearProviderApiKey(providerId);
            /** @type {Partial<import('./types.js').Settings>} */
            const patch = {
              customProviders: nextCustom,
              connectivityResults: nextConn,
              providerModels: nextProviderModels,
            };
            if (state.settings.aiProviderId === providerId) {
              const fallbackProvider = getProviderById('deepseek', nextCustom);
              patch.aiProviderId = fallbackProvider.id;
              patch.aiModel = getEffectiveProviderModel(fallbackProvider, {
                providerModels: nextProviderModels,
              });
            }
            state.settings = saveSettings(patch);
            render();
          },
          onTestConnectivity: async (providerId, overrideKey, overrideModel) =>
            handleTestConnectivity(providerId, overrideKey, overrideModel),
          onExportBackup: async () => {
            const reviews = await reviewStore.listReviews();
            const payload = createBackupPayload(reviews, state.settings);
            const filename = makeBackupFilename();
            const jsonText = JSON.stringify(payload, null, 2);
            const ok = downloadTextFile(filename, jsonText, 'application/json;charset=utf-8', false);
            if (ok) {
              showToast(`已导出 JSON 备份：${filename}`, 'success');
            } else {
              showManualCopyModal('导出 JSON 备份（手动复制兜底）', jsonText);
            }
          },
          onImportBackup: async (jsonText) => {
            const res = await importBackupIntoStore(reviewStore, jsonText);
            if (res.settings) {
              state.settings = saveSettings(res.settings);
            }
            await refreshStorageCache();
            render();
            showToast(
              `导入完成：已导入 ${res.importedCount} 条新复盘，跳过 ${res.skippedCount} 条重复记录`,
              'success',
              4000,
            );
          },
          onClearAllData: async () => {
            await reviewStore.clearAll();
            state.currentReview = null;
            state.currentMetrics = null;
            state.currentDiagnosis = null;
            await refreshStorageCache();
            render();
          },
        }),
      );
    }
  }

  // 解析初始 Hash 路由
  if (typeof window !== 'undefined' && window.location?.hash) {
    const h = window.location.hash.replace(/^#\/?/, '');
    if (h === 'workspace' || h === 'report' || h === 'history' || h === 'settings') {
      state.activeView = h;
    }
  }

  await refreshStorageCache();
  render();

  return { state, reviewStore, navigate, render };
}

if (typeof document !== 'undefined') {
  const mountEl = document.getElementById('app');
  if (mountEl) {
    bootstrapApp(mountEl);
  }
}
