#!/usr/bin/env bash
# ============================================================
#  API Relay — 免费 VPS 一键部署
#  适用：Oracle Always Free / 阿里云学生机 / 腾讯云轻量 / 任意 Linux
#  用法：scp -r api-relays root@你的IP:/root/  然后在 VPS 上：
#        bash deploy-vps.sh
# ============================================================
set -euo pipefail
cd "$(dirname "$0")"

YELLOW='\033[33m'; GREEN='\033[32m'; RED='\033[31m'; CYAN='\033[36m'
info()  { echo -e "${CYAN}[*]${NC} $*"; }
ok()    { echo -e "${GREEN}[✓]${NC} $*"; }
die()   { echo -e "${RED}[✗]${NC} $*"; exit 1; }

[ "$(id -u)" = "0" ] || die "请用 root 运行（bash deploy-vps.sh）"

# ---------- 1. 系统检查 ----------
info "检查系统环境"
command -v docker >/dev/null 2>&1 || { info "未检测到 docker，安装中…"; }
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
ok "docker 就绪：$(docker --version)"
docker compose version >/dev/null 2>&1 || { die "缺少 docker compose 插件"; }

# ---------- 2. 交互式配置 ----------
echo
echo "================ 配置中转站 ================"

read -r -p "管理令牌 ADMIN_TOKEN（自己定一个长随机串）: " ADMIN_TOKEN
if [ ${#ADMIN_TOKEN} -lt 12 ]; then
  ADMIN_TOKEN="relay-$(head -c 18 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9' | head -c 24)"
  info "令牌太短，已自动生成：${ADMIN_TOKEN}"
fi

UPSTREAMS='[{"name":"deepseek","base":"https://api.deepseek.com/v1","key":"sk-你的key","models":["deepseek-chat","deepseek-reasoner"],"weight":1}]'
info "上游模板（DeepSeek 官方，key 换成你自己的）："
echo "$UPSTREAMS"
read -r -p "按回车用模板，输入 s 跳过（稍后自己填）: " _skip
if [ "${_skip}" != "s" ]; then
  read -r -p "粘贴你的 UPSTREAMS JSON（或回车用模板）: " UPSTREAMS_INPUT
  [ -n "$UPSTREAMS_INPUT" ] && UPSTREAMS="$UPSTREAMS_INPUT"
fi

PRICING='{"deepseek-chat":{"in":0.6,"out":2.4},"deepseek-reasoner":{"in":1.2,"out":4.0},"*":{"in":3,"out":12}}'
info "售价模板（美元/百万 tokens，1.5~2 倍加成）："
echo "$PRICING"
read -r -p "按回车用模板，输入 s 跳过: " _skip2
if [ "${_skip2}" != "s" ]; then
  read -r -p "粘贴你的 PRICING JSON（或回车用模板）: " PRICING_INPUT
  [ -n "$PRICING_INPUT" ] && PRICING="$PRICING_INPUT"
fi

read -r -p "站点名（回车默认 Relay API）: " SITE_NAME
[ -n "$SITE_NAME" ] || SITE_NAME="Relay API"

# ---------- 3. 写 .env ----------
cat > .env <<EOF
ADMIN_TOKEN=${ADMIN_TOKEN}
UPSTREAMS=${UPSTREAMS}
PRICING=${PRICING}
SITE_NAME=${SITE_NAME}
SITE_TAGLINE=一个密钥，接入主流大模型。OpenAI 兼容，按量计费。
EOF
ok "配置已写入 .env（密钥不入库，chmod 600）"
chmod 600 .env

# ---------- 4. 启动 ----------
info "构建镜像并启动容器…"
docker compose up -d --build

info "等待服务就绪…"
for i in $(seq 1 20); do
  sleep 2
  if curl -sf http://127.0.0.1:8787/health >/dev/null 2>&1; then
    ok "服务已就绪"
    break
  fi
  [ "$i" = 20 ] && die "服务 40 秒未就绪，查看日志：docker compose logs"
done

# ---------- 5. 自检 ----------
IP=$(curl -s --max-time 5 https://api.ipify.org || echo "你的VPS_IP")
echo
echo "================ 部署完成 ================"
ok "地址：http://${IP}:8787"
ok "管理后台：curl http://${IP}:8787/admin/stats -H \"Authorization: Bearer ${ADMIN_TOKEN}\""
echo
echo "创建第一个客户账号："
echo "  curl -X POST http://${IP}:8787/admin/keys \\"
echo "    -H \"Authorization: Bearer ${ADMIN_TOKEN}\" \\"
echo "    -d '{\"name\":\"alice\",\"credit_usd\":1}'"
echo
info "下一步：把 8787 端口放行（ufw allow 8787），之后接域名+HTTPS 见 VPS.md"
