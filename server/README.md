# baowen-api 服务端（T7 骨架）

零第三方依赖：Node 原生 `http` + `node:sqlite`（需要 Node >= 22.5，`--experimental-sqlite`）。

## 目录

- `src/server.js` — HTTP 入口：健康检查 + T8/T9 占位路由（503）
- `src/db.js` — SQLite 建库（06 §3，WAL 模式）
- `src/config.js` — 环境变量读取；`PLACEHOLDER_` 开头的值视为未配置

## 本地运行

```sh
DATA_DIR=/tmp/baowen-data node --experimental-sqlite src/server.js
curl 127.0.0.1:8082/health
```

## 环境变量（见 EC2 /etc/baowen/env，占位值由父级另外安排落盘）

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址（默认 127.0.0.1:8082） |
| `DATA_DIR` | SQLite 目录（默认 /var/lib/baowen） |
| `DEVICE_HMAC_SECRET` | 设备 Token HMAC 密钥（T8） |
| `CORS_ORIGINS` | 逗号分隔的允许 Origin 列表 |
| `TOKEN_DAILY_LIMIT` | 单日 Token 熔断阈值（默认 300000） |
| `ALIPAY_APP_ID` / `ALIPAY_GATEWAY` / `ALIPAY_SERVICE_ID` / `ALIPAY_APP_PRIVATE_KEY` / `ALIPAY_PUBLIC_KEY` | 支付宝 AI 按量付费（T8） |
| `AI_PRIMARY_BASE_URL` / `AI_PRIMARY_API_KEY` / `AI_PRIMARY_MODEL` | 主 AI 通道（T9） |
| `AI_FALLBACK_BASE_URL` / `AI_FALLBACK_API_KEY` / `AI_FALLBACK_MODEL` | 备 AI 通道（T9） |

真实密钥绝不进仓库、日志与前端产物。
