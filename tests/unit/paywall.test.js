// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { bootstrapApp } from '../../src/main.js';
import {
  validateCodeFormat,
  formatCodeDisplay,
  generateCode,
  codeFormatErrorMessage,
} from '../../src/entitlement/codeFormat.js';
import { validateCodeInput } from '../../src/entitlement/redeemUi.js';
import {
  createMockBackendClient,
  BackendError,
  MOCK_TRIAL_CODE,
  PAYWALL_SKUS,
} from '../../src/api/backendClient.js';
import { renderRewriteSection, renderPaywallModal } from '../../src/pay/paywall.js';
import { parseInputBlocks } from '../../src/core/parser.js';
import { computeBatchMetrics } from '../../src/core/calculator.js';
import { diagnoseBatch } from '../../src/core/diagnoser.js';
import { ZHIHU_SAMPLE_TEXT, SAMPLE_AS_OF_UTC_MS } from '../../src/core/zhihu-sample.js';
import { buildSanitizedRewritePayload } from '../../src/ai/prompt.js';
import { verifyRewriteOutput } from '../../src/ai/verifier.js';
import {
  generateCode as kitGenerateCode,
  validateCode as kitValidateCode,
} from '../../vendor/redeem-code-kit/src/index.js';

const BW_FORMAT = { prefix: 'BW', segments: 2, segmentLength: 4, separator: '-', checkDigit: true };
const SETTINGS = { ageThresholdDays: 7, smallSampleThreshold: 200, maskMentionHandles: true, aiProviderId: 'deepseek', aiModel: 'deepseek-chat', rememberApiKey: false };

function buildZhihuPayload() {
  const parsed = parseInputBlocks(ZHIHU_SAMPLE_TEXT);
  const metrics = computeBatchMetrics(parsed.items, { asOfUtcMs: SAMPLE_AS_OF_UTC_MS, settings: SETTINGS });
  const diagnosis = diagnoseBatch(metrics, null, SETTINGS);
  return buildSanitizedRewritePayload({ platform: 'zhihu', contentHash: 'test-hash', review: { metrics, diagnosis } });
}

describe('T5 entitlement/codeFormat', () => {
  it('Mock 体验码格式有效；大小写/分隔符不敏感；排版为 BW-XXXX-XXXX', () => {
    expect(validateCodeFormat(MOCK_TRIAL_CODE).valid).toBe(true);
    expect(validateCodeFormat('bwn9s7zdbw').valid).toBe(true);
    expect(validateCodeFormat('BW N9S7 ZDBW').valid).toBe(true);
    expect(formatCodeDisplay('bwn9s7zdbw')).toBe('BW-N9S7-ZDBW');
    expect(formatCodeDisplay(MOCK_TRIAL_CODE)).toBe(MOCK_TRIAL_CODE);
  });

  it('空 / 长度错 / 前缀错 / 校验位错分流，文案均为中文', () => {
    expect(validateCodeFormat('').reason).toBe('empty');
    expect(validateCodeFormat('BW-ABC').reason).toBe('invalid-format');
    expect(validateCodeFormat('XX-N9S7-ZDBW').reason).toBe('invalid-format');
    expect(validateCodeFormat('BW-N9S7-ZDBX').reason).toBe('bad-checksum');
    expect(codeFormatErrorMessage('empty')).toContain('请输入');
    expect(codeFormatErrorMessage('bad-checksum')).toContain('校验位');
    expect(codeFormatErrorMessage('invalid-format')).toContain('无效');
  });

  it('与 redeem-code-kit 双向互认（kit 生成的码本地能过；本地生成的码 kit 能过）', () => {
    const kitCode = kitGenerateCode(BW_FORMAT);
    expect(validateCodeFormat(kitCode).valid).toBe(true);
    expect(kitValidateCode(kitCode, BW_FORMAT).valid).toBe(true);
    const ours = generateCode();
    expect(validateCodeFormat(ours).valid).toBe(true);
    expect(kitValidateCode(ours, BW_FORMAT).valid).toBe(true);
  });

  it('validateCodeInput：预检失败给中文提示，通过时返回排版后的码', () => {
    expect(validateCodeInput('').valid).toBe(false);
    expect(validateCodeInput('BW-N9S7-ZDBX').message).toContain('校验位');
    const ok = validateCodeInput('bwn9s7zdbw');
    expect(ok.valid).toBe(true);
    expect(ok.display).toBe('BW-N9S7-ZDBW');
  });
});

