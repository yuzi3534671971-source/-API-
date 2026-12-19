# 免费托管与免费域名可选方案

## 托管平台（当前手机网络实测可达）

| 平台 | 免费内容 | 登录门槛 | 默认域名 | 能否跑本项目 |
| --- | --- | --- | --- | --- |
| Render | 免费 Web Service | GitHub / 邮箱 | `xxx.onrender.com` | 可以（Node 24，免费盘重启会丢 SQLite 数据） |
| Zeabur | 免费计划 | GitHub | `xxx.zeabur.app` | 可以（Docker/Node） |
| Vercel / Netlify | 静态 + Serverless | GitHub / 邮箱 | `xxx.vercel.app` / `xxx.netlify.app` | 只适合放落地页 |
| Surge.sh | 纯静态 | 邮箱 + 密码 | `xxx.surge.sh` | 只适合放落地页 |
| Netlify Drop | 纯静态拖拽上传 | 可先免登录 | 随机 `*.netlify.app` | 只适合放落地页 |

> Hugging Face Spaces 当前网络不可达（连接超时）；Cloudflare / Replit 后台对脚本返回 403，浏览器可尝试。

## 免费域名

| 服务 | 后缀 | 门槛 | 热度 |
| --- | --- | --- | --- |
| DigitalPlat FreeDomain | `.dpdns.org` `.us.kg` `.qzz.io` `.xx.kg` `.qd.je` | DigitalPlat One 账号；注册时姓名必须含空格（如 `Guan Jialong`） | GitHub 21.1 万星 |
| DuckDNS | `xxx.duckdns.org` | GitHub / Google / Twitter 登录 | 老牌动态域名 |
| FreeDNS (afraid.org) | 多种共享后缀 | 邮箱注册 | 老牌免费 DNS |
| is-a.dev / js.org | `xxx.is-a.dev` / `xxx.js.org` | GitHub 提交 PR | 开发者社区 |

## 最省事路径

1. 把 `api-relay` 推到 GitHub 仓库（公开或私有均可）。
2. Render → New → Web Service → 连接仓库；Build Command：`npm install --omit=dev`；Start Command：`node server/index.mjs`；在 Environment 里填 `ADMIN_EMAIL`、`ADMIN_PASSWORD`、`UPSTREAMS`、`PRICING`（值见 `.env.example`）。
3. 部署完拿到 `https://api-relay-xxxx.onrender.com`，这就是可用的免费域名。
4. 想要更好记的域名：在 DuckDNS 或 DigitalPlat 注册一个，DNS 里加 CNAME 指向 `api-relay-xxxx.onrender.com`（DigitalPlat 需要把 NS 托管到 Cloudflare 等 DNS 服务商）。
5. 注意：Render 免费实例 15 分钟无访问会休眠，首次访问慢几秒；免费磁盘重启后 SQLite 数据会清空，正式运营需换付费磁盘或外部数据库。

## 只上架落地页（最快）

```bash
npx surge ./web your-name.surge.sh
```

按提示输入邮箱和密码即可创建账号并上传。
