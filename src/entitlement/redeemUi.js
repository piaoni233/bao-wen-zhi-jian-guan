// @ts-check

import { el, showToast } from '../ui/dom.js';
import { validateCodeFormat, formatCodeDisplay, codeFormatErrorMessage } from './codeFormat.js';

/**
 * 兑换码 UI（T5；详细设计 04 §3.4、05 §5）
 * - 本地格式预检（validateCodeFormat）：空 / 格式错 / 校验位错分流提示
 * - 权威核销走后端 POST /api/codes/redeem；前端预检通过不代表兑换成功
 * - 弹窗保持打开直至兑换成功或用户关闭，失败时保留输入框内容
 */

/**
 * 预检用户输入，返回用户可见文案（通过时返回排版后的码）。
 * @param {string} rawCode
 * @returns {{ valid: boolean, message: string, normalized: string, display: string|null }}
 */
export function validateCodeInput(rawCode) {
  const result = validateCodeFormat(rawCode);
  if (!result.valid) {
    return {
      valid: false,
      message: codeFormatErrorMessage(/** @type {'empty'|'invalid-format'|'bad-checksum'} */ (result.reason)),
      normalized: result.normalized,
      display: null,
    };
  }
  return {
    valid: true,
    message: '格式正确，正在向服务端核销…',
    normalized: result.normalized,
    display: formatCodeDisplay(result.normalized),
  };
}

/**
 * 渲染兑换码弹窗。
 * @param {{
 *   initialCode?: string,
 *   onRedeem: (code: string) => Promise<{ ok: boolean, codeType: string, addedCredits: number, totalCredits: number }>,
 *   onSuccess?: (result: { codeType: string, addedCredits: number, totalCredits: number }) => void,
 * }} params
 * @returns {() => void} 关闭函数
 */
export function renderRedeemModal({ initialCode = '', onRedeem, onSuccess }) {
  const backdrop = el('div', { className: 'modal-backdrop', role: 'dialog', 'aria-modal': 'true' });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    backdrop.remove();
  };

  const input = /** @type {HTMLInputElement} */ (
    el('input', {
      type: 'text',
      className: 'input-control',
      placeholder: '例如：BW-AB3K-D7P9',
      autocomplete: 'off',
      spellcheck: false,
      value: initialCode,
    })
  );
  const hint = el('div', { className: 'muted-text small-note' }, [
    '兑换码格式：BW-XXXX-XXXX（不区分大小写，可带或不带横线）。',
  ]);
  const statusBox = el('div', { className: 'redeem-status' });
  const submitBtn = /** @type {HTMLButtonElement} */ (
    el('button', { type: 'button', className: 'btn btn-primary' }, ['兑换'])
  );
  const cancelBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn-secondary',
      onClick: () => close(),
    },
    ['取消'],
  );

  let submitting = false;
  const doRedeem = async () => {
    if (submitting || closed) return;
    const precheck = validateCodeInput(input.value);
    statusBox.replaceChildren();
    if (!precheck.valid) {
      statusBox.appendChild(el('div', { className: 'alert-box alert-error' }, [precheck.message]));
      input.focus();
      return;
    }
    submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '核销中…';
    statusBox.appendChild(el('div', { className: 'muted-text' }, ['正在向服务端核销，请稍候…']));
    try {
      const result = await onRedeem(precheck.normalized);
      statusBox.replaceChildren(
        el('div', { className: 'alert-box alert-info' }, [
          `兑换成功：${result.codeType === 'trial_v1' ? '体验码' : result.codeType}到账 ${result.addedCredits} 次，当前余量 ${result.totalCredits} 次。`,
        ]),
      );
      showToast(`兑换成功，余量 ${result.totalCredits} 次`, 'success');
      onSuccess?.(result);
      setTimeout(() => close(), 900);
    } catch (err) {
      const msg =
        err instanceof Error && err.message ? err.message : '兑换失败，请稍后重试。';
      statusBox.replaceChildren(el('div', { className: 'alert-box alert-error' }, [msg]));
      // 失败保留输入框内容，不关闭弹窗
    } finally {
      submitting = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '兑换';
    }
  };

  submitBtn.addEventListener('click', doRedeem);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doRedeem();
    }
  });
  input.addEventListener('input', () => {
    const precheck = validateCodeFormat(input.value);
    if (input.value.trim() && !precheck.valid) {
      hint.textContent = codeFormatErrorMessage(
        /** @type {'empty'|'invalid-format'|'bad-checksum'} */ (precheck.reason),
      );
    } else {
      hint.textContent = '兑换码格式：BW-XXXX-XXXX（不区分大小写，可带或不带横线）。';
    }
  });

  const dialog = el('div', { className: 'modal-card' }, [
    el('div', { className: 'modal-header' }, [
      el('h3', { className: 'modal-title' }, ['兑换改写次数']),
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
    el('div', { className: 'modal-body' }, [
      el('label', { className: 'form-field' }, [el('span', {}, ['兑换码']), input]),
      hint,
      statusBox,
    ]),
    el('div', { className: 'modal-footer' }, [cancelBtn, submitBtn]),
  ]);
  backdrop.appendChild(dialog);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  document.body.appendChild(backdrop);
  setTimeout(() => input.focus(), 50);
  return close;
}