describe('T5 api/backendClient (mock)', () => {
  it('创建订单返回通用支付信息（payHint 通用文案，不含二维码/notify 假设）；未知订单查单报错', async () => {
    const client = createMockBackendClient();
    const order = await client.createOrder({ skuId: 'SINGLE_290', contentHash: 'h1' });
    expect(order.status).toBe('PENDING');
    expect(order.amountFen).toBe(290);
    expect(order.payHint).toContain('支付宝');
    expect(order.expireAt).toBeGreaterThan(Date.now());
    await expect(client.getOrder('NOPE')).rejects.toMatchObject({ code: 'ORDER_NOT_FOUND' });
    await expect(client.createOrder({ skuId: 'SINGLE_290', contentHash: '' })).rejects.toMatchObject({
      code: 'MISSING_HASH',
    });
    await expect(client.createOrder({ skuId: 'NO_SUCH_SKU', contentHash: 'h1' })).rejects.toMatchObject({
      code: 'INVALID_SKU',
    });
  });

  it('同一 (skuId, contentHash) 未过期 PENDING 订单复用（防重复下单）', async () => {
    const client = createMockBackendClient();
    const a = await client.createOrder({ skuId: 'SINGLE_290', contentHash: 'h1' });
    const b = await client.createOrder({ skuId: 'SINGLE_290', contentHash: 'h1' });
    expect(b.orderNo).toBe(a.orderNo);
  });

  it('单次订单支付后解锁当前篇；次卡订单支付后发码，兑换后到账 5 次', async () => {
    const client = createMockBackendClient();
    const single = await client.createOrder({ skuId: 'SINGLE_290', contentHash: 'h1' });
    const paid = await client.simulatePaid(single.orderNo);
    expect(paid.status).toBe('PAID');
    const ent = await client.getEntitlements('h1');
    expect(ent.currentUnlocked).toBe(true);
    expect(ent.credits).toBe(0);

    const pack = await client.createOrder({ skuId: 'PACK_5_990' });
    const packPaid = await client.simulatePaid(pack.orderNo);
    expect(packPaid.issuedCode).toMatch(/^BW-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const res = await client.redeemCode(packPaid.issuedCode);
    expect(res.addedCredits).toBe(5);
    expect(res.totalCredits).toBe(5);
  });

  it('体验码兑换：成功 +1 次；同一码再兑 CODE_ALREADY_USED；未知码 CODE_NOT_FOUND；格式错 CODE_INVALID_FORMAT', async () => {
    const client = createMockBackendClient();
    const res = await client.redeemCode(MOCK_TRIAL_CODE);
    expect(res.addedCredits).toBe(1);
    expect(res.totalCredits).toBe(1);
    await expect(client.redeemCode(MOCK_TRIAL_CODE)).rejects.toMatchObject({
      code: 'CODE_ALREADY_USED',
    });
    await expect(client.redeemCode(generateCode())).rejects.toMatchObject({ code: 'CODE_NOT_FOUND' });
    await expect(client.redeemCode('ABC')).rejects.toMatchObject({ code: 'CODE_INVALID_FORMAT' });
  });

  it('无权益改写抛 ENTITLEMENT_REQUIRED；有余量改写成功且扣 1 次，Mock 结果通过核验', async () => {
    const client = createMockBackendClient();
    const payload = buildZhihuPayload();
    await expect(
      client.requestRewrite({ platform: 'zhihu', contentHash: 'test-hash', sanitizedPayload: payload }),
    ).rejects.toMatchObject({ code: 'ENTITLEMENT_REQUIRED' });
    await client.redeemCode(MOCK_TRIAL_CODE);
    const result = await client.requestRewrite({
      platform: 'zhihu',
      contentHash: 'test-hash',
      sanitizedPayload: payload,
    });
    expect(result.remainingCredits).toBe(0);
    const report = verifyRewriteOutput(result, payload, 'zhihu');
    expect(report.ok).toBe(true);
    expect([...result.fullRewrite].length).toBeGreaterThanOrEqual(200);
    expect(result.titleMatrix).toHaveLength(3);
    expect(result.coverPrompts).toHaveLength(2);
  });
});

describe('T5 pay/paywall renderRewriteSection', () => {
  const lockedProps = {
    platform: /** @type {const} */ ('zhihu'),
    contentHash: 'h1',
    entitlement: { credits: 0, currentUnlocked: false },
    rewrite: null,
    busy: false,
    onUnlock: () => {},
    onRedeem: () => {},
    onRequestRewrite: () => {},
  };

  it('未解锁时只渲染打码骨架：无改写正文、无草稿原文，骨架条为空 div', () => {
    const section = renderRewriteSection(lockedProps);
    document.body.innerHTML = '';
    document.body.appendChild(section);
    const masked = section.querySelector('.rewrite-masked');
    expect(masked).not.toBeNull();
    expect(masked.textContent).toBe('🔒 改写内容已锁定');
    const bars = section.querySelectorAll('.masked-bar');
    expect(bars.length).toBe(5);
    for (const bar of bars) expect(bar.textContent).toBe('');
    expect(section.querySelector('.rewrite-full-text')).toBeNull();
    expect(section.textContent).toContain('解锁改写 ¥2.9');
    expect(section.textContent).toContain('使用兑换码');
  });

  it('有余量时显示直接改写；有结果时展示全文/标题/封面/改动说明；忙时只显示加载条', () => {
    const withCredits = renderRewriteSection({
      ...lockedProps,
      entitlement: { credits: 3, currentUnlocked: false },
    });
    expect(withCredits.textContent).toContain('直接改写（余量 3 次）');

    const result = {
      fullRewrite: '先说结论：改写全文示例。'.padEnd(220, '改'),
      titleMatrix: ['标题一', '标题二', '标题三'],
      coverPrompts: ['封面提示一', '封面提示二'],
      changeNotes: ['改了开头', '改了结构'],
      verification: { ok: true },
      remainingCredits: 2,
    };
    const withResult = renderRewriteSection({ ...lockedProps, rewrite: result });
    expect(withResult.querySelector('.rewrite-full-text')?.textContent).toContain('先说结论');
    expect(withResult.textContent).toContain('标题一');
    expect(withResult.textContent).toContain('封面提示一');
    expect(withResult.textContent).toContain('改了开头');
    expect(withResult.textContent).toContain('余量 2 次');
    expect(withResult.textContent).toContain('重新生成改写');

    const busy = renderRewriteSection({ ...lockedProps, busy: true });
    expect(busy.querySelector('.ai-loading-bar')).not.toBeNull();
    expect(busy.querySelector('.rewrite-masked')).toBeNull();
  });
});

describe('T5 pay/paywall modal state machine', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('选 SKU → 去支付 → 模拟已支付 → 成功；15 秒后出现“我已支付”', async () => {
    const client = createMockBackendClient();
    const onPaid = vi.fn();
    renderPaywallModal({
      onCreateOrder: (skuId) => client.createOrder({ skuId, contentHash: 'h1' }),
      onPollOrder: (orderNo, opts) => client.getOrder(orderNo, opts),
      onPaid,
      onSimulatePaid: (orderNo) => client.simulatePaid(orderNo),
    });

    // 选次卡 5 次
    [...document.querySelectorAll('.paywall-sku')].find((b) => b.textContent.includes('次卡 5 次')).click();
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '去支付')
      .click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).toContain('请打开支付宝完成支付');
    expect(document.body.textContent).toContain('应付金额：¥9.90');
    // 15 秒前不显示“我已支付”
    expect(document.querySelector('#paywall-sync-btn')?.classList.contains('is-hidden')).toBe(true);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(document.querySelector('#paywall-sync-btn')?.classList.contains('is-hidden')).toBe(false);

    [...document.querySelectorAll('button')]
      .find((b) => b.textContent === '模拟已支付（仅本地测试）')
      .click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).toContain('支付成功');
    expect(document.body.textContent).toContain('兑换码：BW-');
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '稍后兑换')
      .click();
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0][0].skuId).toBe('PACK_5_990');
  });

  it('订单过期后显示过期态，可重新下单', async () => {
    renderPaywallModal({
      onCreateOrder: async () => ({
        orderNo: 'SHORT1',
        status: 'PENDING',
        amountFen: 290,
        payHint: '请打开支付宝完成支付',
        expireAt: Date.now() + 1500,
      }),
      onPollOrder: async () => ({ orderNo: 'SHORT1', status: 'PENDING' }),
      onPaid: () => {},
    });
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '去支付')
      .click();
    await vi.advanceTimersByTimeAsync(0);
    expect(document.body.textContent).toContain('请打开支付宝完成支付');
    await vi.advanceTimersByTimeAsync(2500);
    expect(document.body.textContent).toContain('已过期');
    expect(document.body.textContent).toContain('重新下单');
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '重新下单')
      .click();
    expect(document.querySelector('.paywall-sku-list')).not.toBeNull();
  });
});

