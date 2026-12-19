/**
 * 免费服务器版入口：同一份 src/index.js，用 node:sqlite 冒充 D1。
 * 用户在 Cloudflare Workers 和免费 VPS（Oracle Always Free 等）之间随时切换，代码零改动。
 *
 * 运行：node server/serve.mjs
 * 依赖：Node 22.5+（自带 node:sqlite，无需编译原生模块）
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import worker from '../src/index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DB_FILE = process.env.DB_FILE || join(HERE, 'relay.db');

// ---------- D1 兼容层 ----------

function makeD1() {
  const db = new DatabaseSync(DB_FILE);
  db.exec('PRAGMA journal_mode = WAL;');

  // 首次运行建表
  const schema = readFileSync(join(HERE, '..', 'schema.sql'), 'utf8');
  db.exec(schema);

  const stmtCache = new Map();

  function prepare(sql) {
    if (!stmtCache.has(sql)) stmtCache.set(sql, db.prepare(sql));
    return stmtCache.get(sql);
  }

  function makeStmt(sql) {
    let bound = [];
    return {
      bind(...args) {
        bound = args;
        return this;
      },
      async first() {
        const row = prepare(sql).get(...bound);
        return row ? { ...row } : null;
      },
      async all() {
        const rows = prepare(sql).all(...bound);
        return { results: rows.map((r) => ({ ...r })) };
      },
      async run() {
        const info = prepare(sql).run(...bound);
        return { meta: { changes: info.changes ?? 0, last_row_id: info.lastInsertRowid ?? 0 } };
      },
      __exec() {
        return this.run();
      },
    };
  }

  return {
    prepare: (sql) => makeStmt(sql),
    batch: async (stmts) => stmts.map((s) => s.__exec()),
  };
}

// ---------- HTTP 服务 ----------

const port = Number(process.env.PORT || 8787);
const server = (await import('node:http')).createServer(
  async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
    const request = new Request(url.toString(), {
      method: req.method,
      headers: req.headers,
      body,
    });

    const pending = [];
    const ctx = {
      waitUntil: (p) => pending.push(p),
      passThroughOnException: () => {},
    };

    // 环境变量从进程环境读取，与 wrangler 的 env 对应
    const env = {
      DB: makeD1(),
      UPSTREAMS: process.env.UPSTREAMS || '',
      PRICING: process.env.PRICING || '',
      ALIASES: process.env.ALIASES || '',
      ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
      SITE_NAME: process.env.SITE_NAME || 'Relay API',
      SITE_TAGLINE: process.env.SITE_TAGLINE || '',
      INJECT_STREAM_USAGE: process.env.INJECT_STREAM_USAGE || '1',
    };

    try {
      const out = await worker.fetch(request, env, ctx);
      const buf = await out.arrayBuffer();
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(buf));
    } catch (e) {
      const fs = await import('node:fs');
      fs.appendFileSync('/tmp/err-stack.log', (e && e.stack) || String(e) + '\n---\n');
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(e && e.message) } }));
    } finally {
      await Promise.allSettled(pending);
    }
  }
);

server.listen(port, () => {
  console.log(`API Relay 运行中：http://127.0.0.1:${port}`);
  console.log(`数据库：${DB_FILE}`);
});

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
