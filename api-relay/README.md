# API Relay — 零服务器 API 中转站

一个开箱可部署的 OpenAI 兼容中转站：**不需要服务器、不需要 VPS、不需要数据库运维**。
跑在 Cloudflare Workers 上，数据存 D1，免费额度足够撑到第一笔收入。

## 目录

- [两条上架路线](#两条上架路线)
- [它能干什么](#它能干什么)
- [部署（约 10 分钟）](#部署约-10-分钟)
- [配置上游](#配置上游)
- [定价与盈利](#定价与盈利)
- [怎么收钱](#怎么收钱)
- [获客](#获客)
- [风险与边界](#风险与边界)
- [扩容路线](#扩容路线)

---

## 两条上架路线

| 路线 | 成本 | 适合 | 文档 |
| --- | --- | --- | --- |
| Cloudflare Workers | 首月 $0 | 不想碰服务器 | 本文部署章节 |
| **免费 VPS（推荐）** | $0 | 需要固定 IP、国内访问稳、数据可迁 | [VPS.md](./VPS.md) + `bash deploy-vps.sh` |

VPS 路线同一份代码零改动切换：入口 `server/serve.mjs`（node:sqlite 冒充 D1），
两边数据都是 SQLite，可直接互导。

## 它能干什么

| 能力 | 说明 |
| --- | --- |
| OpenAI 兼容 | `/v1/chat/completions`、`/v1/models`、`/v1/embeddings`、`/v1/images/*`、`/v1/audio/*` 全透传 |
| 流式 | SSE 原样转发，边转发边解析 usage 记账 |
| 多上游聚合 | 一个网关后面挂 DeepSeek / OpenRouter / Groq / 硅基流动 / 月之暗面… 用户只用一个 key |
| 加权轮询 | 按 `weight` 分流，单上游多 key 自动轮换 |
| 故障转移 | 上游 429/5xx 自动冷却 20–60 秒并切下一个，请求不中断 |
| 计费 | 按真实 token 用量扣余额，微美元精度（$0.000001），不会因浮点误差漏账 |
| 用户体系 | 每用户独立 key、余额、RPM 限速、可停用 |
| 管理接口 | 建号、充值、停用、查 24h 营收 |
| 落地页 | 自带营销页，展示 Base URL、接入示例、价格表 |

## 部署（约 10 分钟）

### 0. 前置

- Cloudflare 账号（免费）
- 一个上游 API key（推荐先用 DeepSeek，¥10 就能起步）

### 1. 装依赖

```bash
cd api-relay
npm install
```

### 2. 登录 Cloudflare

手机上没法弹浏览器，用 API Token 无交互部署（推荐）：

1. 打开 <https://dash.cloudflare.com/profile/api-tokens> → 创建令牌
2. 用模板 **Edit Cloudflare Workers**，再加权限 `D1:Edit`、`Account Settings:Read`
3. 导出环境变量：

```bash
export CLOUDFLARE_API_TOKEN="你的token"
export CLOUDFLARE_ACCOUNT_ID="你的account_id"
```

### 3. 建数据库

```bash
npx wrangler d1 create api-relay
```

把返回的 `database_id` 填进 `wrangler.toml` 的 `database_id` 字段，然后建表：

```bash
npx wrangler d1 execute api-relay --remote --file=./schema.sql
```

### 4. 注入密钥

```bash
# 管理令牌（自己定一个长随机串，别用弱口令）
npx wrangler secret put ADMIN_TOKEN

# 上游列表（下面有模板）
npx wrangler secret put UPSTREAMS
```

> 上游 key 放 secret 比放 `wrangler.toml` 安全：`toml` 会进 git，secret 不会。

### 5. 部署

```bash
npx wrangler deploy
```

拿到 `https://api-relay.<你的子域>.workers.dev`，访问根路径能看到落地页。

### 6. 开第一个账号

```bash
curl -X POST https://api-relay.xxx.workers.dev/admin/keys \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"alice","credit_usd":1}'
```

返回 `sk-relay-...`，这就是卖出去的 key。

### 7. 自测

```bash
curl https://api-relay.xxx.workers.dev/v1/chat/completions \
  -H "Authorization: Bearer sk-relay-..." \
  -H "Content-Type: application/json" \
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'
```

## 配置上游

`UPSTREAMS` 是 JSON 数组。`base` 必须写到版本前缀：

```json
[
  {
    "name": "deepseek",
    "base": "https://api.deepseek.com/v1",
    "keys": ["sk-aaa", "sk-bbb"],
    "models": ["deepseek-chat", "deepseek-reasoner"],
    "weight": 3
  },
  {
    "name": "siliconflow",
    "base": "https://api.siliconflow.cn/v1",
    "key": "sk-ccc",
    "models": ["Qwen/Qwen2.5-72B-Instruct", "deepseek-ai/DeepSeek-V3"],
    "weight": 2
  },
  {
    "name": "openrouter",
    "base": "https://openrouter.ai/api/v1",
    "key": "sk-or-...",
    "models": ["*"],
    "weight": 1
  }
]
```

说明：

- `keys` 数组 或 `key` 逗号分隔，同上游多 key 自动轮换
- `models` 填 `["*"]` 表示接受任何模型（通配透传）
- `weight` 越大越常被选中，按成本/额度自己调
- 用户可以用 `上游名/模型名` 强制指定，例如 `deepseek/deepseek-chat`

`PRICING` 是对用户的**售价**，单位美元 / 100 万 tokens：

```json
{
  "deepseek-chat":     { "in": 0.6, "out": 2.4 },
  "deepseek-reasoner": { "in": 1.2, "out": 4.0 },
  "*":                 { "in": 3.0, "out": 12.0 }
}
```

`"*"` 是兜底价，**必须填**。漏配的模型走兜底价，避免被白嫖到亏本。

## 定价与盈利

### 核心公式

```
单次成本 = (输入tokens × 上游输入价 + 输出tokens × 上游输出价) / 1,000,000
你的毛利 = 售价 - 成本
```

只要售价 ≥ 成本 × 1.5，正常流量下就是赚的。中转站亏钱只有三种情况：
上游涨价没跟上、`"*"` 兜底价定太低、被刷号白嫖。

### 参考价目（2026 年主流区间）

| 模型 | 上游成本 | 建议售价 | 倍率 |
| --- | --- | --- | --- |
| deepseek-chat | ~$0.27 / $1.10 | $0.5 / $2.0 | 1.8x |
| deepseek-reasoner | ~$0.55 / $2.19 | $1.0 / $4.0 | 1.8x |
| Qwen-72B | ~$0.35 / $0.35 | $0.6 / $0.6 | 1.7x |
| 闭源旗舰（透传） | ~$2.5 / $10 | $4 / $16 | 1.6x |

低价模型倍率可以低（1.5x 引流），旗舰模型倍率拉到 1.8–2.2x 赚利润。

### 三种赚钱结构

1. **差价**：主力。用户量大后用上游阶梯折扣，成本降 10–30%，售价不动，毛利直接涨。
2. **预付套餐**：`$5 = 500 万 tokens`。预收款是最好的现金流，还能锁客。
3. **免费额度引流**：注册送 $0.1（约够聊几十轮），转化率通常 30%+。

### 最低成本验证

Cloudflare 免费版：10 万请求/天、D1 500 万行读/天。按人均 200 请求/天算，
免费额度能服务约 500 个活跃用户。**第一个月零成本。**

## 怎么收钱

| 方式 | 适合 | 说明 |
| --- | --- | --- |
| 个人收款码 + 手动充值 | 起步阶段 | 用户扫码备注 key 尾号，你跑一条 `topup` 命令 |
| 发卡网 / 自动售卡 | 有稳定流量后 | 用户自助购买，回调你的 `/admin/topup` |
| Lemon Squeezy / Paddle | 海外用户 | 支持订阅和信用卡，抽成 5% 左右 |

起步就用第一种。充值命令：

```bash
curl -X POST https://你的域名/admin/topup \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"api_key":"sk-relay-xxx","usd":5}'
```

查营收：

```bash
curl https://你的域名/admin/stats -H "Authorization: Bearer $ADMIN_TOKEN"
```

## 获客

按投入产出排序：

1. **在开源项目里放 demo 额度**：给 LangChain / Dify / Cherry Studio 这类中文用户多的项目写接入教程，
   教程里放你的 Base URL，送 $0.1 试用。这是转化率最高的一条。
2. **小红书 / B 站教程**：「在国内怎么用 GPT-4 接口」这类选题流量稳定，评论区导流。
3. **闲鱼 / 淘宝**：搜索「API 中转」「GPT 接口」，卖套餐。平台会封，当短期渠道用。
4. **Telegram / QQ 群**：直接进 AI 开发群，提供比官方便宜的稳定 key。
5. **差异化**：稳定 + 便宜 + 开票 + 不过期，任意两点做到就有人留。

## 风险与边界

- **上游封号**：只用自己实名充值的官方 key，别买共享号池，否则一夜清零。
- **转售条款**：部分上游（OpenAI）ToS 禁止未授权转售。用国内厂商（DeepSeek、硅基流动、月之暗面）
  或 OpenRouter 这类明确允许分发的，风险最低。对外经营生成式 AI 服务在国内需做算法备案，
  自用/小范围分发与公开经营是两回事，规模起来前先想清楚这条线。
- **白嫖**：默认 RPM 30 已够挡普通脚本；遇到批量注册就开 Cloudflare Turnstile + 收紧赠送额度。
- **退款**：按量计费天然好退——退余额即可，不涉及已消耗部分。

## 扩容路线

| 阶段 | 动作 |
| --- | --- |
| 0–100 用户 | 现状即可，免费额度够 |
| 100–1000 用户 | 开 Workers Paid（$5/月），D1 升到付费（约 $5/月） |
| 1000+ 用户 | 上游 key 分池、加 Durable Objects 做全局限速、接真域名 + Cloudflare 缓存静态页 |
| 有稳定月流水 | 迁到 VPS（任意 $5 机器）+ Docker，成本更低，但要自己运维 |

## 本地开发

```bash
npm run dev          # 本地起 worker
npm run db:init:local
node test/run.mjs    # 16 项自测：鉴权 / 计费 / 流式 / 故障切换
```
