// @ts-check
/**
 * 支付宝开放平台网关客户端（AI按量付费 precreate / verify / trade.query）。
 * 零第三方依赖：Node 原生 https/fetch + node:crypto。
 *
 * 协议依据（官方文档，2026-12-02 实测核对）：
 * - 公共参数放外层，业务参数放 biz_content；version=1.0；sign_type=RSA2。
 * - 请求签名：全部参数（除 sign 外、空值除外）按 key 升序拼成 k=v&k=v，RSA-SHA256 签名。
 * - 响应验签：对原始响应体中 `<method>_response` 节点的原始 JSON 文本验签
 *   （必须用原始子串，不能用重新序列化的 JSON）。
 * - precreate 成功返回 code=10000 + amt_pre_pay_id；HTTP 402 是商家服务端返回给
 *   调用方的协议信号，不是网关返回值（网关本身返回 HTTP 200 + code 10000）。
 * - verify 必须同时满足：code=10000、active=true、out_trade_no 与本地订单一致、
 *   amount 与订单金额一致（精确到分），且响应签名通过。
 */
import { createSign, createVerify, createPrivateKey, createPublicKey, constants } from 'node:crypto';
import { AlipayError } from './errors.js';

const GATEWAY_TIMEOUT_MS = 15000;

/**
 * 修复 systemd 损坏的 PEM。
 * systemd EnvironmentFile 会剥掉未加引号值里的反斜杠：env 里 `\n` 转义存的 PEM，
 * 到进程手里变成字母 n（`-----BEGIN PRIVATE KEY-----nMIIE...n-----END PRIVATE KEY-----`）。
 * 原 PEM 体是 64 字符一行，分隔符 n 恰好落在每 65 个字符的第 65 位上，可精确还原；
 * 还原后用 crypto 校验可解析才采用，否则返回 null。
 * @param {string} v
 * @param {'private'|'public'} kind
 * @returns {string|null}
 */
export function repairMangledPem(v, kind) {
  const label = kind === 'private' ? 'PRIVATE KEY' : 'PUBLIC KEY';
  const header = `-----BEGIN ${label}-----`;
  const footer = `-----END ${label}-----`;
  if (!v.startsWith(header) || !v.endsWith(footer)) return null;
  const middle = v.slice(header.length, v.length - footer.length);
  if (!middle.startsWith('n') || !middle.endsWith('n')) return null;
  const mid = middle.slice(1, -1);
  let body = '';
  let sinceSep = 0;
  for (let i = 0; i < mid.length; i += 1) {
    const ch = mid[i];
    if (sinceSep === 64) {
      if (ch !== 'n') return null;
      sinceSep = 0;
      continue;
    }
    body += ch;
    sinceSep += 1;
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) return null;
  const pem = `${header}\n${body.match(/.{1,64}/g)?.join('\n') ?? body}\n${footer}`;
  try {
    if (kind === 'private') createPrivateKey({ key: pem, format: 'pem' });
    else createPublicKey({ key: pem, format: 'pem' });
  } catch {
    return null;
  }
  return pem;
}

/**
 * env 文件里 PEM 推荐存裸 base64 单行（systemd 会吃掉 \n 转义，见 repairMangledPem）。
 * 此处兼容：真实换行 PEM、\n 转义 PEM、裸 base64、systemd 损坏形态。
 * 裸 base64 的私钥可能是 PKCS#1（openssl genrsa 默认格式）或 PKCS#8（openssl genpkey），
 * 两者 DER 无法从标签区分：先按 PKCS#8（"PRIVATE KEY"）解析，失败则按 PKCS#1
 * （"RSA PRIVATE KEY"）重试；公钥只有一种格式，不重试。
 * @param {string} value
 * @param {'private'|'public'} kind
 * @returns {string} 归一化后的 PEM，空字符串表示未配置
 */
export function normalizePem(value, kind) {
  const v = String(value || '').replace(/\\n/g, '\n').trim();
  if (!v || v.startsWith('PLACEHOLDER_')) return '';
  if (v.includes('BEGIN')) {
    if (v.includes('\n')) return v;
    const repaired = repairMangledPem(v, kind);
    if (repaired) return repaired;
    throw new Error(`invalid ${kind} key: PEM is mangled (systemd stripped backslashes); store it as bare base64`);
  }
  const label = kind === 'private' ? 'PRIVATE KEY' : 'PUBLIC KEY';
  const body = v.replace(/\s+/g, '');
  const wrapped = body.match(/.{1,64}/g)?.join('\n') ?? body;
  const pem = `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----`;
  // 校验可解析：PKCS#1 私钥用 "PRIVATE KEY" 标签包起来会在签名时报
  // ERR_OSSL_UNSUPPORTED（2026-12-06 T10 实测），启动时就地发现并改用 PKCS#1 标签。
  try {
    if (kind === 'private') createPrivateKey({ key: pem, format: 'pem' });
    else createPublicKey({ key: pem, format: 'pem' });
    return pem;
  } catch {
    if (kind !== 'private') {
      throw new Error(`invalid ${kind} key: bare base64 value does not parse as a PEM key`);
    }
    const pem1 = `-----BEGIN RSA PRIVATE KEY-----\n${wrapped}\n-----END RSA PRIVATE KEY-----`;
    try {
      createPrivateKey({ key: pem1, format: 'pem' });
      return pem1;
    } catch {
      throw new Error(
        `invalid ${kind} key: bare base64 value parses as neither PKCS#8 nor PKCS#1; check the stored key`,
      );
    }
  }
}

