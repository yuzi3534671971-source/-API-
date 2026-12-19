#!/usr/bin/env bash
# 一键部署脚本：检查环境 → 建库 → 建表 → 部署
# 用法：CLOUDFLARE_API_TOKEN=xxx CLOUDFLARE_ACCOUNT_ID=xxx ./deploy.sh
set -euo pipefail

cd "$(dirname "$0")"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
warn()  { printf '\033[33m%s\033[0m\n' "$*"; }

# ---------- 1. 环境检查 ----------
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ]; then
  red "缺少 CLOUDFLARE_API_TOKEN"
  echo "去 https://dash.cloudflare.com/profile/api-tokens 创建（模板 Edit Cloudflare Workers + D1:Edit）"
  exit 1
fi
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  red "缺少 CLOUDFLARE_ACCOUNT_ID（在 Cloudflare 控制台右下角）"
  exit 1
fi

command -v node >/dev/null || { red "未安装 node"; exit 1; }
[ -d node_modules ] || { echo "安装依赖…"; npm install; }

# ---------- 2. 建库 ----------
if grep -q "REPLACE_WITH_YOUR_DATABASE_ID" wrangler.toml; then
  echo "创建 D1 数据库…"
  OUT=$(npx wrangler d1 create api-relay 2>&1 || true)
  echo "$OUT"
  DB_ID=$(echo "$OUT" | grep -oE '"database_id"[^"]*"[^"]+"' | grep -oE '[0-9a-f-]{36}' | head -1)
  if [ -z "$DB_ID" ]; then
    warn "自动解析 database_id 失败。如果库已存在，去控制台复制 id 手动填进 wrangler.toml"
  else
    sed -i.bak "s/REPLACE_WITH_YOUR_DATABASE_ID/$DB_ID/" wrangler.toml
    green "已写入 database_id: $DB_ID"
  fi
else
  echo "已有 database_id，跳过建库"
fi

# ---------- 3. 建表 ----------
echo "初始化表结构…"
npx wrangler d1 execute api-relay --remote --file=./schema.sql

# ---------- 4. 提醒密钥 ----------
if [ -z "${ADMIN_TOKEN:-}" ]; then
  warn "未设置 ADMIN_TOKEN，部署后需要手动执行：npx wrangler secret put ADMIN_TOKEN"
fi
if [ -z "${UPSTREAMS:-}" ]; then
  warn "未设置 UPSTREAMS，部署后需要手动执行：npx wrangler secret put UPSTREAMS"
fi

# ---------- 5. 部署 ----------
echo "部署中…"
npx wrangler deploy

green "完成。访问输出的 workers.dev 地址查看落地页。"
echo "下一步：curl -X POST <地址>/admin/keys -H \"Authorization: Bearer \$ADMIN_TOKEN\" -d '{\"name\":\"alice\",\"credit_usd\":1}'"
