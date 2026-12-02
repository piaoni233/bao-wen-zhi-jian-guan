# baowen-api 服务端（T7 骨架）

零第三方依赖：Node 原生 `http` + `node:sqlite`（需要 Node >= 22.5，`--experimental-sqlite`）。

## 目录

- `src/server.js` — HTTP 入口：健康检查 + T8 支付路由（T9 占位仍返回 503）
- `src/db.js` — SQLite 建库与迁移（06 §3；schema v2：orders 补 `amt_pre_pay_id` / `pay_url`）
- `src/config.js` — 环境变量读取；`PLACEHOLDER_` 开头的值视为未配置；PEM 以 `\n` 转义存单行
- `src/pay/alipayClient.js` — 支付宝网关客户端（RSA2 签名/验签、precreate/verify/trade.query）
- `src/pay/orderService.js` — SKU 表、建单 + precreate、查单 + 主动查单兜底、同一事务履约
- `src/pay/verifyHandler.js` — Payment-Proof 解码与 verify 核销（金额/service 一致性校验、幂等）
- `src/pay/codeIssuer.js` — 服务端兑换码生成（与前端 codeFormat / redeem-code-kit 同格式）
- `src/pay/deviceAuth.js` — HMAC 设备 Token 签发与校验（24h）
- `src/pay/errors.js` — HttpError / AlipayError
- `tests/` — node:test 单元测试（mock 网关，不联网）

## 本地运行

```sh
DATA_DIR=/tmp/baowen-data node --experimental-sqlite src/server.js
curl 127.0.0.1:8082/health
```

## 测试

```sh
npm test        # node --experimental-sqlite --test tests/
npm run check   # node --check 全部源码文件
```

## 支付流程（AI按量付费 402，T8）

`POST /api/orders`（SKU 查价 → 防重复 → precreate → 返回 `amtPrePayId`）
→ 用户在支付宝完成支付 →
`POST /api/orders/:orderNo/verify`（Payment-Proof 解码 → verify 核销 →
金额/out_trade_no 校验 → 同一事务内履约 → `FULFILLED`）；
`GET /api/orders/:orderNo?sync=true` 调 `alipay.trade.query` 兜底（需已配支付宝公钥）。
本流程无 notify 异步回调，`POST /api/alipay/notify` 不实现。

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
