// @ts-check
/**
 * 爆文质检官薄后端入口（T7 骨架）。
 * 零第三方依赖：Node 原生 http + node:sqlite。
 * - GET /health 与 /api/health：健康检查（T7 验收项）。
 * - /api/device/token、/api/orders、/api/entitlements、/api/codes/redeem、
 *   /api/ai/rewrite、/api/alipay/notify：T8/T9 实现，本骨架返回 503 NOT_CONFIGURED。
 * - 异常统一脱敏为内部错误码，不透传上游响应与堆栈。
 */
import { createServer } from 'node:http';
import { config, subsystemStatus } from './config.js';
import { openDatabase, audit } from './db.js';

const VERSION = '0.1.0-t7-skeleton';
const MAX_BODY_BYTES = 64 * 1024;

/** @type {import('node:sqlite').DatabaseSync} */
let db;
try {
  db = openDatabase(config.dataDir);
} catch (/** @type {any} */ err) {
  console.error(JSON.stringify({ level: 'error', event: 'db_open_failed' }));
  process.exit(1);
}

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

const NOT_CONFIGURED = Object.freeze({
  code: 'NOT_CONFIGURED',
  message: '后端骨架部署中，该接口尚未启用',
  retryable: false,
});

/** T8/T9 才实现的接口：骨架阶段一律 503，不伪造成功响应。 */
const STUB_ROUTES = new Set([
  'POST /api/device/token',
  'POST /api/orders',
  'GET /api/orders',
  'POST /api/alipay/notify',
  'GET /api/entitlements',
  'POST /api/codes/redeem',
  'POST /api/ai/rewrite',
]);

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
    const routeKey = `${method} ${path.startsWith('/api/orders/') ? '/api/orders' : path}`;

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

    if (STUB_ROUTES.has(routeKey)) {
      // 读掉请求体，避免客户端挂起；内容直接丢弃。
      try {
        await readBody(req);
      } catch {
        /* 忽略：骨架阶段只返回 503 */
      }
      sendJson(res, 503, NOT_CONFIGURED);
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: '接口不存在', retryable: false });
  } catch (/** @type {any} */ err) {
    console.error(JSON.stringify({ level: 'error', event: 'request_failed' }));
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'UNKNOWN_ERROR', message: '请求失败，请稍后重试', retryable: true });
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
