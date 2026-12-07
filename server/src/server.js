// @ts-check
/**
 * 爆文质检官薄后端入口（T9：发码、权益与 AI 改写代理接口）。
 * 零第三方依赖：Node 原生 http + node:sqlite。
 * - GET /health 与 /api/health：健康检查。
 * - POST /api/device/token：签发 HMAC 设备 Token（24h）。
 * - POST /api/orders：建单 + precreate（402 + AmtPrePayId）。
 * - POST /api/orders/:orderNo/verify：Payment-Proof 核销 + 幂等履约。
 * - GET /api/orders/:orderNo：查单；sync=true 时调 alipay.trade.query 兜底。
 * - GET /api/entitlements：查询设备权益快照（query contentHash 可选）。
 * - POST /api/codes/redeem：兑换码核销（同一 SQLite 事务内标已用 + 累加余量）。
 * - POST /api/ai/rewrite：付费改写代理（权益预扣/退还 + 设备并发锁 + 核验重试 + 日 Token 熔断）。
 * - POST /api/alipay/notify：本流程无异步回调，不实现（404）。
 * - 异常统一脱敏为内部错误码，不透传上游响应与堆栈。
 */
import { createServer } from 'node:http';
import { config, isConfigured, subsystemStatus } from './config.js';
import { openDatabase, audit } from './db.js';
import { HttpError } from './pay/errors.js';
import { normalizePem } from './pay/alipayClient.js';
import { createGateway, createOrder, getOrder } from './pay/orderService.js';
import { verifyOrder } from './pay/verifyHandler.js';
import { authenticateDevice, issueDeviceToken, isValidDeviceId } from './pay/deviceAuth.js';
import { redeemCode } from './pay/codeService.js';
import { getEntitlementSnapshot } from './entitlement/service.js';
import { handleRewrite } from './ai/rewriteHandler.js';
import { handleAgentRewrite } from './ai/agentRewrite.js';

const VERSION = '0.3.0-t9';
const MAX_BODY_BYTES = 64 * 1024;

/** @type {import('node:sqlite').DatabaseSync} */
let db;
try {
  db = openDatabase(config.dataDir);
} catch (/** @type {any} */ err) {
  console.error(JSON.stringify({ level: 'error', event: 'db_open_failed' }));
  process.exit(1);
}

const hmacSecret = isConfigured(config.deviceHmacSecret) ? config.deviceHmacSecret : '';
if (!hmacSecret) {
  console.error(JSON.stringify({ level: 'warn', event: 'device_hmac_unconfigured' }));
}

/**
 * 归一化 PEM，失败时记错并视作未配置（支付子系统降级为 503，不拖垮整服务）。
 * @param {string} value
 * @param {'private'|'public'} kind
 */
function safeNormalizePem(value, kind) {
  try {
    return normalizePem(value, kind);
  } catch (/** @type {any} */ err) {
    console.error(JSON.stringify({ level: 'error', event: 'alipay_key_invalid', kind, message: err.message }));
    return '';
  }
}

const gateway = createGateway({
  gateway: config.alipayGateway,
  appId: isConfigured(config.alipayAppId) ? config.alipayAppId : '',
  privateKeyPem: safeNormalizePem(config.alipayAppPrivateKey, 'private'),
  alipayPublicKeyPem: safeNormalizePem(config.alipayPublicKey, 'public'),
  isProduction:
    /openapi\.alipay\.com/.test(config.alipayGateway) && !config.alipayGateway.includes('sandbox'),
});

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && config.corsOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, X-Device-Id, X-Device-Token',
  );
  res.setHeader('Access-Control-Max-Age', '86400');
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * 读 JSON 请求体（空体返回 {}；非法 JSON 抛 400）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, any>>}
 */
async function readJsonBody(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', '请求体不是合法 JSON', false);
  }
}

const NOT_CONFIGURED = Object.freeze({
  code: 'NOT_CONFIGURED',
  message: '该接口尚未启用',
  retryable: false,
});

