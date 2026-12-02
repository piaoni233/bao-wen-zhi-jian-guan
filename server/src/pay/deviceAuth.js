// @ts-check
/**
 * 设备身份 Token（T6 前端约定：POST /api/device/token 换取，HMAC，有效期 24 小时）。
 * Token 格式：`<deviceId>.<expiresAtMs>.<base64url(HMAC-SHA256(deviceId.expiresAtMs))>`。
 * deviceId 为 UUID v4（不含点号），可安全按点号切分。
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpError } from './errors.js';

export const DEVICE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** 续期提前量（前端约定：过期前 60 秒即视为过期）。 */
export const TOKEN_RENEW_SKEW_MS = 60 * 1000;

export const DEVICE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** @param {string} deviceId @returns {boolean} */
export function isValidDeviceId(deviceId) {
  return typeof deviceId === 'string' && DEVICE_ID_RE.test(deviceId.trim());
}

/**
 * 签发设备 Token。
 * @param {string} deviceId
 * @param {string} secret HMAC 密钥（/etc/baowen/env 的 DEVICE_HMAC_SECRET）
 * @param {number} [nowMs=Date.now()]
 * @returns {{ deviceToken: string, expiresAt: string }}
 */
export function issueDeviceToken(deviceId, secret, nowMs = Date.now()) {
  const exp = nowMs + DEVICE_TOKEN_TTL_MS;
  const payload = `${deviceId}.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return { deviceToken: `${payload}.${sig}`, expiresAt: new Date(exp).toISOString() };
}

/**
 * 校验设备 Token。
 * @param {string} token
 * @param {string} secret
 * @param {number} [nowMs=Date.now()]
 * @returns {string|null} 通过返回 deviceId，否则 null
 */
export function verifyDeviceToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [deviceId, expStr, sig] = parts;
  if (!isValidDeviceId(deviceId)) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowMs + TOKEN_RENEW_SKEW_MS) return null;
  const expected = createHmac('sha256', secret).update(`${deviceId}.${exp}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  try {
    return timingSafeEqual(a, b) ? deviceId : null;
  } catch {
    return null;
  }
}

/**
 * 从请求头取设备身份。
 * - HMAC 密钥已配置时：必须带有效 X-Device-Token，且 token 内 deviceId 须等于 X-Device-Id。
 * - 密钥未配置时（占位）：仅校验 X-Device-Id 格式（开发态，入口会记警告）。
 * @param {import('node:http').IncomingMessage} req
 * @param {string} hmacSecret
 * @returns {string} deviceId
 * @throws {HttpError} 400/401
 */
export function authenticateDevice(req, hmacSecret) {
  const deviceId = req.headers['x-device-id'];
  if (!isValidDeviceId(deviceId)) {
    throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
  }
  const id = deviceId.trim();
  if (!hmacSecret) return id; // 未配置密钥的开发态：只认格式
  const token = req.headers['x-device-token'];
  if (typeof token !== 'string' || verifyDeviceToken(token, hmacSecret) !== id) {
    throw new HttpError(401, 'DEVICE_UNAUTHORIZED', '设备凭证无效或已过期，请重新获取', false);
  }
  return id;
}
