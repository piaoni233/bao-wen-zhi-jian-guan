// @ts-check
/**
 * 兑换码服务端权威核销与体验码发行（T9；设计 04 §2.2/§5、05 §5、06 §3.2/§3.3/§4）。
 * - redeemCode(db, { deviceId, code })：按 05 §5.3 顺序校验，同一 SQLite 事务内原子核销并增加 credits。
 * - createTrialCode(db)：生成一张 trial_v1 体验码（1 次）写入 codes 表，返回 displayCode。
 * 注意：审计日志 detail 只记兑换码前 4 位掩码，绝不记录完整兑换码明文。
 */
import { HttpError } from './errors.js';
import { generateCode, validateCodeFormat } from './codeIssuer.js';
import { audit } from '../db.js';

/** 体验码类型常量（每设备限领 1 次，见 05 §5.2）。 */
export const TRIAL_CODE_TYPE = 'trial_v1';
export const TRIAL_CODE_CREDITS = 1;

/**
 * 掩码兑换码：只保留归一化后的前 4 位，其余用 **** 替代。
 * @param {string} normalizedCode
 * @returns {string}
 */
export function maskCodePrefix(normalizedCode) {
  const s = String(normalizedCode || '');
  return `${s.slice(0, 4)}****`;
}

/**
 * 安全解析 entitlements.redeemed_types JSON 数组。
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseRedeemedTypes(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 服务端核销兑换码（POST /api/codes/redeem）。
 * 顺序校验（05 §5.3）：
 * 1. 空输入 → 400 CODE_EMPTY
 * 2. 格式/校验位 → 400 CODE_INVALID_FORMAT
 * 3. 查 codes 表不存在 → 404 CODE_NOT_FOUND
 * 4. 码已使用/作废 → 409 CODE_ALREADY_USED
 * 5. trial_v1 同设备已领过 → 409 TYPE_ALREADY_REDEEMED
 * 6. 同一 SQLite 事务内：码置 USED + 设备 credits += N + redeemed_types 追加该 type + 写审计。
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ deviceId: string, code: unknown }} input
 * @returns {{ ok: true, codeType: string, addedCredits: number, totalCredits: number }}
 * @throws {HttpError}
 */
export function redeemCode(db, { deviceId, code }) {
  if (typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new HttpError(400, 'INVALID_DEVICE', '设备标识无效', false);
  }
  const cleanDeviceId = deviceId.trim();

  // 1) 空输入校验
  if (code === undefined || code === null || (typeof code === 'string' && !code.trim())) {
    throw new HttpError(400, 'CODE_EMPTY', '请输入兑换码。', false);
  }
  if (typeof code !== 'string') {
    throw new HttpError(400, 'CODE_INVALID_FORMAT', '兑换码无效，请检查是否多输或漏输字符。', false);
  }

  // 2) 格式与校验位校验
  const check = validateCodeFormat(code);
  if (!check.valid) {
    if (check.reason === 'empty') {
      throw new HttpError(400, 'CODE_EMPTY', '请输入兑换码。', false);
    }
    throw new HttpError(400, 'CODE_INVALID_FORMAT', '兑换码无效，请检查是否多输或漏输字符。', false);
  }

  const normalized = check.normalized;
  const now = Date.now();

  // 3–6) 同一 SQLite 写事务内查验并核销，防止并发双花
  db.exec('BEGIN IMMEDIATE');
  try {
    /** @type {Record<string, any>|undefined} */
    const codeRow = db
      .prepare('SELECT code, type, credits, status, order_no FROM codes WHERE code = ?')
      .get(normalized);

    if (!codeRow) {
      throw new HttpError(404, 'CODE_NOT_FOUND', '兑换码无效，请检查是否多输或漏输字符。', false);
    }

    if (codeRow.status !== 'UNUSED') {
      throw new HttpError(
        409,
        'CODE_ALREADY_USED',
        '该兑换码已被使用，或当前设备已领取过同类体验权益。',
        false,
      );
    }

    const codeType = String(codeRow.type);
    const addedCredits = Number(codeRow.credits);

    /** @type {Record<string, any>|undefined} */
    const entRow = db
      .prepare('SELECT credits, redeemed_types FROM entitlements WHERE device_id = ?')
      .get(cleanDeviceId);

    const redeemedTypes = parseRedeemedTypes(entRow?.redeemed_types);
    if (codeType === TRIAL_CODE_TYPE && redeemedTypes.includes(TRIAL_CODE_TYPE)) {
      throw new HttpError(
        409,
        'TYPE_ALREADY_REDEEMED',
        '该兑换码已被使用，或当前设备已领取过同类体验权益。',
        false,
      );
    }

    const updateRes = db
      .prepare(
        `UPDATE codes SET status = 'USED', redeemed_by = ?, redeemed_at = ? WHERE code = ? AND status = 'UNUSED'`,
      )
      .run(cleanDeviceId, now, normalized);

    if (Number(updateRes.changes) !== 1) {
      throw new HttpError(
        409,
        'CODE_ALREADY_USED',
        '该兑换码已被使用，或当前设备已领取过同类体验权益。',
        false,
      );
    }

    const nextRedeemedTypes = redeemedTypes.includes(codeType)
      ? redeemedTypes
      : [...redeemedTypes, codeType];

    db.prepare(
      `INSERT INTO entitlements (device_id, credits, redeemed_types, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         credits = credits + excluded.credits,
         redeemed_types = excluded.redeemed_types,
         updated_at = excluded.updated_at`,
    ).run(cleanDeviceId, addedCredits, JSON.stringify(nextRedeemedTypes), now);

    /** @type {Record<string, any>|undefined} */
    const updatedEnt = db
      .prepare('SELECT credits FROM entitlements WHERE device_id = ?')
      .get(cleanDeviceId);
    const totalCredits = Number(updatedEnt?.credits ?? addedCredits);

    audit(
      db,
      'code_redeemed',
      cleanDeviceId,
      codeRow.order_no ?? null,
      JSON.stringify({
        codePrefix: maskCodePrefix(normalized),
        codeType,
        addedCredits,
        totalCredits,
      }),
    );

    db.exec('COMMIT');
    return {
      ok: true,
      codeType,
      addedCredits,
      totalCredits,
    };
  } catch (/** @type {any} */ err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已回滚或无事务 */
    }
    throw err;
  }
}

/**
 * 生成一张 trial_v1 体验码（1 次）写入 codes 表，返回展示格式 displayCode（供 T11 与测试用）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @returns {string} displayCode（如 BW-AB3K-D7P9）
 */
export function createTrialCode(db) {
  const now = Date.now();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { code, displayCode } = generateCode();
    try {
      db.prepare(
        `INSERT INTO codes (code, display_code, type, credits, status, order_no, redeemed_by, redeemed_at, created_at)
         VALUES (?, ?, ?, ?, 'UNUSED', NULL, NULL, NULL, ?)`,
      ).run(code, displayCode, TRIAL_CODE_TYPE, TRIAL_CODE_CREDITS, now);
      audit(
        db,
        'code_issued',
        null,
        null,
        JSON.stringify({
          codePrefix: maskCodePrefix(code),
          codeType: TRIAL_CODE_TYPE,
          credits: TRIAL_CODE_CREDITS,
        }),
      );
      return displayCode;
    } catch (/** @type {any} */ err) {
      if (err?.code === 'ERR_SQLITE_ERROR' && String(err.message).includes('codes.code')) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('TRIAL_CODE_ISSUE_FAILED');
}
