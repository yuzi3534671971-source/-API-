# 免费服务器版镜像：同一份 worker 代码跑在任意 Linux VPS
FROM node:24-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com || true

COPY src/ ./src/
COPY schema.sql ./schema.sql
COPY server/ ./server/

ENV PORT=8787
ENV DB_FILE=/data/relay.db
ENV INJECT_STREAM_USAGE=1

EXPOSE 8787

VOLUME ["/data"]

CMD ["node", "server/serve.mjs"]
