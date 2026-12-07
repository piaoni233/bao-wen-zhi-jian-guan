#!/bin/bash
# baowen-api SQLite 每日备份 (B3; 依据 docs/06-database-design.md §5)
#
# 每天 08:00 (CST) 用 sqlite3 .backup 做在线热备，不停 baowen-api 服务，
# 不直接 cp 正在写的库文件。备份保留最近 3 份。
#
# 用法：
#   ./baowen-backup.sh            # 按默认路径跑一次
#   BAOWEN_DB=/path/to/data.db BAOWEN_BACKUP_DIR=/path/to/backup \
#     BAOWEN_BACKUP_KEEP=3 ./baowen-backup.sh
#
# EC2 生产部署：脚本位于 /home/ubuntu/baowen/backup.sh，
# cron：0 0 * * * /home/ubuntu/baowen/backup.sh   (00:00 UTC = 08:00 CST)
# 数据库文件本身不进 Git；备份目录权限 700，备份文件 600。

set -euo pipefail

DB="${BAOWEN_DB:-/var/lib/baowen/data.db}"
BACKUP_DIR="${BAOWEN_BACKUP_DIR:-/var/lib/baowen/backup}"
KEEP="${BAOWEN_BACKUP_KEEP:-3}"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

LOG_FILE="$BACKUP_DIR/backup.log"
TS="$(date +%F_%H%M%S)"
TMP_FILE="$BACKUP_DIR/.data-$TS.db.tmp"
DEST_FILE="$BACKUP_DIR/data-$TS.db"

log() {
  echo "[$(date '+%F %T %Z')] $*" | tee -a "$LOG_FILE"
}

cleanup_tmp() {
  rm -f "$TMP_FILE"
}
trap cleanup_tmp EXIT

if [ ! -f "$DB" ]; then
  log "ERROR: 数据库文件不存在: $DB"
  exit 1
fi

# 在线热备：sqlite3 .backup 在 WAL 模式下可安全读取正在服务的库
log "开始备份 $DB -> $DEST_FILE"
sqlite3 "$DB" ".backup '$TMP_FILE'"
chmod 600 "$TMP_FILE"

# 只读验证备份副本（绝不写生产库）：完整性 + orders 表可查
INTEGRITY="$(sqlite3 "file:$TMP_FILE?mode=ro" 'PRAGMA integrity_check;')"
if [ "$INTEGRITY" != "ok" ]; then
  log "ERROR: 备份完整性校验失败: $INTEGRITY"
  exit 1
fi
ORDER_COUNT="$(sqlite3 "file:$TMP_FILE?mode=ro" 'SELECT COUNT(*) FROM orders;')"
log "备份副本校验通过 integrity_check=ok orders=$ORDER_COUNT"

mv "$TMP_FILE" "$DEST_FILE"
chmod 600 "$DEST_FILE"
trap - EXIT

# 保留最近 $KEEP 份，删除更旧的
# shellcheck disable=SC2012
ls -1t "$BACKUP_DIR"/data-*.db 2>/dev/null | tail -n "+$((KEEP + 1))" | while IFS= read -r old; do
  rm -f "$old" "$old-shm" "$old-wal"
  log "删除过期备份: $old"
done

SIZE="$(stat -c%s "$DEST_FILE")"
log "备份完成: $DEST_FILE (${SIZE} 字节)"
