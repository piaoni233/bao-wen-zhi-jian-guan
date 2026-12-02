// @ts-check
/**
 * SQLite 建库（06-database-design.md §3）。
 * 数据库文件 /var/lib/baowen/data.db，WAL 模式；建表幂等，可重复执行。
 * 注意：本模块不记录任何密钥、兑换码明文、用户原文到日志。
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** T8 迁移：orders 表补 amt_pre_pay_id / pay_url（04 §4.1；status 枚举为 TEXT 值，无需改表）。 */
const MIGRATIONS = [
  {
    version: 2,
    /** @param {import('node:sqlite').DatabaseSync} db */
    apply(db) {
      const cols = db.prepare(`PRAGMA table_info(orders)`).all();
      const names = new Set(cols.map((c) => c.name));
      if (!names.has('amt_pre_pay_id')) {
        db.exec(`ALTER TABLE orders ADD COLUMN amt_pre_pay_id TEXT NULL`);
      }
      if (!names.has('pay_url')) {
        db.exec(`ALTER TABLE orders ADD COLUMN pay_url TEXT NULL`);
      }
    },
  },
];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  order_no TEXT PRIMARY KEY,
  out_trade_no TEXT UNIQUE NOT NULL,
  trade_no TEXT NULL,
  device_id TEXT NOT NULL,
  sku_id TEXT NOT NULL,
  content_hash TEXT NULL,
  amount_fen INTEGER NOT NULL,
  status TEXT NOT NULL,
  client_request_id TEXT UNIQUE,
  qr_code_url TEXT NULL,
  issued_code TEXT NULL,
  created_at INTEGER NOT NULL,
  expire_at INTEGER NOT NULL,
  paid_at INTEGER NULL,
  refunded_at INTEGER NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_device ON orders (device_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);

CREATE TABLE IF NOT EXISTS codes (
  code TEXT PRIMARY KEY,
  display_code TEXT NOT NULL,
  type TEXT NOT NULL,
  credits INTEGER NOT NULL,
  status TEXT NOT NULL,
  order_no TEXT NULL REFERENCES orders (order_no),
  redeemed_by TEXT NULL,
  redeemed_at INTEGER NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_type ON codes (type);

CREATE TABLE IF NOT EXISTS entitlements (
  device_id TEXT PRIMARY KEY,
  credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
  redeemed_types TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS unlocks (
  device_id TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  order_no TEXT NOT NULL REFERENCES orders (order_no),
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, content_hash)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  event TEXT NOT NULL,
  device_id TEXT NULL,
  order_no TEXT NULL,
  detail TEXT NULL
);

CREATE TABLE IF NOT EXISTS daily_token_ledger (
  day TEXT PRIMARY KEY,
  tokens_in INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

/**
 * 打开（不存在则创建）数据库并建表。
 * @param {string} dataDir
 * @returns {DatabaseSync}
 */
export function openDatabase(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'data.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get();
  const current = row ? Number(row.version) : 0;
  if (current < 1) {
    db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
      1,
      Date.now(),
    );
  }
  // 增量迁移（幂等；逐个应用缺失的版本）
  for (const m of MIGRATIONS) {
    const done = db.prepare('SELECT version FROM schema_version WHERE version = ?').get(m.version);
    if (!done) {
      db.exec('BEGIN IMMEDIATE');
      try {
        m.apply(db);
        db.prepare('INSERT INTO schema_version (version, applied_at) VALUES (?, ?)').run(
          m.version,
          Date.now(),
        );
        db.exec('COMMIT');
      } catch (/** @type {any} */ err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  }
  return db;
}

/**
 * 写审计日志（detail 只接受已脱敏的 JSON 摘要，调用方负责不含密钥/码明文/原文）。
 * @param {DatabaseSync} db
 * @param {string} event
 * @param {string|null} [deviceId]
 * @param {string|null} [orderNo]
 * @param {string|null} [detail]
 */
export function audit(db, event, deviceId = null, orderNo = null, detail = null) {
  db.prepare(
    'INSERT INTO audit_log (ts, event, device_id, order_no, detail) VALUES (?, ?, ?, ?, ?)',
  ).run(Date.now(), event, deviceId, orderNo, detail);
}
