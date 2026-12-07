// @ts-check

import { el, showToast } from '../ui/dom.js';
import { PAYWALL_SKUS } from '../api/backendClient.js';
import { copyTextWithFallback } from '../storage/backup.js';

/**
 * 付费墙与改写区（T5；详细设计 04 §3.2、§4、05 §6）
 * - 改写区默认打码展示：未解锁时只渲染通用骨架条（空 div），不含改写正文、
 *   不含草稿原文，DOM 检查无明文；解锁后展示改写结果
 * - 付费墙通用状态机：选 SKU → 支付中（轮询）→ 成功 / 过期；不把经典支付流程的
 *   notify 回调、二维码 15 分钟过期等假设写死（2026-12-02 沙箱实测：Vibe Pay 是
 *   AI按量付费，precreate → 402 + AmtPrePayId → 支付宝内支付 → verify 核销；
 *   具体拉起方式等 T8 定协议后再接，本轮支付提示只写通用文案）
 * - 轮询：每 3 秒查单，最多 5 分钟；15 秒仍 PENDING 显示「我已支付」主动核销
 */

// ---------------------------------------------------------------------------
// 改写区
// ---------------------------------------------------------------------------

/**
 * 渲染改写区（报告页 / 草稿报告页共用）。
 * @param {{
 *   platform: import('../types.js').Platform,
 *   contentHash: string,
 *   entitlement: { credits: number, currentUnlocked: boolean },
 *   rewrite: { fullRewrite: string, titleMatrix: string[], coverPrompts: string[], changeNotes: string[], verification?: { ok: boolean, unverifiedNumbers?: string[], termViolations?: string[] }, remainingCredits?: number|null } | null,
 *   busy: boolean,
 *   onUnlock: () => void,
 *   onRedeem: () => void,
 *   onRequestRewrite: () => void,
 * }} props
 * @returns {HTMLElement}
 */
