#!/usr/bin/env bash
# 一键启动：首次自动复制 .env.example 为 .env
set -e
cd "$(dirname "$0")"
[ -f .env ] || { cp .env.example .env; echo "已创建 .env，请先修改 ADMIN_EMAIL/ADMIN_PASSWORD/UPSTREAMS/PRICING"; }
node server/index.mjs
