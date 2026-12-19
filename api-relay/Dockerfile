FROM node:24-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com || true
COPY src/ ./src/
COPY server/ ./server/
COPY web/ ./web/
COPY schema.sql ./schema.sql
ENV PORT=8787
ENV DB_FILE=/data/relay.db
EXPOSE 8787
VOLUME ["/data"]
CMD ["node", "server/index.mjs"]