describe('T5 end-to-end (mock backend)', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="app"></div>';
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '#/workspace');
  });

  it('示例报告 → 解锁单次 → 模拟支付 → 改写出现；再买次卡 → 一键兑换 → 余量徽标 → 直接改写', async () => {
    const root = document.getElementById('app');
    const fakeIdb = new IDBFactory();
    await bootstrapApp(root, {
      storageOptions: { indexedDBImpl: fakeIdb, dbName: 'ui_test_db_t5' },
    });

    /** @type {HTMLButtonElement} */ (document.getElementById('load-sample-btn')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('#rewrite-section')).not.toBeNull();
    }, { timeout: 5000 });
    expect(document.querySelector('#rewrite-section .rewrite-masked')).not.toBeNull();
    expect(document.getElementById('credits-badge')).toBeNull();

    // 单次解锁
    [...document.querySelectorAll('#rewrite-section button')]
      .find((b) => b.textContent === '解锁改写 ¥2.9')
      .click();
    await vi.waitFor(() => {
      expect(document.querySelector('.paywall-sku-list')).not.toBeNull();
    });
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '去支付')
      .click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('请打开支付宝完成支付');
    });
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent === '模拟已支付（仅本地测试）')
      .click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('支付成功');
    });
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '查看改写结果')
      .click();
    await vi.waitFor(() => {
      expect(document.querySelector('#rewrite-section .rewrite-full-text')).not.toBeNull();
    }, { timeout: 5000 });
    expect(document.querySelector('#rewrite-section .rewrite-full-text').textContent).toContain('先说结论');
    expect(document.body.textContent).toContain('本篇已解锁');

    // 换一篇（改一个数字）→ 新 contentHash → 再次锁定；买次卡
    document.querySelector('.nav-tab[data-view="workspace"]').click();
    const ta = /** @type {HTMLTextAreaElement} */ (document.getElementById('paste-input'));
    ta.value = ta.value.replace('阅读：16000', '阅读：16001');
    ta.dispatchEvent(new Event('input'));
    /** @type {HTMLButtonElement} */ (document.getElementById('generate-report-btn')).click();
    await vi.waitFor(() => {
      expect(document.querySelector('#rewrite-section .rewrite-masked')).not.toBeNull();
    }, { timeout: 5000 });

    [...document.querySelectorAll('#rewrite-section button')]
      .find((b) => b.textContent === '解锁改写 ¥2.9')
      .click();
    await vi.waitFor(() => {
      expect(document.querySelector('.paywall-sku-list')).not.toBeNull();
    });
    [...document.querySelectorAll('.paywall-sku')]
      .find((b) => b.textContent.includes('次卡 5 次'))
      .click();
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '去支付')
      .click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('请打开支付宝完成支付');
    });
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent === '模拟已支付（仅本地测试）')
      .click();
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('兑换码：BW-');
    });
    // 一键兑换（兑换码已预填）
    [...document.querySelectorAll('.modal-footer .btn-secondary')]
      .find((b) => b.textContent === '一键兑换')
      .click();
    await vi.waitFor(() => {
      expect(document.querySelector('.redeem-status')).not.toBeNull();
    });
    const redeemInput = /** @type {HTMLInputElement} */ (document.querySelector('.modal-body .input-control'));
    expect(redeemInput.value).toMatch(/^BW-/);
    [...document.querySelectorAll('.modal-footer .btn-primary')]
      .find((b) => b.textContent === '兑换')
      .click();
    await vi.waitFor(() => {
      expect(document.getElementById('credits-badge')?.textContent).toContain('余量 5 次');
    }, { timeout: 5000 });

    // 余量直接改写
    await vi.waitFor(() => {
      expect(document.querySelector('.modal-backdrop')).toBeNull();
    }, { timeout: 5000 });
    [...document.querySelectorAll('#rewrite-section button')]
      .find((b) => b.textContent.includes('直接改写'))
      .click();
    await vi.waitFor(() => {
      expect(document.querySelector('#rewrite-section .rewrite-full-text')).not.toBeNull();
    }, { timeout: 5000 });
    expect(document.querySelector('#rewrite-section .rewrite-full-text').textContent).toContain('先说结论');
  }, 30000);
});