/**
 * Agent 协议 402 响应：HTTP 402 + amtPaymentLink 响应头（官方协议信号），
 * body 用 JSON 说明需要支付（orderNo / skuId / 金额 / amtPrePayId / 过期时间）。
 * @param {import('node:http').ServerResponse} res
 * @param {{ orderNo: string, skuId: string, amountFen: number, amtPrePayId: string, expireAt: number }} result
 */
function sendAgent402(res, result) {
  const payload = JSON.stringify({
    code: 'PAYMENT_REQUIRED',
    message: '本次改写需要支付，请完成支付宝支付后携带 Payment-Proof 重试，无需重复下单',
    retryable: true,
    orderNo: result.orderNo,
    skuId: result.skuId,
    amountFen: result.amountFen,
    amtPrePayId: result.amtPrePayId,
    expireAt: result.expireAt,
  });
  res.writeHead(402, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    amtPaymentLink: result.amtPrePayId,
  });
  res.end(payload);
}

const server = createServer(async (req, res) => {
  try {
    applyCors(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method || 'GET';
    const segments = path.split('/').filter(Boolean);

    if ((path === '/health' || path === '/api/health') && method === 'GET') {
      const dbOk = (() => {
        try {
          db.prepare('SELECT 1 AS ok').get();
          return true;
        } catch {
          return false;
        }
      })();
      sendJson(res, dbOk ? 200 : 503, {
        status: dbOk ? 'ok' : 'degraded',
        version: VERSION,
        db: dbOk ? 'ok' : 'unavailable',
        subsystems: subsystemStatus(),
      });
      return;
    }

    // POST /api/device/token：签发 HMAC 设备 Token（无需鉴权；deviceId 格式校验）
    if (method === 'POST' && path === '/api/device/token') {
      const body = await readJsonBody(req);
      if (!hmacSecret) {
        sendJson(res, 503, NOT_CONFIGURED);
        return;
      }
      if (!isValidDeviceId(body.deviceId)) {
        throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
      }
      sendJson(res, 200, issueDeviceToken(body.deviceId.trim(), hmacSecret));
      return;
    }

    // POST /api/orders：建单 + precreate
    if (method === 'POST' && path === '/api/orders') {
      const deviceId = authenticateDevice(req, hmacSecret);
      const body = await readJsonBody(req);
      const result = await createOrder(db, gateway, {
        deviceId,
        skuId: body.skuId,
        contentHash: body.contentHash ?? null,
        clientRequestId: body.clientRequestId ?? null,
      });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/orders/:orderNo/verify：Payment-Proof 核销 + 履约
    if (method === 'POST' && segments.length === 4 && segments[0] === 'api' && segments[1] === 'orders' && segments[3] === 'verify') {
      const deviceId = authenticateDevice(req, hmacSecret);
      const body = await readJsonBody(req);
      const result = await verifyOrder(db, gateway, {
        orderNo: decodeURIComponent(segments[2]),
        deviceId,
        paymentProof: body.paymentProof,
        tradeNo: body.tradeNo ?? null,
        clientSession: body.clientSession ?? null,
      });
      sendJson(res, 200, result);
      return;
    }

    // GET /api/orders/:orderNo：查单；sync=true 调支付宝主动查单
    if (method === 'GET' && segments.length === 3 && segments[0] === 'api' && segments[1] === 'orders') {
      const deviceId = authenticateDevice(req, hmacSecret);
      const result = await getOrder(db, gateway, {
        orderNo: decodeURIComponent(segments[2]),
        deviceId,
        sync: url.searchParams.get('sync') === 'true',
      });
      sendJson(res, 200, result);
      return;
    }

    // GET /api/entitlements：查询设备权益快照（query contentHash 可选）
    if (method === 'GET' && path === '/api/entitlements') {
      const deviceId = authenticateDevice(req, hmacSecret);
      const contentHash = url.searchParams.get('contentHash') || undefined;
      const result = getEntitlementSnapshot(db, deviceId, contentHash);
      sendJson(res, 200, result);
      return;
    }

    // POST /api/codes/redeem：兑换码核销
    if (method === 'POST' && path === '/api/codes/redeem') {
      const deviceId = authenticateDevice(req, hmacSecret);
      const body = await readJsonBody(req);
      const result = redeemCode(db, { deviceId, code: body.code });
      sendJson(res, 200, result);
      return;
    }

    // POST /api/ai/rewrite：付费改写代理。
    // 分流（Path A，Agent 侧 402 协议）：
    // - 带 X-Device-Token → 浏览器流程（不变：HMAC 鉴权 + handleRewrite）。
    // - 不带 X-Device-Token → Agent 协议（agentRewrite.js）：首调无权益返回
    //   HTTP 402 + amtPaymentLink 响应头；带 Payment-Proof 的重试走 verify 核销后
    //   异步改写：后台生成中返回 HTTP 202 + PROCESSING（dsh/CLI 约 20 秒后用同一
    //   凭证重试同一单），完成后重试返回 200 改写结果。
    //   注意：只按“是否带 Token”分流，不按 UA/Origin 判断，避免误伤。
    if (method === 'POST' && path === '/api/ai/rewrite') {
      const body = await readJsonBody(req);
      if (typeof req.headers['x-device-token'] === 'string') {
        const deviceId = authenticateDevice(req, hmacSecret);
        const result = await handleRewrite(db, {
          deviceId,
          platform: body.platform,
          contentHash: body.contentHash,
          sanitizedPayload: body.sanitizedPayload,
        });
        sendJson(res, 200, result);
        return;
      }
      const paymentProof =
        typeof req.headers['payment-proof'] === 'string'
          ? req.headers['payment-proof']
          : typeof body.paymentProof === 'string'
            ? body.paymentProof
            : null;
      const rawDeviceId = req.headers['x-device-id'] ?? body.deviceId ?? null;
      if (!isValidDeviceId(rawDeviceId)) {
        throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
      }
      const result = await handleAgentRewrite(db, gateway, {
        deviceId: rawDeviceId.trim(),
        paymentProof,
        tradeNo: body.tradeNo ?? null,
        clientSession: body.clientSession ?? null,
        orderNo: body.orderNo ?? null,
        platform: body.platform,
        contentHash: body.contentHash,
        sanitizedPayload: body.sanitizedPayload,
      });
      if (result.kind === 'payment_required') {
        sendAgent402(res, result);
        return;
      }
      if (result.kind === 'processing') {
        // 异步改写进行中：HTTP 202 + PROCESSING，不等待 AI；调用方约 20 秒后
        // 用同一 Payment-Proof、同一 deviceId、同一 body 重试同一单。
        sendJson(res, 202, {
          code: 'PROCESSING',
          message: 'AI 正在生成改写，请稍后重试',
          orderNo: result.orderNo,
          retryAfterSeconds: result.retryAfterSeconds,
        });
        return;
      }
      sendJson(res, 200, result.rewrite);
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: '接口不存在', retryable: false });
  } catch (/** @type {any} */ err) {
    // 只记错误码与截断后的消息（不记上游响应体与堆栈，防密钥/原文泄漏到日志）。
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'request_failed',
        code: err?.code ?? err?.name ?? 'unknown',
        message: String(err?.message ?? '').slice(0, 200),
      }),
    );
    if (!res.headersSent) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { code: err.code, message: err.message, retryable: err.retryable });
      } else {
        sendJson(res, 500, { code: 'UNKNOWN_ERROR', message: '请求失败，请稍后重试', retryable: true });
      }
    }
  }
});

server.on('error', (err) => {
  console.error(JSON.stringify({ level: 'error', event: 'server_error' }));
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      level: 'info',
      event: 'listening',
      host: config.host,
      port: config.port,
      version: VERSION,
    }),
  );
  try {
    audit(db, 'server_started', null, null, JSON.stringify({ version: VERSION }));
  } catch {
    /* 审计写失败不阻塞启动 */
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      try {
        db.close();
      } catch {
        /* 忽略 */
      }
      process.exit(0);
    });
  });
}