export function renderRewriteSection(props) {
  const { entitlement, rewrite } = props;
  const section = el('section', { className: 'card rewrite-section', id: 'rewrite-section' }, [
    el('div', { className: 'card-header' }, [
      el('h2', { className: 'section-title' }, ['爆款改写（一键重构）']),
      entitlement.currentUnlocked
        ? el('span', { className: 'badge badge-green' }, ['本篇已解锁'])
        : entitlement.credits > 0
          ? el('span', { className: 'badge badge-blue' }, [`余量 ${entitlement.credits} 次`])
          : el('span', { className: 'badge badge-amber' }, ['付费解锁']),
    ]),
  ]);

  if (props.busy) {
    section.appendChild(
      el('div', { className: 'ai-loading-bar' }, [
        el('span', {}, ['正在生成改写（最长 95 秒，请勿关闭页面）…']),
      ]),
    );
    return section;
  }

  if (rewrite) {
    const v = rewrite.verification;
    if (v && !v.ok) {
      section.appendChild(
        el('div', { className: 'alert-box alert-warning' }, [
          '改写结果中有未核验内容已标出，请以本地诊断数据为准；本次已扣减的次数可在重新生成时联系客服处理。',
        ]),
      );
    }
    section.appendChild(el('h3', { className: 'subsection-title' }, ['改写全文（可直接发布）']));
    section.appendChild(el('p', { className: 'rewrite-full-text' }, [rewrite.fullRewrite]));

    section.appendChild(el('h3', { className: 'subsection-title' }, ['备选标题']));
    const titleList = el('ul', { className: 'plain-list' });
    for (const t of rewrite.titleMatrix) {
      const copyBtn = el(
        'button',
        {
          type: 'button',
          className: 'link-btn',
          onClick: async () => {
            const res = await copyTextWithFallback(t);
            showToast(res.copied ? '已复制标题' : '复制失败，请手动复制', res.copied ? 'success' : 'warning');
          },
        },
        ['复制'],
      );
      titleList.appendChild(el('li', {}, [t, ' ', copyBtn]));
    }
    section.appendChild(titleList);

    section.appendChild(el('h3', { className: 'subsection-title' }, ['封面 / 首图提示词']));
    const coverList = el('ul', { className: 'plain-list' });
    for (const c of rewrite.coverPrompts) {
      coverList.appendChild(el('li', {}, [c]));
    }
    section.appendChild(coverList);

    if (rewrite.changeNotes.length > 0) {
      section.appendChild(el('h3', { className: 'subsection-title' }, ['改了哪几处']));
      const noteList = el('ul', { className: 'plain-list' });
      for (const n of rewrite.changeNotes) {
        noteList.appendChild(el('li', {}, [n]));
      }
      section.appendChild(noteList);
    }

    if (typeof rewrite.remainingCredits === 'number') {
      section.appendChild(
        el('p', { className: 'muted-text small-note' }, [`本次改写后余量 ${rewrite.remainingCredits} 次。`]),
      );
    }
    section.appendChild(
      el('div', { className: 'action-btn-group' }, [
        el(
          'button',
          { type: 'button', className: 'btn btn-secondary btn-sm', onClick: props.onRequestRewrite },
          ['重新生成改写'],
        ),
      ]),
    );
    return section;
  }

  // 未解锁：打码区（只渲染通用骨架条，不含任何正文内容）
  const masked = el('div', { className: 'rewrite-masked', 'aria-label': '改写内容已锁定' }, [
    el('div', { className: 'masked-lock-line' }, ['🔒 改写内容已锁定']),
    el('div', { className: 'masked-bar masked-bar-w90' }),
    el('div', { className: 'masked-bar masked-bar-w75' }),
    el('div', { className: 'masked-bar masked-bar-w85' }),
    el('div', { className: 'masked-bar masked-bar-w60' }),
    el('div', { className: 'masked-bar masked-bar-w80' }),
  ]);
  section.appendChild(masked);
  section.appendChild(
    el('p', { className: 'muted-text' }, [
      '解锁后可查看改写全文、3 个备选标题与 2 条封面提示词。免费诊断结果不受影响。',
    ]),
  );

  const actions = [];
  if (entitlement.currentUnlocked || entitlement.credits > 0) {
    actions.push(
      el(
        'button',
        { type: 'button', className: 'btn btn-primary', onClick: props.onRequestRewrite },
        [entitlement.currentUnlocked ? '生成改写（本篇已解锁）' : `直接改写（余量 ${entitlement.credits} 次）`],
      ),
    );
  } else {
    actions.push(
      el(
        'button',
        { type: 'button', className: 'btn btn-primary', onClick: props.onUnlock },
        ['解锁改写 ¥2.9'],
      ),
    );
  }
  actions.push(
    el(
      'button',
      { type: 'button', className: 'btn btn-secondary', onClick: props.onRedeem },
      ['使用兑换码'],
    ),
  );
  section.appendChild(el('div', { className: 'action-btn-group' }, actions));
  return section;
}

// ---------------------------------------------------------------------------
// 付费墙弹窗（通用状态机）
// ---------------------------------------------------------------------------

/** 轮询间隔 3 秒；最长轮询 5 分钟；15 秒仍 PENDING 显示「我已支付」。 */
export const PAYWALL_POLL_INTERVAL_MS = 3_000;
export const PAYWALL_POLL_MAX_MS = 5 * 60_000;
export const PAYWALL_SYNC_HINT_MS = 15_000;

/**
 * @param {number} ms
 * @returns {string}
 */
