// @ts-check
import { describe, it, expect } from 'vitest';
import {
  STORAGE_KEYS,
  DEVICE_TOKEN_TTL_MS,
  generateDeviceId,
  getOrCreateDeviceId,
  isTokenExpired,
  computeContentHash,
  getDeviceIdentity,
  clearDeviceIdentity,
  readDisplayEntitlementCache,
  writeDisplayEntitlementCache,
} from '../../src/entitlement/deviceId.js';

/** @returns {Pick<Storage, 'getItem'|'setItem'|'removeItem'> & { dump: () => Record<string, string> }} */
function createFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? String(map.get(k)) : null),
    setItem: (k, v) => {
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => Object.fromEntries(map),
  };
}

describe('T6 entitlement/deviceId', () => {
  it('deviceId 为 UUID v4 格式；同一存储多次读取不变', () => {
    expect(generateDeviceId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    const store = createFakeStorage();
    const first = getOrCreateDeviceId(store);
    expect(getOrCreateDeviceId(store)).toBe(first);
    expect(getOrCreateDeviceId(store)).toBe(first);
    expect(store.dump()[STORAGE_KEYS.deviceId]).toBe(first);
  });

  it('清缓存后 deviceId 重新生成（与旧值不同）', () => {
    const store = createFakeStorage();
    const first = getOrCreateDeviceId(store);
    clearDeviceIdentity(store);
    expect(store.dump()[STORAGE_KEYS.deviceId]).toBeUndefined();
    const second = getOrCreateDeviceId(store);
    expect(second).not.toBe(first);
    expect(second).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('Token 有缓存且未过期时不重新换取；过期后自动续', async () => {
    const store = createFakeStorage();
    let fetchCount = 0;
    const fetchToken = async (deviceId) => {
      fetchCount += 1;
      return {
        deviceToken: `token-${fetchCount}`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      };
    };
    const first = await getDeviceIdentity({ storage: store, fetchToken });
    expect(first.deviceToken).toBe('token-1');
    expect(fetchCount).toBe(1);
    // 未过期：复用缓存，不再调 fetchToken
    const second = await getDeviceIdentity({ storage: store, fetchToken });
    expect(second.deviceToken).toBe('token-1');
    expect(second.deviceId).toBe(first.deviceId);
    expect(fetchCount).toBe(1);
    // 模拟过期：把过期时间改到过去
    store.setItem(STORAGE_KEYS.deviceTokenExpiresAt, String(Date.now() - 1000));
    const third = await getDeviceIdentity({ storage: store, fetchToken });
    expect(third.deviceToken).toBe('token-2');
    expect(fetchCount).toBe(2);
  });

  it('Token 在过期前 60 秒续期窗口内即视为过期', () => {
    const now = Date.now();
    expect(isTokenExpired(now + 30 * 1000, now)).toBe(true);
    expect(isTokenExpired(now + 61 * 1000, now)).toBe(false);
    expect(isTokenExpired(null, now)).toBe(true);
    expect(isTokenExpired('not-a-date', now)).toBe(true);
  });

  it('换取 Token 失败时抛错，不写脏缓存', async () => {
    const store = createFakeStorage();
    await expect(
      getDeviceIdentity({
        storage: store,
        fetchToken: async () => {
          throw new Error('network down');
        },
      }),
    ).rejects.toThrow('network down');
    expect(store.dump()[STORAGE_KEYS.deviceToken]).toBeUndefined();
  });

  it('computeContentHash 确定且区分平台与文本', async () => {
    const a = await computeContentHash('zhihu', '同一段文本');
    const b = await computeContentHash('zhihu', '同一段文本');
    const c = await computeContentHash('xhs', '同一段文本');
    const d = await computeContentHash('zhihu', '另一段文本');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
    expect(a).toMatch(/^[0-9a-f]{64}$|^fnv1a64-[0-9a-f]{16}$/);
  });

  it('展示缓存读写往返；非法值不抛错', () => {
    const store = createFakeStorage();
    expect(readDisplayEntitlementCache(store)).toEqual({
      credits: 0,
      unlockedHashes: [],
      redeemedTypes: [],
    });
    writeDisplayEntitlementCache(store, {
      credits: 5,
      unlockedHashes: ['abc123'],
      redeemedTypes: ['trial_v1'],
    });
    expect(readDisplayEntitlementCache(store)).toEqual({
      credits: 5,
      unlockedHashes: ['abc123'],
      redeemedTypes: ['trial_v1'],
    });
    store.setItem(STORAGE_KEYS.credits, 'not-a-number');
    store.setItem(STORAGE_KEYS.unlockedHashes, '{bad json');
    expect(readDisplayEntitlementCache(store).credits).toBe(0);
    expect(readDisplayEntitlementCache(store).unlockedHashes).toEqual([]);
  });
});
