// @ts-check
/**
 * codeIssuer + deviceAuth 单元测试（node:test）。
 * 运行：node --experimental-sqlite --test server/tests/
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateCode, validateCodeFormat } from '../src/pay/codeIssuer.js';
import {
  issueDeviceToken,
  verifyDeviceToken,
  authenticateDevice,
  isValidDeviceId,
  DEVICE_TOKEN_TTL_MS,
} from '../src/pay/deviceAuth.js';

const SECRET = 'test-hmac-secret-please-change-in-production-0123456789';
const DEVICE_ID = '11111111-2222-4333-8444-555555555555';

describe('codeIssuer', () => {
  it('生成的码格式正确且校验通过', () => {
    for (let i = 0; i < 200; i += 1) {
      const { code, displayCode } = generateCode();
      assert.match(displayCode, /^BW-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      assert.equal(code.length, 10);
      assert.equal(validateCodeFormat(code).valid, true);
      assert.equal(validateCodeFormat(displayCode).valid, true);
    }
  });
  it('200 张码无重复', () => {
    const set = new Set();
    for (let i = 0; i < 200; i += 1) set.add(generateCode().code);
    assert.equal(set.size, 200);
  });
  it('篡改校验位不通过', () => {
    const { code } = generateCode();
    const tampered = code.slice(0, -1) + (code[code.length - 1] === 'A' ? 'B' : 'A');
    assert.equal(validateCodeFormat(tampered).reason, 'bad-checksum');
  });
});

describe('deviceAuth', () => {
  it('签发后可校验，返回同一 deviceId', () => {
    const { deviceToken, expiresAt } = issueDeviceToken(DEVICE_ID, SECRET);
    assert.equal(verifyDeviceToken(deviceToken, SECRET), DEVICE_ID);
    assert.ok(new Date(expiresAt).getTime() - Date.now() > DEVICE_TOKEN_TTL_MS - 5000);
  });
  it('篡改签名 / 错密钥 / 过期均拒绝', () => {
    const { deviceToken } = issueDeviceToken(DEVICE_ID, SECRET);
    const tampered = deviceToken.slice(0, -1) + (deviceToken.endsWith('A') ? 'B' : 'A');
    assert.equal(verifyDeviceToken(tampered, SECRET), null);
    assert.equal(verifyDeviceToken(deviceToken, 'wrong-secret'), null);
    assert.equal(verifyDeviceToken(deviceToken, SECRET, Date.now() + DEVICE_TOKEN_TTL_MS + 1000), null);
    assert.equal(verifyDeviceToken('garbage', SECRET), null);
  });
  it('isValidDeviceId：UUID v4 校验', () => {
    assert.equal(isValidDeviceId(DEVICE_ID), true);
    assert.equal(isValidDeviceId('not-a-uuid'), false);
    assert.equal(isValidDeviceId('11111111-2222-3333-8444-555555555555'), false); // 版本位不是 4
  });
  it('authenticateDevice：有密钥时必须带有效 token 且与 X-Device-Id 一致', () => {
    const { deviceToken } = issueDeviceToken(DEVICE_ID, SECRET);
    const okReq = { headers: { 'x-device-id': DEVICE_ID, 'x-device-token': deviceToken } };
    assert.equal(authenticateDevice(okReq, SECRET), DEVICE_ID);
    const noToken = { headers: { 'x-device-id': DEVICE_ID } };
    assert.throws(() => authenticateDevice(noToken, SECRET), (e) => e.status === 401);
    const mismatch = { headers: { 'x-device-id': '22222222-3333-4444-8555-666666666666', 'x-device-token': deviceToken } };
    assert.throws(() => authenticateDevice(mismatch, SECRET), (e) => e.status === 401);
    const badId = { headers: { 'x-device-id': 'nope', 'x-device-token': deviceToken } };
    assert.throws(() => authenticateDevice(badId, SECRET), (e) => e.status === 400);
  });
  it('authenticateDevice：无密钥时只认 deviceId 格式（开发态）', () => {
    const req = { headers: { 'x-device-id': DEVICE_ID } };
    assert.equal(authenticateDevice(req, ''), DEVICE_ID);
  });
});
