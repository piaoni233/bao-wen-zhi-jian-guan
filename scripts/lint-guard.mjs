#!/usr/bin/env node
/**
 * 安全门禁扫描脚本（爆文质检官）
 * 检查项：
 * 1. 凭证与 .env 泄露扫描
 * 2. reference/ 隔离检查（.gitignore + git ls-files）
 *
 * 注意：本仓库从知乎评审助手复制而来，已删除原仓库的原创性门禁
 * （原门禁禁用的“小红书/笔记/封面”等词在本产品中是正常业务词汇）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();

const SECRET_PATTERNS = [
  { name: 'OpenAI/DeepSeek-style key', regex: /\bsk-[A-Za-z0-9]{16,}\b/g },
  { name: 'Bearer token', regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/g },
  { name: 'Private key header', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

/** @param {string} dir @returns {string[]} */
function walkFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  /** @type {string[]} */
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'coverage') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkFiles(full));
    } else if (/\.(js|mjs|cjs|html|css|md|json|yml|yaml|txt)$/i.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

/** @type {string[]} */
const violations = [];

// 1. 凭证与 .env 扫描
const rootEntries = fs.readdirSync(ROOT);
for (const name of rootEntries) {
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) {
    violations.push(`[凭证文件] 仓库根目录存在禁止提交的文件: ${name}`);
  }
}

const secretScanTargets = [
  ...walkFiles(path.join(ROOT, 'src')),
  ...walkFiles(path.join(ROOT, 'tests')),
  ...walkFiles(path.join(ROOT, 'scripts')),
  ...walkFiles(path.join(ROOT, '.github')),
  ...(fs.existsSync(path.join(ROOT, 'index.html')) ? [path.join(ROOT, 'index.html')] : []),
  ...(fs.existsSync(path.join(ROOT, 'docs', '04-submission.md')) ? [path.join(ROOT, 'docs', '04-submission.md')] : []),
];

for (const filePath of secretScanTargets) {
  const rel = path.relative(ROOT, filePath).replaceAll('\\', '/');
  // 跳过大型纯数字回归固件
  if (rel.endsWith('.json.gz') || rel.includes('differential-350k')) continue;
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.includes('SECRET-SCAN-IGNORE')) return;
    for (const { name, regex } of SECRET_PATTERNS) {
      regex.lastIndex = 0;
      if (regex.test(line)) {
        violations.push(`[凭证泄露] ${rel}:${idx + 1} 命中 ${name}`);
      }
    }
  });
}

// 2. reference/ 隔离检查
const gitignorePath = path.join(ROOT, '.gitignore');
if (!fs.existsSync(gitignorePath)) {
  violations.push('[隔离检查] 缺少 .gitignore 文件');
} else {
  const gi = fs.readFileSync(gitignorePath, 'utf8');
  if (!/^\s*reference\/?\s*$/m.test(gi)) {
    violations.push('[隔离检查] .gitignore 必须包含 reference/');
  }
}

if (fs.existsSync(path.join(ROOT, '.git'))) {
  try {
    const tracked = execFileSync('git', ['ls-files', 'reference'], { cwd: ROOT, encoding: 'utf8' }).trim();
    if (tracked) {
      violations.push(`[隔离检查] reference/ 中存在已跟踪文件:\n${tracked}`);
    }
  } catch (err) {
    violations.push(`[隔离检查] 执行 git ls-files 失败: ${String(err)}`);
  }
}

if (violations.length > 0) {
  console.error('❌ 安全门禁扫描未通过：');
  for (const v of violations) {
    console.error('  -', v);
  }
  process.exit(1);
}

console.log(`✅ 安全门禁扫描通过（已扫描 ${secretScanTargets.length} 个凭证目标文件）。`);
