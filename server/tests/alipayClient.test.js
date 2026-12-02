// @ts-check
/**
 * alipayClient 单元测试（node:test；mock 网关，不联网）。
 * 运行：node --experimental-sqlite --test server/tests/
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  buildSignContent,
  rsa2Sign,
  rsa2Verify,
  extractSignedNode,
  callAlipayApi,
  normalizePem,
} from '../src/pay/alipayClient.js';
import { AlipayError } from '../src/pay/errors.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIV_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();

/** 构造一个带有效签名的原始网关响应体。 */
function signedBody(method, node, signerKey = PRIV_PEM) {
  const nodeKey = `${method.replace(/\./g, '_')}_response`;
  const nodeText = JSON.stringify(node);
  const sign = rsa2Sign(nodeText, signerKey);
  return JSON.stringify({ [nodeKey]: node, sign });
}

describe('normalizePem', () => {
  it('占位值返回空串', () => {
    assert.equal(normalizePem('PLACEHOLDER_ALIPAY_APP_PRIVATE_KEY', 'private'), '');
    assert.equal(normalizePem('', 'public'), '');
  });
  it('\\n 转义还原为真实换行', () => {
    const escaped = PRIV_PEM.replace(/\n/g, '\\n');
    assert.equal(normalizePem(escaped, 'private'), PRIV_PEM.trim());
  });
  it('裸 base64 包成 PEM', () => {
    const bare = PUB_PEM.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    const pem = normalizePem(bare, 'public');
    assert.ok(pem.startsWith('-----BEGIN PUBLIC KEY-----'));
    assert.ok(rsa2Verify('x', rsa2Sign('x', PRIV_PEM), pem));
  });
  it('systemd 损坏形态（\\n 被吃成 n）可精确还原', () => {
    // 模拟 systemd EnvironmentFile：\n 转义被剥成字母 n
    const mangled = PRIV_PEM.trim().replace(/\n/g, 'n');
    assert.equal(normalizePem(mangled, 'private'), PRIV_PEM.trim());
    const mangledPub = PUB_PEM.trim().replace(/\n/g, 'n');
    assert.equal(normalizePem(mangledPub, 'public'), PUB_PEM.trim());
  });
  it('损坏到无法还原时抛明确错误', () => {
    const mangled = PRIV_PEM.trim().replace(/\n/g, 'n');
    // 破坏第一行分隔符 n（头 27 字符 + 体首行 64 字符后的分隔位）
    const broken = mangled.slice(0, 92) + 'X' + mangled.slice(93);
    assert.throws(() => normalizePem(broken, 'private'), /mangled/);
  });
});

describe('buildSignContent / rsa2Sign / rsa2Verify', () => {
  it('按 key 升序、排除 sign 与空值', () => {
    const s = buildSignContent({ b: '2', a: '1', sign: 'x', empty: '', z: '3' });
    assert.equal(s, 'a=1&b=2&z=3');
  });
  it('签名验签往返通过，篡改后失败', () => {
    const content = 'amount=2.90&app_id=9021000173649916&method=alipay.aipay.agent.payment.precreate';
    const sig = rsa2Sign(content, PRIV_PEM);
    assert.equal(rsa2Verify(content, sig, PUB_PEM), true);
    assert.equal(rsa2Verify(content + 'x', sig, PUB_PEM), false);
  });
});

describe('extractSignedNode', () => {
  it('截取原始子串（含嵌套对象与字符串内大括号）', () => {
    const raw = '{"alipay_aipay_agent_payment_precreate_response":{"code":"10000","amt_pre_pay_id":"amt_1","memo":"a}b{","nested":{"x":1}},"sign":"abc"}';
    const node = extractSignedNode(raw, 'alipay.aipay.agent.payment.precreate');
    assert.equal(node, '{"code":"10000","amt_pre_pay_id":"amt_1","memo":"a}b{","nested":{"x":1}}');
    // 用该子串验签必须通过（重新序列化会改变键序，这里只验证截取正确性）
    assert.equal(JSON.parse(node).amt_pre_pay_id, 'amt_1');
  });
  it('找不到节点返回 null', () => {
    assert.equal(extractSignedNode('{"foo":1}', 'alipay.aipay.agent.payment.precreate'), null);
  });
});

describe('callAlipayApi（mock fetch）', () => {
  const base = {
    gateway: 'https://openapi-sandbox.dl.alipaydev.com/gateway.do',
    appId: '9021000173649916',
    privateKeyPem: PRIV_PEM,
    alipayPublicKeyPem: PUB_PEM,
    method: 'alipay.aipay.agent.payment.precreate',
    bizContent: { out_trade_no: 'BW20261202000000000001', service_id: 'API_1', amount: '2.90' },
  };

  it('成功：返回节点 + 验签通过', async () => {
    const raw = signedBody(base.method, { code: '10000', msg: 'Success', amt_pre_pay_id: 'amt_pre_pay_x' });
    const fetchImpl = async () => new Response(raw, { status: 200 });
    const { node, signatureVerified } = await callAlipayApi({ ...base, fetchImpl });
    assert.equal(node.amt_pre_pay_id, 'amt_pre_pay_x');
    assert.equal(signatureVerified, true);
  });

  it('业务失败：抛 AlipayError，带 sub_code', async () => {
    const raw = signedBody(base.method, { code: '40004', msg: 'Business Failed', sub_code: 'SYSTEM_ERROR', sub_msg: '系统繁忙' });
    const fetchImpl = async () => new Response(raw, { status: 200 });
    await assert.rejects(
      callAlipayApi({ ...base, fetchImpl }),
      (err) => err instanceof AlipayError && err.code === 'ALIPAY_BIZ_ERROR' && err.subCode === 'SYSTEM_ERROR' && err.retryable === true,
    );
  });

  it('响应签名不对：抛 SIGN_VERIFY_FAILED', async () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const otherPriv = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const raw = signedBody(base.method, { code: '10000', amt_pre_pay_id: 'amt_1' }, otherPriv);
    const fetchImpl = async () => new Response(raw, { status: 200 });
    await assert.rejects(
      callAlipayApi({ ...base, fetchImpl }),
      (err) => err instanceof AlipayError && err.code === 'SIGN_VERIFY_FAILED',
    );
  });

  it('未配支付宝公钥：跳过验签（signatureVerified=false），仍返回节点', async () => {
    const raw = signedBody(base.method, { code: '10000', amt_pre_pay_id: 'amt_1' });
    const fetchImpl = async () => new Response(raw, { status: 200 });
    const { node, signatureVerified } = await callAlipayApi({ ...base, alipayPublicKeyPem: '', fetchImpl });
    assert.equal(node.amt_pre_pay_id, 'amt_1');
    assert.equal(signatureVerified, false);
  });

  it('网关不可达：抛 GATEWAY_UNREACHABLE（retryable）', async () => {
    const fetchImpl = async () => {
      throw new Error('network down');
    };
    await assert.rejects(
      callAlipayApi({ ...base, fetchImpl }),
      (err) => err instanceof AlipayError && err.code === 'GATEWAY_UNREACHABLE' && err.retryable === true,
    );
  });

  it('非 JSON 响应：抛 BAD_GATEWAY_RESPONSE', async () => {
    const fetchImpl = async () => new Response('<html>err</html>', { status: 500 });
    await assert.rejects(
      callAlipayApi({ ...base, fetchImpl }),
      (err) => err instanceof AlipayError && err.code === 'BAD_GATEWAY_RESPONSE',
    );
  });
});
