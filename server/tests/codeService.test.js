// @ts-check
/**
 * codeService 单元测试（node:test；临时 SQLite + mock 支付宝网关，不联网）。
 * 覆盖：次卡下单→核销发码→兑换→余量+N 全流程、05 §5.3 校验顺序、重复兑换 409、
 * trial_v1 每设备限领 1 次 409、审计日志只记前 4 位掩码。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { generateCode, normalizeCode } from '../src/pay/codeIssuer.js';
import { redeemCode, createTrialCode, maskCodePrefix } from '../src/pay/codeService.js';
import { getEntitlementSnapshot } from '../src/entitlement/service.js';
import { createOrder } from '../src/pay/orderService.js';
import { verifyOrder } from '../src/pay/verifyHandler.js';
import { HttpError } from '../src/pay/errors.js';

const DEVICE_A = '11111111-2222-4333-8444-555555555555';
const DEVICE_B = '22222222-3333-4444-8555-666666666666';
const TRADE_NO = '20261202000000000000000000000099';

/** @param {string} tradeNo */
function makeProof(tradeNo) {
  const obj = {
    protocol: { payment_proof: 'a'.repeat(64), trade_no: tradeNo },
    method: { client_session: 'sess-t9' },
  };
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

describe('codeService', () => {
  /** @type {any} */ let db;
  /** @type {string} */ let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bw-t9-code-'));
    db = openDatabase(dir);
  });

  afterEach(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('次卡全流程：下单 → verify 核销发码 → 兑换 → 余量+N（并支持多张叠加）', async () => {
    let seq = 0;
    /** @type {any} */
    const gateway = {
      configured: true,
      publicKeyConfigured: false,
      isProduction: false,
      /** @param {string} method */
      async call(method) {
        if (method === 'alipay.aipay.agent.payment.precreate') {
          seq += 1;
          return { node: { code: '10000', amt_pre_pay_id: `pre_${seq}` }, signatureVerified: false };
        }
        if (method === 'alipay.aipay.agent.payment.verify') {
          const row = db
            .prepare('SELECT out_trade_no, amount_fen FROM orders ORDER BY created_at DESC LIMIT 1')
            .get();
          return {
            node: {
              code: '10000',
              msg: 'Success',
              trade_no: TRADE_NO,
              amount: (row.amount_fen / 100).toFixed(2),
              active: true,
              out_trade_no: row.out_trade_no,
            },
            signatureVerified: false,
          };
        }
        throw new Error(`unexpected gateway method ${method}`);
      },
    };

    // 1) 买 5 次卡并核销发码
    const order5 = await createOrder(db, gateway, {
      deviceId: DEVICE_A,
      skuId: 'PACK_5_990',
      clientRequestId: 'pack-5-req-1',
    });
    const verified5 = await verifyOrder(db, gateway, {
      orderNo: order5.orderNo,
      deviceId: DEVICE_A,
      paymentProof: makeProof(TRADE_NO),
    });
    assert.equal(verified5.status, 'FULFILLED');
    assert.ok(verified5.issuedCode);

    // 2) 兑换 5 次卡（支持小写与省略分隔符归一化）
    const r5 = redeemCode(db, { deviceId: DEVICE_A, code: verified5.issuedCode.toLowerCase() });
    assert.deepEqual(r5, { ok: true, codeType: 'pack_5', addedCredits: 5, totalCredits: 5 });

    // 3) 再买 20 次卡、核销并叠加兑换
    const order20 = await createOrder(db, gateway, {
      deviceId: DEVICE_A,
      skuId: 'PACK_20_2990',
      clientRequestId: 'pack-20-req-2',
    });
    const verified20 = await verifyOrder(db, gateway, {
      orderNo: order20.orderNo,
      deviceId: DEVICE_A,
      paymentProof: makeProof(TRADE_NO),
    });
    assert.ok(verified20.issuedCode);

    const r20 = redeemCode(db, { deviceId: DEVICE_A, code: verified20.issuedCode });
    assert.deepEqual(r20, { ok: true, codeType: 'pack_20', addedCredits: 20, totalCredits: 25 });

    // 4) 查询权益快照：credits === 25，redeemedTypes 包含 pack_5 与 pack_20
    const snap = getEntitlementSnapshot(db, DEVICE_A);
    assert.equal(snap.credits, 25);
    assert.deepEqual(snap.redeemedTypes, ['pack_5', 'pack_20']);
  });

  it('05 §5.3 校验顺序：空 400 / 格式错与校验位错 400 / 不存在 404', () => {
    // 1) 空输入 → 400 CODE_EMPTY
    for (const empty of ['', '   ', '---', null, undefined]) {
      assert.throws(
        () => redeemCode(db, { deviceId: DEVICE_A, code: empty }),
        (e) => e instanceof HttpError && e.status === 400 && e.code === 'CODE_EMPTY',
      );
    }

    // 2) 格式错 / 校验位错 → 400 CODE_INVALID_FORMAT
    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_A, code: 'XX-ABCD-EFGH' }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'CODE_INVALID_FORMAT',
    );
    const valid = generateCode();
    const lastChar = valid.code.slice(-1);
    const tampered = valid.code.slice(0, -1) + (lastChar === 'A' ? 'B' : 'A');
    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_A, code: tampered }),
      (e) => e instanceof HttpError && e.status === 400 && e.code === 'CODE_INVALID_FORMAT',
    );

    // 3) 校验位合法但未入库 → 404 CODE_NOT_FOUND
    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_A, code: valid.displayCode }),
      (e) => e instanceof HttpError && e.status === 404 && e.code === 'CODE_NOT_FOUND',
    );
  });

  it('同一码重复兑换返回 409 CODE_ALREADY_USED（同设备与跨设备均拦截）', () => {
    const code = createTrialCode(db);
    const first = redeemCode(db, { deviceId: DEVICE_A, code });
    assert.equal(first.ok, true);
    assert.equal(first.addedCredits, 1);

    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_A, code }),
      (e) => e instanceof HttpError && e.status === 409 && e.code === 'CODE_ALREADY_USED',
    );
    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_B, code }),
      (e) => e instanceof HttpError && e.status === 409 && e.code === 'CODE_ALREADY_USED',
    );
    // 余量未重复累加
    assert.equal(getEntitlementSnapshot(db, DEVICE_A).credits, 1);
    assert.equal(getEntitlementSnapshot(db, DEVICE_B).credits, 0);
  });

  it('trial_v1 同设备领过后再领另一张体验码返回 409 TYPE_ALREADY_REDEEMED，且第二张码保持 UNUSED', () => {
    const code1 = createTrialCode(db);
    const code2 = createTrialCode(db);

    const r1 = redeemCode(db, { deviceId: DEVICE_A, code: code1 });
    assert.equal(r1.totalCredits, 1);

    assert.throws(
      () => redeemCode(db, { deviceId: DEVICE_A, code: code2 }),
      (e) => e instanceof HttpError && e.status === 409 && e.code === 'TYPE_ALREADY_REDEEMED',
    );

    // code2 未被误标 USED，设备 B 仍可正常兑换
    const row2 = db.prepare('SELECT status FROM codes WHERE code = ?').get(normalizeCode(code2));
    assert.equal(row2.status, 'UNUSED');

    const r2 = redeemCode(db, { deviceId: DEVICE_B, code: code2 });
    assert.deepEqual(r2, { ok: true, codeType: 'trial_v1', addedCredits: 1, totalCredits: 1 });
  });

  it('审计日志 code_redeemed 只记录码前 4 位掩码，不含完整兑换码明文', () => {
    const displayCode = createTrialCode(db);
    const norm = normalizeCode(displayCode);
    redeemCode(db, { deviceId: DEVICE_A, code: displayCode });

    const auditRow = db
      .prepare("SELECT * FROM audit_log WHERE event = 'code_redeemed' ORDER BY id DESC LIMIT 1")
      .get();
    assert.ok(auditRow);
    assert.equal(auditRow.device_id, DEVICE_A);
    assert.ok(!auditRow.detail.includes(norm));
    assert.ok(!auditRow.detail.includes(displayCode));
    const parsed = JSON.parse(auditRow.detail);
    assert.equal(parsed.codePrefix, maskCodePrefix(norm));
    assert.equal(parsed.codePrefix.length, 8); // 前 4 位 + ****
    assert.equal(parsed.codeType, 'trial_v1');
    assert.equal(parsed.addedCredits, 1);
    assert.equal(parsed.totalCredits, 1);
  });
});