/** 支付宝时间戳 yyyy-MM-dd HH:mm:ss（东八区）。 */
export function alipayTimestamp(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (/** @type {string} */ t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

/** pay_before：ISO8601 带时区，如 2026-12-02T18:30:00+08:00。 */
export function payBeforeIso(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const get = (/** @type {string} */ t) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}+08:00`;
}

/**
 * 构造签名字符串：除 sign 外、空值除外，按 key 升序拼 k=v。
 * @param {Record<string, string>} params
 * @returns {string}
 */
export function buildSignContent(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&');
}

/** RSA2（RSA-SHA256）签名，返回 base64。 */
export function rsa2Sign(content, privateKeyPem) {
  const signer = createSign('RSA-SHA256');
  signer.update(content, 'utf8');
  return signer.sign({ key: privateKeyPem, padding: constants.RSA_PKCS1_PADDING }, 'base64');
}

/** RSA2 验签。 */
export function rsa2Verify(content, signatureBase64, publicKeyPem) {
  const verifier = createVerify('RSA-SHA256');
  verifier.update(content, 'utf8');
  return verifier.verify(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(signatureBase64, 'base64'),
  );
}

/**
 * 从原始响应体中截取 `<method>_response`（或 `error_response`）节点的原始 JSON 子串。
 * 必须用原始子串验签，重新序列化会改变键序/空白导致验签失败。
 * @param {string} rawBody
 * @param {string} method 如 alipay.aipay.agent.payment.precreate
 * @returns {string|null}
 */
export function extractSignedNode(rawBody, method) {
  const candidates = [`"${method.replace(/\./g, '_')}_response"`, '"error_response"'];
  for (const key of candidates) {
    const idx = rawBody.indexOf(key);
    if (idx < 0) continue;
    const colon = rawBody.indexOf(':', idx + key.length);
    if (colon < 0) continue;
    let i = colon + 1;
    while (i < rawBody.length && /\s/.test(rawBody[i])) i += 1;
    if (rawBody[i] !== '{') continue;
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (; i < rawBody.length; i += 1) {
      const ch = rawBody[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return rawBody.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * 调用支付宝网关接口。
 * @param {{
 *   gateway: string, appId: string, privateKeyPem: string,
 *   alipayPublicKeyPem?: string, method: string,
 *   bizContent: Record<string, unknown>,
 *   fetchImpl?: typeof fetch, timeoutMs?: number,
 * }} opts
 * @returns {Promise<{ node: Record<string, any>, signatureVerified: boolean }>}
 * @throws {AlipayError} 网关/业务失败
 */
export async function callAlipayApi(opts) {
  const {
    gateway,
    appId,
    privateKeyPem,
    alipayPublicKeyPem = '',
    method,
    bizContent,
    fetchImpl = fetch,
    timeoutMs = GATEWAY_TIMEOUT_MS,
  } = opts;
  if (!appId || !privateKeyPem) {
    throw new AlipayError('NOT_CONFIGURED', '支付宝应用凭证未配置');
  }
  /** @type {Record<string, string>} */
  const params = {
    app_id: appId,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: alipayTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify(bizContent),
  };
  params.sign = rsa2Sign(buildSignContent(params), privateKeyPem);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(gateway, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: new URLSearchParams(params).toString(),
      signal: ctrl.signal,
    });
  } catch (/** @type {any} */ err) {
    throw new AlipayError(
      'GATEWAY_UNREACHABLE',
      '支付宝网关无法连接',
      { retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }
  const raw = await res.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new AlipayError('BAD_GATEWAY_RESPONSE', '支付宝网关返回了非 JSON 响应');
  }
  const nodeKey = `${method.replace(/\./g, '_')}_response`;
  const node = json[nodeKey] ?? json.error_response ?? null;
  if (!node || typeof node !== 'object') {
    throw new AlipayError('BAD_GATEWAY_RESPONSE', '支付宝网关返回缺少业务节点');
  }
  // 响应验签（公钥已配置时强制；未配置时标记未验签，调用方决定是否放行——
  // 生产网关（openapi.alipay.com）下无公钥一律拒绝，见调用方）。
  let signatureVerified = false;
  if (alipayPublicKeyPem) {
    const nodeText = extractSignedNode(raw, method);
    const sign = typeof json.sign === 'string' ? json.sign : '';
    if (!nodeText || !sign || !rsa2Verify(nodeText, sign, alipayPublicKeyPem)) {
      throw new AlipayError('SIGN_VERIFY_FAILED', '支付宝响应验签失败');
    }
    signatureVerified = true;
  }
  if (node.code !== '10000') {
    throw new AlipayError('ALIPAY_BIZ_ERROR', node.msg || '支付宝业务失败', {
      subCode: node.sub_code ?? null,
      subMsg: node.sub_msg ?? null,
      retryable: node.sub_code === 'SYSTEM_ERROR',
    });
  }
  return { node, signatureVerified };
}
