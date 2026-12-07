// @ts-check
import { describe, it, expect } from 'vitest';
import {
  createBackendClient,
  BackendError,
  BACKEND_ERROR_MESSAGES,
} from '../../src/api/backendClient.js';

/**
 * 构造一个按脚本返回响应的假 fetch。
 * @param {Array<{ status: number, body: any }>} script
 * @param {string[]} seenTokens
 * @returns {typeof fetch}
 */
function scriptedFetch(script, seenTokens) {
  let i = 0;
  return /** @type {typeof fetch} */ (
    async (url, init) => {
      const headers = /** @type {any} */ (init?.headers || {});
      if (headers['X-Device-Token']) seenTokens.push(headers['X-Device-Token']);
      const step = script[Math.min(i, script.length - 1)];
      i += 1;
      return /** @type {any} */ ({
        ok: step.status >= 200 && step.status < 300,
        status: step.status,
        json: async () => step.body,
      });
    }
  );
}

describe('T13 设备 Token 401 恢复（backendClient.request）', () => {
  it('DEVICE_UNAUTHORIZED 已进映射表，提示为“设备凭证无效，请刷新页面后重试”', () => {
    expect(BACKEND_ERROR_MESSAGES.DEVICE_UNAUTHORIZED).toBe(
      '设备凭证无效，请刷新页面后重试。',
    );
    expect(new BackendError('DEVICE_UNAUTHORIZED').message).toBe(
      '设备凭证无效，请刷新页面后重试。',
    );
  });

  it('建单首遇 401 时强制重取 Token 并仅重试一次，重试成功即返回订单', async () => {
    const seenTokens = [];
    const fetchImpl = scriptedFetch(
      [
        { status: 401, body: { code: 'DEVICE_UNAUTHORIZED', message: '设备凭证无效或已过期' } },
        {
          status: 200,
          body: { orderNo: 'BWMXTEST0001', skuId: 'SINGLE_290', status: 'PENDING', amountFen: 290 },
        },
      ],
      seenTokens,
    );
    const identityCalls = [];
    const getDeviceIdentity = async (opts = {}) => {
      identityCalls.push(opts);
      // 首次给旧 Token；forceRefresh 时给新 Token
      return opts.forceRefresh
        ? { deviceId: 'dev-1', deviceToken: 'fresh-token' }
        : { deviceId: 'dev-1', deviceToken: 'stale-token' };
    };
    const client = createBackendClient({
      baseUrl: 'https://api.example.test',
      getDeviceIdentity,
      fetchImpl,
    });
    const order = await client.createOrder({
      skuId: 'SINGLE_290',
      contentHash: 'abc',
      clientRequestId: 'req-1',
    });
    expect(order.orderNo).toBe('BWMXTEST0001');
    expect(identityCalls).toEqual([{}, { forceRefresh: true }]);
    expect(seenTokens).toEqual(['stale-token', 'fresh-token']);
  });

  it('重试仍 401 时抛 BackendError，code 为 DEVICE_UNAUTHORIZED（不再吞成 UNKNOWN_ERROR）', async () => {
    const seenTokens = [];
    const fetchImpl = scriptedFetch(
      [
        { status: 401, body: { code: 'DEVICE_UNAUTHORIZED', message: '设备凭证无效或已过期' } },
        { status: 401, body: { code: 'DEVICE_UNAUTHORIZED', message: '设备凭证无效或已过期' } },
      ],
      seenTokens,
    );
    let identityCalls = 0;
    const client = createBackendClient({
      baseUrl: 'https://api.example.test',
      getDeviceIdentity: async (opts = {}) => {
        identityCalls += 1;
        return { deviceId: 'dev-1', deviceToken: opts.forceRefresh ? 'fresh' : 'stale' };
      },
      fetchImpl,
    });
    await expect(
      client.createOrder({ skuId: 'SINGLE_290', contentHash: 'abc', clientRequestId: 'req-1' }),
    ).rejects.toMatchObject({
      code: 'DEVICE_UNAUTHORIZED',
      status: 401,
      message: '设备凭证无效，请刷新页面后重试。',
    });
    expect(identityCalls).toBe(2); // 首次 + 一次 forceRefresh，不多重试
    expect(seenTokens).toEqual(['stale', 'fresh']);
  });

  it('非 401 错误不触发重取与重试', async () => {
    const seenTokens = [];
    const fetchImpl = scriptedFetch(
      [{ status: 400, body: { code: 'INVALID_SKU', message: 'bad sku' } }],
      seenTokens,
    );
    let identityCalls = 0;
    const client = createBackendClient({
      baseUrl: 'https://api.example.test',
      getDeviceIdentity: async () => {
        identityCalls += 1;
        return { deviceId: 'dev-1', deviceToken: 'tok' };
      },
      fetchImpl,
    });
    await expect(
      client.createOrder({ skuId: 'NOPE', contentHash: 'abc', clientRequestId: 'req-1' }),
    ).rejects.toMatchObject({ code: 'INVALID_SKU', status: 400 });
    expect(identityCalls).toBe(1);
    expect(seenTokens).toEqual(['tok']);
  });

  it('换 Token 请求（skipAuth）401 时不重试、不调 getDeviceIdentity', async () => {
    const fetchImpl = scriptedFetch(
      [{ status: 401, body: { code: 'DEVICE_UNAUTHORIZED', message: 'x' } }],
      [],
    );
    let identityCalls = 0;
    const client = createBackendClient({
      baseUrl: 'https://api.example.test',
      getDeviceIdentity: async () => {
        identityCalls += 1;
        return { deviceId: 'dev-1', deviceToken: 'tok' };
      },
      fetchImpl,
    });
    await expect(client.fetchDeviceToken('dev-1')).rejects.toMatchObject({
      code: 'DEVICE_UNAUTHORIZED',
    });
    expect(identityCalls).toBe(0);
  });
});
