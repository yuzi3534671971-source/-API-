# 免费 VPS 上架指南

同一份代码（`src/index.js`）在 Cloudflare Workers 和免费 VPS 之间零改动切换。
本指南覆盖：选机器 → 安全加固 → 一键部署 → 免费域名 → HTTPS → 备份。

## 1. 选一台免费机器

| 平台 | 配置 | 特点 | 适合 |
| --- | --- | --- | --- |
| **Oracle Cloud Always Free** | 4 核 ARM / 24 GB / 200 GB | 最慷慨，但注册要外币卡，热门区（东京/首尔）常抢不到 | 首选，够用到几千用户 |
| 阿里云学生机 | 2 核 2 GB | 国内延迟低，需学生认证，99 元/年不算免费但极便宜 | 面向国内用户的站 |
| 腾讯云轻量试用 | 2 核 2 GB / 50 GB | 每月送试用额度 | 临时练手 |
| Google Cloud e2-micro | 0.25 核 1 GB | 永久免费，但只有美国区，内存小 | 只够跑轻量版 |
| Railway / Render 免费档 | 512 MB | PaaS，免运维，睡眠策略限制 | 不想碰 Linux 时 |

**建议**：面向国内用户选阿里云学生机（延迟最低）；面向海外或自己练手选 Oracle。
内存 1 GB 起步即可——本服务单进程常驻内存约 60–100 MB。

## 2. 安全加固（部署前必做）

```bash
# 1) 用密钥登录，禁用密码登录
ssh-keygen -t ed25519            # 本机生成密钥
ssh-copy-id root@你的IP
ssh root@你的IP
nano /etc/ssh/sshd_config        # 设置 PasswordAuthentication no
systemctl restart ssh

# 2) 防火墙只放 22 和 8787
ufw allow 22 && ufw allow 8787 && ufw enable

# 3) 系统更新
apt update && apt upgrade -y
```

> 不要把 ADMIN_TOKEN 放在命令历史里（`history` 会留痕），
> 脚本已把它写进 `.env`（权限 600），这是正确姿势。

## 3. 一键部署

把整个 `api-relay` 目录上传到 VPS，然后：

```bash
bash deploy-vps.sh
```

脚本自动：安装 Docker → 引导你填管理令牌/上游/售价 → 构建镜像 → 启动容器 → 自检健康接口 → 打印客户创建命令。

**低内存机器不想装 Docker**（省 300 MB 内存），用 systemd 直跑 Node：

```bash
apt install -y nodejs          # Ubuntu 自带 Node 18+；要 24 用 nodesource
mkdir -p /opt/api-relay/data
# 编辑 systemd/api-relay.service 里的 CHANGE_ME，复制到 /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now api-relay
journalctl -u api-relay -f      # 看日志
```

## 4. 免费域名（两种方式）

### 方式 A：零配置即时域名（推荐先用这个）

nip.io / is-a.dev 这类服务**根据 IP 自动生成域名**，不用注册任何东西：

```
http://你的IP:8787  →  http://8787.你的IP.nip.io
```

把 IP 换成你的 VPS IP 即可。适合先跑起来引流，之后再换正式域名。

### 方式 B：正式域名 + HTTPS

1. 买一个便宜域名（`.top`/`.xyz` 首年约 ¥10）
2. DNS 托管到 Cloudflare（免费）
3. 用 Caddy 自动签 HTTPS 证书，一条配置搞定：

```bash
apt install -y caddy
cat > /etc/caddy/Caddyfile <<'EOF'
api.你的域名.com {
    reverse_proxy 127.0.0.1:8787
}
EOF
systemctl reload caddy
```

Caddy 会自动申请并续期 Let's Encrypt 证书，80/443 由它接管，
`deploy-vps.sh` 里 `ufw allow 8787` 就够，不需要再开端口。
如果域名在国内解析慢，把 Cloudflare 的 SSL 模式设为 **Full (strict)**。

## 5. 备份与监控

```bash
# 每天备份数据库（crontab -e）
0 4 * * * docker exec api-relay node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/data/relay.db');db.exec('VACUUM INTO \"/data/backup-\$(date +%F).db\"')" && docker cp api-relay:/data/backup-$(date +%F).db /root/relay-backup/
```

或更简单的整卷快照：Oracle 控制台对整机做快照（免费档每月 2 次）。

监控就靠管理接口：

```bash
curl -s http://你的域名/admin/stats -H "Authorization: Bearer $ADMIN_TOKEN"
# 24h 请求数 / token 总量 / 营收（美元）/ 错误数
```

日志：`docker compose logs -f`，错误率突然升高通常是上游挂了——
本服务会自动切换上游并冷却 20–60 秒，错误数回落即自愈。

## 6. 从 Cloudflare Workers 迁回 VPS（或反向）

代码完全一致（`src/index.js`），差异只在入口：

| | Workers 入口 | VPS 入口 |
| --- | --- | --- |
| HTTP | `export default { fetch }` | `server/serve.mjs`（node:http 包装） |
| 数据库 | D1（`env.DB`） | node:sqlite（同一套 prepare/bind/first/all/run 接口） |

数据迁移：D1 导出 `wrangler d1 export`，SQLite 直接导入即可（两边都是 SQLite）。
实操建议：**先在 VPS 跑通引流，付费用户起来后再迁 Workers**——
Workers 免费额度按请求数计费，用户量上来后成本不可控；
VPS 固定成本可控，且不受单请求 10 ms CPU 限制。
