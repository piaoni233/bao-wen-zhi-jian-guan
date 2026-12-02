// @ts-check
/**
 * 后端配置（T7 骨架）。
 * 所有密钥只从环境变量读取；/etc/baowen/env 由 systemd EnvironmentFile 注入。
 * 没有真实密钥时对应子系统保持未配置状态，接口返回 503，绝不伪造成功响应。
 */

/** 占位值前缀：以此外缀开头的值一律视为“未配置”。 */
export const PLACEHOLDER_PREFIX = 'PLACEHOLDER_';

/**
 * @param {string} name
 * @param {string} [fallback='']
 * @returns {string}
 */
function env(name, fallback = '') {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isConfigured(value) {
  return Boolean(value) && !value.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * PEM 推荐存裸 base64 单行（无头尾、无反斜杠）：systemd EnvironmentFile 会剥掉
 * 未加引号值里的反斜杠，\n 转义存进 env 到进程手里会被吃成字母 n（见
 * alipayClient.js repairMangledPem）。\n 转义与真实换行 PEM 也兼容（后者只在
 * 本地直传环境变量时有效，写进 env 文件会被 systemd 截断）。
 * @param {string} value
 * @returns {string}
 */
export function decodePemValue(value) {
  return String(value || '').replace(/\\n/g, '\n');
}

export const config = Object.freeze({
  host: env('HOST', '127.0.0.1'),
  port: Number(env('PORT', '8082')),
  dataDir: env('DATA_DIR', '/var/lib/baowen'),
  deviceHmacSecret: env('DEVICE_HMAC_SECRET', 'PLACEHOLDER_DEVICE_HMAC_SECRET'),
  corsOrigins: env(
    'CORS_ORIGINS',
    'https://ymyh233.me,http://localhost:5173,http://127.0.0.1:5173',
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  tokenDailyLimit: Number(env('TOKEN_DAILY_LIMIT', '300000')),
  // 支付宝 AI 按量付费（T8 接入；T7 仅留占位）
  alipayAppId: env('ALIPAY_APP_ID', 'PLACEHOLDER_ALIPAY_APP_ID'),
  alipayGateway: env('ALIPAY_GATEWAY', 'https://openapi-sandbox.dl.alipaydev.com/gateway.do'),
  // 单 service_id 占位已废弃：3 个 service_id 的映射在 orderService.js（04 §4.3），此处保留字段仅为兼容
  alipayServiceId: env('ALIPAY_SERVICE_ID', 'PLACEHOLDER_ALIPAY_SERVICE_ID'),
  alipayAppPrivateKey: decodePemValue(env('ALIPAY_APP_PRIVATE_KEY', 'PLACEHOLDER_ALIPAY_APP_PRIVATE_KEY')),
  alipayPublicKey: decodePemValue(env('ALIPAY_PUBLIC_KEY', 'PLACEHOLDER_ALIPAY_PUBLIC_KEY')),
  // AI 通道（T9 接入；T7 仅留占位）
  aiPrimaryBaseUrl: env('AI_PRIMARY_BASE_URL', 'https://elysia.h-e.top/v1'),
  aiPrimaryApiKey: env('AI_PRIMARY_API_KEY', 'PLACEHOLDER_AI_PRIMARY_API_KEY'),
  aiPrimaryModel: env('AI_PRIMARY_MODEL', 'PLACEHOLDER_AI_PRIMARY_MODEL'),
  aiFallbackBaseUrl: env('AI_FALLBACK_BASE_URL', 'https://api.agnes-ai.cn/v1'),
  aiFallbackApiKey: env('AI_FALLBACK_API_KEY', 'PLACEHOLDER_AI_FALLBACK_API_KEY'),
  aiFallbackModel: env('AI_FALLBACK_MODEL', 'PLACEHOLDER_AI_FALLBACK_MODEL'),
});

/** @returns {{ ai: boolean, alipay: boolean, alipayResponseVerify: boolean, deviceHmac: boolean }} */
export function subsystemStatus() {
  return {
    ai: isConfigured(config.aiPrimaryApiKey),
    // alipay 可用 = appId + 应用私钥已配（service_id 映射在代码内，不依赖 env）
    alipay:
      isConfigured(config.alipayAppId) &&
      isConfigured(config.alipayAppPrivateKey),
    // 响应验签可用 = 支付宝公钥已配；未配时 verify/sync 在沙箱降级放行（记审计）、生产拒绝
    alipayResponseVerify: isConfigured(config.alipayPublicKey),
    deviceHmac: isConfigured(config.deviceHmacSecret),
  };
}
