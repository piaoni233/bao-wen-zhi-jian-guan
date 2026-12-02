# baowen-api 服务端（T9：支付、发码、权益与 AI 改写代理）

零第三方依赖：Node 原生 `http` + `node:sqlite`（需要 Node >= 22.5，`--experimental-sqlite`）。

## 目录

- `src/server.js` — HTTP 入口：健康检查 + 设备 Token + T8 支付路由 + T9 发码/权益/改写路由
- `src/db.js` — SQLite 建库与迁移（06 §3；schema v2：orders 补 `amt_pre_pay_id` / `pay_url`）
- `src/config.js` — 环境变量读取；`PLACEHOLDER_` 开头的值视为未配置；PEM 以 `\n` 转义存单行
- `src/pay/alipayClient.js` — 支付宝网关客户端（RSA2 签名/验签、precreate/verify/trade.query）
- `src/pay/orderService.js` — SKU 表、建单 + precreate、查单 + 主动查单兜底、同一事务履约
- `src/pay/verifyHandler.js` — Payment-Proof 解码与 verify 核销（金额/service 一致性校验、幂等）
- `src/pay/codeIssuer.js` — 服务端兑换码生成（与前端 codeFormat / redeem-code-kit 同格式）
- `src/pay/codeService.js` — 服务端兑换码原子核销（05 §5.3 顺序校验 + 单事务扣码加次）与 `trial_v1` 体验码生成
- `src/pay/deviceAuth.js` — HMAC 设备 Token 签发与校验（24h）
- `src/pay/errors.js` — HttpError / AlipayError
- `src/entitlement/service.js` — 权益快照查询、原子预扣/退还次卡额度与进程内单设备改写并发锁
- `src/ai/proxyService.js` — OpenAI 兼容 AI 中继调用（85s 超时、核验失败自动重试 1 次、每日 Token 记账与熔断）
- `src/ai/rewriteHandler.js` — `POST /api/ai/rewrite` 编排（入参校验、设备锁、单次解锁放行/次卡预扣、失败退还与审计）
- `tests/` — node:test 单元测试（mock 网关与 mock fetch，不联网）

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

## 发码、权益与 AI 改写接口（T9）

以下接口均需携带 `X-Device-Id` 与 `X-Device-Token`（由 `POST /api/device/token` 签发）：

- `GET /api/entitlements?contentHash=...`：返回 `{ deviceId, credits, currentUnlocked, unlockedHashes, redeemedTypes }`（`currentUnlocked` 与 `unlockedHashes` 只计 `unlocks` 表 `revoked=0` 记录）。
- `POST /api/codes/redeem`：入参 `{ code }`，按 05 §5.3 顺序校验（空 `400 CODE_EMPTY` → 格式/校验位 `400 CODE_INVALID_FORMAT` → 码表不存在 `404 CODE_NOT_FOUND` → 已用 `409 CODE_ALREADY_USED` → `trial_v1` 已领过 `409 TYPE_ALREADY_REDEEMED`），通过后在同一 SQLite 事务内标已用并累加 `credits`，返回 `{ ok: true, codeType, addedCredits, totalCredits }`。
- `POST /api/ai/rewrite`：入参 `{ platform: 'zhihu'|'xhs', contentHash, sanitizedPayload }`；受进程内单设备并发锁保护（冲突返回 `429 RATE_LIMITED`）；若 `contentHash` 已单次解锁则免费放行不扣次，否则事务内预扣 1 次（无权益返回 `402 ENTITLEMENT_REQUIRED`）；经 `AI_PRIMARY_*` 中继调用模型（85 秒超时，核验失败静默重试 1 次，仍失败返 `422 AI_VERIFY_FAILED`，超时/上游 5xx/429 返 `504 AI_TIMEOUT`，日 Token 达 `TOKEN_DAILY_LIMIT` 熔断返 `429 RATE_LIMITED`）；任意失败均在同一事务内退还预扣额度。中继内部已做多服务商 failover，服务端不调用 `AI_FALLBACK_*`。

## 环境变量（见 EC2 /etc/baowen/env，占位值由父级另外安排落盘）

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址（默认 127.0.0.1:8082） |
| `DATA_DIR` | SQLite 目录（默认 /var/lib/baowen） |
| `DEVICE_HMAC_SECRET` | 设备 Token HMAC 密钥（T8） |
| `CORS_ORIGINS` | 逗号分隔的允许 Origin 列表 |
| `TOKEN_DAILY_LIMIT` | 单日 Token 熔断阈值（默认 300000） |
| `ALIPAY_APP_ID` / `ALIPAY_GATEWAY` / `ALIPAY_SERVICE_ID` / `ALIPAY_APP_PRIVATE_KEY` / `ALIPAY_PUBLIC_KEY` | 支付宝 AI 按量付费（T8） |
| `AI_PRIMARY_BASE_URL` / `AI_PRIMARY_API_KEY` / `AI_PRIMARY_MODEL` | AI 中继通道（T9；中继内部完成 failover） |
| `AI_FALLBACK_BASE_URL` / `AI_FALLBACK_API_KEY` / `AI_FALLBACK_MODEL` | 保留占位字段（T9 不直接调用） |

真实密钥绝不进仓库、日志与前端产物。

## 部署（EC2 /home/ubuntu/baowen）

```sh
# 1. 同步服务端代码
rsync -avz --exclude node_modules ./server/ ubuntu@16.179.104.147:/home/ubuntu/baowen/server/
# 2. 同步服务端 import 的前端同源文件（proxyService.js 直接 import src/ai/*，见 05 §3.1；
#    只同步这 5 个纯 Node 可用的文件，缺了会导致服务启动报 ERR_MODULE_NOT_FOUND）
rsync -avz -R src/ai/prompt.js src/ai/verifier.js src/ai/client.js src/ai/providers.js src/core/round.js \
  ubuntu@16.179.104.147:/home/ubuntu/baowen/
# 3. 配好 /etc/baowen/env（含 AI_PRIMARY_MODEL，如 claude-sonnet-5.5-chat），重启服务
sudo systemctl restart baowen-api && curl 127.0.0.1:8082/api/health
```
