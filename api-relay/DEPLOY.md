# 部署与上线说明

## 一、目录结构

```
api-relay/
├── server/index.mjs        # 后端全部逻辑（认证/中转/计费/签到/支付/分销/探活/静态）
├── web/
│   ├── index.html          # 落地页
│   ├── app.html            # 控制台（登录注册 + 全部页面）
│   └── assets/
│       ├── styles.css      # 设计规范样式
│       └── app.js          # 控制台逻辑
├── schema.sql              # SQLite 表结构
├── src/index.js            # 旧 Workers 版核心（保留兼容）
├── test/e2e.mjs            # 端到端测试（38 项）
├── Dockerfile / docker-compose.yml
├── .env.example            # 环境变量模板
├── start.sh                # 一键启动
└── DEPLOY.md               # 本文
```

## 二、本地一键启动

```bash
cd api-relay
cp .env.example .env        # 按需修改管理员密码、上游 key、支付配置
bash start.sh               # 或 node server/index.mjs
```

打开 <http://127.0.0.1:8787>：
- 落地页：`/`
- 控制台：`/app`（注册后自动生成 API Key）
- 管理员：用 `.env` 里的 `ADMIN_EMAIL / ADMIN_PASSWORD` 登录，左侧出现「平台管理」

运行测试：`node test/e2e.mjs`

## 三、Docker 部署（推荐上线用）

```bash
cp .env.example .env        # 改 ADMIN_EMAIL / ADMIN_PASSWORD / UPSTREAMS / PRICING
docker compose up -d --build
# 配域名 + HTTPS（Caddy）：
# api.你的域名.com {
#   reverse_proxy 127.0.0.1:8787
# }
```

SSE 流式需要反代关闭缓冲：Nginx 加 `proxy_buffering off; proxy_read_timeout 300s;`（Caddy 默认已流式透传）。

## 四、必须改的环境变量

| 变量 | 说明 |
| --- | --- |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | 首次启动自动创建管理员 |
| `UPSTREAMS` | 上游 JSON（6 家免费模型已在 `.env.example` 里，key 按需填） |
| `PRICING` | 每模型售价与成本（微元/token，即元/百万 token） |
| `MOCK_PAY` | 上线前必须改为 `0` |
| `EPAY_GATEWAY` / `EPAY_PID` / `EPAY_KEY` | 易支付（支付宝/微信聚合）；填了才会出现支付宝/微信选项 |
| `PUBLIC_URL` | 对外域名（支付回调用，留空用请求 Host） |
| `COMMISSION_RATE` | 分销商默认佣金比例（0.1 = 10%） |

## 五、T2T2C 角色与分销

- **平台（admin）**：管理上游、定价、卡密、提现审核、退款。
- **分销商（reseller）**：管理员在「平台管理 → 用户 → 设为分销商」开通；获得邀请码，客户注册时填邀请码即绑定；客户每笔充值按 `commission_rate` 返佣，可申请提现。
- **终端用户（user）**：注册、签到领免费额度、充值、创建 API Key 调用。

## 六、国内支付流程

1. 用户选套餐 → 后端从 `packages` 取金额与额度（不信任前端）
2. 创建订单 `pending`，15 分钟过期；30 秒内同套餐重复点击复用同一订单
3. 易支付返回签名 `pay_url` 跳转；支付后渠道异步通知 `/api/pay/epay/notify`
4. 回调处理：落库 → 验签 → 校验商户号/订单/金额 → `pending → paid` 条件更新 → 写 ledger（幂等键 `order:<order_no>`）→ 给分销商记佣金 → `fulfilled` → 返回 `success`
5. 重复通知直接返回 `success` 不重复入账；金额不一致或签名错误返回 `fail`
6. 每分钟清理超时订单与过期免费额度；管理员可退款（订单 `refunded`，扣回余额与佣金）
7. 测试：`MOCK_PAY=1` 时下单返回 `/api/pay/mock?order_no=...`，访问即模拟支付成功

## 七、计费规则

- 单位：微元（1 元 = 1,000,000 微元）；token 整数；支付金额用分
- 预扣：`可用 = 付费余额 + 免费余额 - 冻结`，不足返回 402
- 结算：先扣最早到期的免费额度批次，再扣付费余额；上游失败释放预扣、不扣费
- 账本：每次变动写 `ledger`，`idempotency_key` 唯一
- 限速：每 Key RPM；免费额度请求 20 RPM / 100 次/天；仅 `free_eligible` 模型可用免费额度

## 八、模型探活

- 启动后每 5 分钟对每个启用模型发一次最小流式请求（`max_tokens=16`）
- 记录 TTFT、总延迟、tokens/s、成功与否到 `model_probes`
- `/api/models/status` 返回 1h 窗口状态、速度分级、可用率与 sparkline
- 控制台「模型列表」每 30 秒刷新
