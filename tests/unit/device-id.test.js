// @ts-check
import { describe, it, expect } from 'vitest';
import {
  STORAGE_KEYS,
  DEVICE_TOKEN_TTL_MS,
  generateDeviceId,
  getOrCreateDeviceId,
  isTokenExpired,
  isUsableDeviceToken,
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
    // 形状合法的假 Token：<deviceId>.<expMs>.<base64url签名>
    const fetchToken = async (deviceId) => {
      fetchCount += 1;
      return {
        deviceToken: `${deviceId}.${Date.now() + DEVICE_TOKEN_TTL_MS}.c2ln${fetchCount}`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      };
    };
    const first = await getDeviceIdentity({ storage: store, fetchToken });
    expect(first.deviceToken).toContain('.c2ln1');
    expect(fetchCount).toBe(1);
    // 未过期：复用缓存，不再调 fetchToken
    const second = await getDeviceIdentity({ storage: store, fetchToken });
    expect(second.deviceToken).toBe(first.deviceToken);
    expect(second.deviceId).toBe(first.deviceId);
    expect(fetchCount).toBe(1);
    // 模拟过期：把过期时间改到过去
    store.setItem(STORAGE_KEYS.deviceTokenExpiresAt, String(Date.now() - 1000));
    const third = await getDeviceIdentity({ storage: store, fetchToken });
    expect(third.deviceToken).toContain('.c2ln2');
    expect(fetchCount).toBe(2);
  });

  it('isUsableDeviceToken：仅接受 <deviceId>.<expMs>.<签名> 且绑定当前 deviceId 的 Token', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    const exp = String(Date.now() + DEVICE_TOKEN_TTL_MS);
    expect(isUsableDeviceToken(`${id}.${exp}.c2lnbmF0dXJl`, id)).toBe(true);
    // Mock 时代残留的假 Token：无点号，1 段
    expect(isUsableDeviceToken(`mock-token-${id.slice(0, 8)}`, id)).toBe(false);
    // 段数不对 / deviceId 不符 / exp 非数字 / 签名空
    expect(isUsableDeviceToken(`${id}.${exp}`, id)).toBe(false);
    expect(
      isUsableDeviceToken(`${'22222222-3333-4444-8555-666666666666'}.${exp}.c2ln`, id),
    ).toBe(false);
    expect(isUsableDeviceToken(`${id}.not-a-number.c2ln`, id)).toBe(false);
    expect(isUsableDeviceToken(`${id}.${exp}.`, id)).toBe(false);
    expect(isUsableDeviceToken('', id)).toBe(false);
  });

  it('缓存为 Mock 残留 Token（未过期）时不复用，自动重取真 Token 并覆盖缓存', async () => {
    const store = createFakeStorage();
    const deviceId = getOrCreateDeviceId(store);
    store.setItem(STORAGE_KEYS.deviceToken, `mock-token-${deviceId.slice(0, 8)}`);
    store.setItem(STORAGE_KEYS.deviceTokenExpiresAt, String(Date.now() + 20 * 60 * 60 * 1000));
    let fetchCount = 0;
    const fetchToken = async (id) => {
      fetchCount += 1;
      return {
        deviceToken: `${id}.${Date.now() + DEVICE_TOKEN_TTL_MS}.cmVhbA`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      };
    };
    const ident = await getDeviceIdentity({ storage: store, fetchToken });
    expect(fetchCount).toBe(1);
    expect(ident.deviceToken).toContain('.cmVhbA');
    expect(store.dump()[STORAGE_KEYS.deviceToken]).toBe(ident.deviceToken);
  });

  it('缓存 Token 内 deviceId 与当前 deviceId 不符时重取（deviceId 重生成后的旧 Token）', async () => {
    const store = createFakeStorage();
    const deviceId = getOrCreateDeviceId(store);
    const otherId = '22222222-3333-4444-8555-666666666666';
    store.setItem(
      STORAGE_KEYS.deviceToken,
      `${otherId}.${Date.now() + DEVICE_TOKEN_TTL_MS}.c2ln`,
    );
    store.setItem(STORAGE_KEYS.deviceTokenExpiresAt, String(Date.now() + 20 * 60 * 60 * 1000));
    let fetchCount = 0;
    const fetchToken = async (id) => {
      fetchCount += 1;
      expect(id).toBe(deviceId);
      return {
        deviceToken: `${id}.${Date.now() + DEVICE_TOKEN_TTL_MS}.bmV3`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      };
    };
    const ident = await getDeviceIdentity({ storage: store, fetchToken });
    expect(fetchCount).toBe(1);
    expect(ident.deviceToken.startsWith(`${deviceId}.`)).toBe(true);
  });

  it('forceRefresh 跳过缓存、先清旧 Token 再换取；换取失败不留脏缓存', async () => {
    const store = createFakeStorage();
    const deviceId = getOrCreateDeviceId(store);
    store.setItem(
      STORAGE_KEYS.deviceToken,
      `${deviceId}.${Date.now() + DEVICE_TOKEN_TTL_MS}.b2xk`,
    );
    store.setItem(STORAGE_KEYS.deviceTokenExpiresAt, String(Date.now() + 20 * 60 * 60 * 1000));
    // 换取失败：旧 Token 已被清除，不留脏缓存
    await expect(
      getDeviceIdentity({
        storage: store,
        forceRefresh: true,
        fetchToken: async () => {
          throw new Error('token endpoint down');
        },
      }),
    ).rejects.toThrow('token endpoint down');
    expect(store.dump()[STORAGE_KEYS.deviceToken]).toBeUndefined();
    expect(store.dump()[STORAGE_KEYS.deviceTokenExpiresAt]).toBeUndefined();
    // 换取成功：新 Token 入库
    const ident = await getDeviceIdentity({
      storage: store,
      forceRefresh: true,
      fetchToken: async (id) => ({
        deviceToken: `${id}.${Date.now() + DEVICE_TOKEN_TTL_MS}.ZnJlc2g`,
        expiresAt: Date.now() + DEVICE_TOKEN_TTL_MS,
      }),
    });
    expect(ident.deviceToken).toContain('.ZnJlc2g');
    expect(store.dump()[STORAGE_KEYS.deviceToken]).toBe(ident.deviceToken);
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