function formatRemaining(ms) {
  if (ms <= 0) return '已过期';
  const totalSec = Math.ceil(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `约 ${min} 分 ${sec} 秒后过期` : `约 ${sec} 秒后过期`;
}

/**
 * 渲染付费墙弹窗。
 * @param {{
 *   onCreateOrder: (skuId: string) => Promise<{ orderNo: string, skuId: string, status: string, amountFen: number, payHint?: string, payInfo?: any, expireAt: number, issuedCode?: string }>,
 *   onPollOrder: (orderNo: string, opts?: { sync?: boolean }) => Promise<{ orderNo: string, status: string, issuedCode?: string }>,
 *   onPaid: (order: { orderNo: string, skuId: string, status: string, issuedCode?: string }) => void,
 *   onRedeemIssuedCode?: (code: string) => void,
 *   onSimulatePaid?: (orderNo: string) => Promise<{ orderNo: string, status: string, issuedCode?: string }>,
 *   onCancel?: () => void,
 * }} params
 * @returns {() => void} 关闭函数
 */
export function renderPaywallModal(params) {
  const backdrop = el('div', { className: 'modal-backdrop', role: 'dialog', 'aria-modal': 'true' });
  let closed = false;
  /** @type {ReturnType<typeof setInterval>|null} */
  let pollTimer = null;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let countdownTimer = null;
  let pollStartedAt = 0;
  let currentOrder = null;

  const close = () => {
    if (closed) return;
    closed = true;
    stopPolling();
    backdrop.remove();
    params.onCancel?.();
  };

  function stopPolling() {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (countdownTimer !== null) {
      clearTimeout(countdownTimer);
      countdownTimer = null;
    }
  }

  const body = el('div', { className: 'modal-body' });
  const footer = el('div', { className: 'modal-footer' });
  const dialog = el('div', { className: 'modal-card paywall-modal' }, [
    el('div', { className: 'modal-header' }, [
      el('h3', { className: 'modal-title' }, ['解锁爆款改写']),
      el(
        'button',
        {
          type: 'button',
          className: 'modal-close',
          'aria-label': '关闭弹窗',
          onClick: () => close(),
        },
        ['×'],
      ),
    ]),
    body,
    footer,
  ]);
  backdrop.appendChild(dialog);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.body.appendChild(backdrop);

  /** @type {string} */
  let selectedSku = 'SINGLE_290';

  function renderSelect() {
    stopPolling();
    currentOrder = null;
    body.replaceChildren(
      el('p', { className: 'muted-text' }, [
        '单次解锁绑定当前篇；次卡购买后发放兑换码，可在任意篇兑换使用。金额以服务端为准。解锁后将把脱敏后的原文发送给 AI 服务生成改写。',
      ]),
      el(
        'div',
        { className: 'paywall-sku-list' },
        PAYWALL_SKUS.map((sku) =>
          el(
            'button',
            {
              type: 'button',
              className: `paywall-sku ${selectedSku === sku.skuId ? 'is-selected' : ''}`,
              onClick: () => {
                selectedSku = sku.skuId;
                renderSelect();
              },
            },
            [
              el('span', { className: 'paywall-sku-name' }, [sku.name]),
              el('span', { className: 'paywall-sku-desc' }, [sku.desc]),
              el('span', { className: 'paywall-sku-price' }, [sku.priceText]),
            ],
          ),
        ),
      ),
    );
    const cancelBtn = el(
      'button',
      { type: 'button', className: 'btn btn-secondary', onClick: () => close() },
      ['取消'],
    );
    const goBtn = /** @type {HTMLButtonElement} */ (
      el('button', { type: 'button', className: 'btn btn-primary' }, ['去支付'])
    );
    goBtn.addEventListener('click', async () => {
      goBtn.disabled = true;
      goBtn.textContent = '正在创建订单…';
      try {
        const order = await params.onCreateOrder(selectedSku);
        currentOrder = order;
        renderPaying(order);
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : '创建订单失败，请稍后重试。';
        showToast(msg, 'error', 4500);
        goBtn.disabled = false;
        goBtn.textContent = '去支付';
      }
    });
    footer.replaceChildren(cancelBtn, goBtn);
  }

  /**
   * @param {{ orderNo: string, skuId: string, status: string, amountFen: number, payHint?: string, expireAt: number }} order
   */
  function renderPaying(order) {
    pollStartedAt = Date.now();
    const statusLine = el('div', { className: 'muted-text' }, ['等待支付…']);
    const expireLine = el('div', { className: 'muted-text small-note' }, [
      `订单号 ${order.orderNo} · ${formatRemaining(order.expireAt - Date.now())}`,
    ]);
    const syncBtn = /** @type {HTMLButtonElement} */ (
      el(
        'button',
        { type: 'button', className: 'btn btn-secondary btn-sm is-hidden', id: 'paywall-sync-btn' },
        ['我已支付，刷新状态'],
      )
    );
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      syncBtn.textContent = '正在向支付方确认…';
      try {
        const latest = await params.onPollOrder(order.orderNo, { sync: true });
        if (latest.status === 'PAID' || latest.status === 'FULFILLED') {
          renderSuccess({ ...order, ...latest });
          return;
        }
        statusLine.textContent = '尚未确认到支付，请确认已在支付宝内完成支付，或稍后再试。';
      } catch (err) {
        statusLine.textContent =
          err instanceof Error && err.message ? err.message : '确认支付状态失败，请稍后重试。';
      } finally {
        syncBtn.disabled = false;
        syncBtn.textContent = '我已支付，刷新状态';
      }
    });

    body.replaceChildren(
      el('div', { className: 'paywall-pay-hint' }, [order.payHint || '请打开支付宝完成支付']),
      el('div', { className: 'paywall-order-no' }, [`订单号：${order.orderNo}`]),
      el('div', { className: 'paywall-amount' }, [`应付金额：¥${(order.amountFen / 100).toFixed(2)}`]),
      statusLine,
      expireLine,
      el('div', { className: 'action-btn-group' }, [syncBtn]),
      params.onSimulatePaid
        ? el('div', { className: 'action-btn-group' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-ghost btn-sm',
                onClick: async () => {
                  const latest = await params.onSimulatePaid(order.orderNo);
                  if (latest.status === 'PAID' || latest.status === 'FULFILLED') renderSuccess({ ...order, ...latest });
                },
              },
              ['模拟已支付（仅本地测试）'],
            ),
          ])
        : null,
    );
    footer.replaceChildren(
      el(
        'button',
        { type: 'button', className: 'btn btn-secondary', onClick: () => close() },
        ['取消支付'],
      ),
    );

    // 倒计时刷新（每秒）
    const tickCountdown = () => {
      if (closed || !currentOrder) return;
      const remain = order.expireAt - Date.now();
      expireLine.textContent = `订单号 ${order.orderNo} · ${formatRemaining(remain)}`;
      if (remain <= 0) {
        renderExpired(order);
        return;
      }
      countdownTimer = setTimeout(tickCountdown, 1000);
    };
    tickCountdown();

    // 轮询：每 3 秒查单，最多 5 分钟
    pollTimer = setInterval(async () => {
      if (closed) return;
      const elapsed = Date.now() - pollStartedAt;
      if (elapsed >= PAYWALL_SYNC_HINT_MS) {
        syncBtn.classList.remove('is-hidden');
      }
      if (elapsed >= PAYWALL_POLL_MAX_MS) {
        stopPolling();
        statusLine.textContent = '支付确认超时：若已扣款请点击“我已支付”刷新状态，无需重复支付。';
        return;
      }
      try {
        const latest = await params.onPollOrder(order.orderNo);
        if (latest.status === 'PAID' || latest.status === 'FULFILLED') {
          renderSuccess({ ...order, ...latest });
        } else if (latest.status === 'CLOSED') {
          renderExpired(order);
        }
      } catch {
        // 单次轮询失败不中断，等待下一次
      }
    }, PAYWALL_POLL_INTERVAL_MS);
  }

  /**
   * @param {{ orderNo: string, skuId: string, status: string, issuedCode?: string }} order
   */
  function renderSuccess(order) {
    stopPolling();
    currentOrder = null;
    const children = [
      el('div', { className: 'alert-box alert-info' }, ['支付成功，权益已到账。']),
    ];
    if (order.issuedCode) {
      children.push(
        el('p', {}, [`本次购买的兑换码：${order.issuedCode}（请妥善保存，也可在订单记录中查看）`]),
      );
    }
    body.replaceChildren(...children);
    const footerChildren = [];
    if (order.issuedCode && params.onRedeemIssuedCode) {
      footerChildren.push(
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-secondary',
            onClick: () => {
              const code = order.issuedCode;
              close();
              if (code) params.onRedeemIssuedCode(code);
            },
          },
          ['一键兑换'],
        ),
      );
    }
    footerChildren.push(
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary',
          onClick: () => {
            close();
            params.onPaid(order);
          },
        },
        [order.issuedCode ? '稍后兑换' : '查看改写结果'],
      ),
    );
    footer.replaceChildren(...footerChildren);
  }

  /** @param {{ orderNo: string }} order */
  function renderExpired(order) {
    stopPolling();
    currentOrder = null;
    body.replaceChildren(
      el('div', { className: 'alert-box alert-warning' }, [
        '本次支付订单已过期，未产生扣款。请点击重新下单。',
      ]),
      el('p', { className: 'muted-text' }, [`订单号：${order.orderNo}`]),
    );
    footer.replaceChildren(
      el(
        'button',
        { type: 'button', className: 'btn btn-secondary', onClick: () => close() },
        ['关闭'],
      ),
      el(
        'button',
        { type: 'button', className: 'btn btn-primary', onClick: () => renderSelect() },
        ['重新下单'],
      ),
    );
  }

  renderSelect();
  return close;
}
