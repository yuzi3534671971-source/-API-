# Leapcell 部署说明

## 前提

Leapcell 通过 **GitHub 仓库**部署，需要：
1. 一个 GitHub 账号（https://github.com 注册）
2. 把 `api-relay` 项目推送到一个 GitHub 仓库（公开/私有都行）
3. 用 GitHub 登录 https://leapcell.io

## 步骤

### 1. 上传代码到 GitHub

在 GitHub 新建仓库 `api-relay`，把本项目除 `node_modules/`、`data/`、`.env` 外的文件上传（网页端 “Add file → Upload files” 即可，或 git push）。

### 2. 在 Leapcell 创建服务

登录 https://leapcell.io → **New Service** → 连接 GitHub 仓库 → 填：

| 字段 | 值 |
| --- | --- |
| Runtime | Node.js（需 ≥ 24，package.json 已声明 engines） |
| Build Command | `npm install --omit=dev` |
| Start Command | `node server/index.mjs` |
| Port | `8787` |

### 3. 环境变量

在服务的 Environment Variables 里添加（JSON 值直接抄 `.env.example`）：

| 变量 | 值 |
| --- | --- |
| `PORT` | `8787` |
| `DB_FILE` | Serverless 模式填 `/tmp/relay.db`；Persistent 模式填 `/data/relay.db` |
| `ADMIN_EMAIL` | 你的管理员邮箱 |
| `ADMIN_PASSWORD` | 强密码 |
| `MOCK_PAY` | `1`（测试用，上线改 `0`） |
| `UPSTREAMS` | `.env.example` 里的 UPSTREAMS |
| `PRICING` | `.env.example` 里的 PRICING |
| `SIGNUP_BONUS_MICRO` | `100000` |
| `PUBLIC_URL` | 部署后得到的 `https://xxx.leapcell.dev`（支付回调用） |

可选：`EPAY_GATEWAY` / `EPAY_PID` / `EPAY_KEY`（易支付）、`COMMISSION_RATE=0.1`。

### 4. 部署并访问

点 Deploy，完成后得到 `https://xxx.leapcell.dev`，打开即落地页，`/app` 为控制台。

## 重要限制

- **Serverless 模式**：只有 `/tmp` 可写，服务无状态，请求结束实例可能回收。SQLite 数据（余额、订单、密钥）不保证保留，只适合演示。
- **Persistent 模式**：支持本地文件系统持久化、长连接/后台任务，按运行时间计费；要正式售卖请选 Persistent 模式并把 `DB_FILE` 设为 `/data/relay.db`。
- 冷启动约 250ms（Serverless 空闲 30 分钟后）。
- 免费计划有请求数/项目数等额度，以官网当前文档为准。
