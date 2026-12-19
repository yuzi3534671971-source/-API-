/**
 * 本地测试台：内存 D1 + 假上游，直接调用 worker 的 fetch。
 * 目的：在部署前证明鉴权 / 计费 / 流式 usage / 故障切换都是对的。
 * 运行：node test/run.mjs
 */
import http from 'node:http';
import worker from '../src/index.js';

/* ------------------------------ 内存版 D1 ------------------------------ */

function makeDB() {
  const users = new Map();
  const usage = [];

  const exec = (sql, args, mode) => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.includes('SELECT * FROM users WHERE api_key = ?')) {
      const u = users.get(args[0]);
      return u ? { ...u } : null;
    }

    if (s.includes('INSERT INTO users')) {
      const [api_key, name, balance, rpm, created_at] = args;
      users.set(api_key, { api_key, name, balance, spent: 0, rpm, disabled: 0, created_at });
      return { meta: { changes: 1 } };
    }

    if (s.includes('UPDATE users SET balance = MAX(0, balance - ?)')) {
      const [cost, , key] = args;
      const u = users.get(key);
      if (!u) return { meta: { changes: 0 } };
      u.balance = Math.max(0, u.balance - cost);
      u.spent += cost;
      return { meta: { changes: 1 } };
    }

    if (s.includes('UPDATE users SET balance = MAX(0, balance + ?)')) {
      const [delta, key] = args;
      const u = users.get(key);
      if (!u) return { meta: { changes: 0 } };
      u.balance = Math.max(0, u.balance + delta);
      return { meta: { changes: 1 } };
    }

    if (s.includes('UPDATE users SET disabled = ?')) {
      const [disabled, key] = args;
      const u = users.get(key);
      if (!u) return { meta: { changes: 0 } };
      u.disabled = disabled;
      return { meta: { changes: 1 } };
    }

    if (s.includes('INSERT INTO usage_log')) {
      const [api_key, model, upstream, pt, ct, cost, status, ms, created_at] = args;
      usage.push({ api_key, model, upstream, pt, ct, cost, status, ms, created_at });
      return { meta: { changes: 1, last_row_id: usage.length } };
    }

    if (s.includes('FROM users ORDER BY')) {
      return { results: [...users.values()].sort((a, b) => b.created_at - a.created_at) };
    }

    if (s.includes('SELECT COUNT(*) AS requests')) {
      const since = args[0];
      const rows = usage.filter((r) => r.created_at >= since);
      return {
        requests: rows.length,
        pt: rows.reduce((n, r) => n + r.pt, 0),
        ct: rows.reduce((n, r) => n + r.ct, 0),
        revenue: rows.reduce((n, r) => n + r.cost, 0),
        errors: rows.filter((r) => r.status >= 400).length,
      };
    }

    throw new Error('未实现 SQL: ' + s.slice(0, 90));
  };

  const stmt = (sql, args) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => exec(sql, args, 'first'),
    all: async () => exec(sql, args, 'all'),
    run: async () => exec(sql, args, 'run'),
    __exec: async () => exec(sql, args, 'run'),
  });

  return {
    prepare: (sql) => stmt(sql, []),
    batch: async (stmts) => stmts.map((x) => x.__exec()),
    _users: users,
    _usage: usage,
  };
}

/* ------------------------------ 假上游 ------------------------------ */

function startUpstream({ fail = false, label = 'good' } = {}) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (fail) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom' } }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {}

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const chunks = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 200 } })}\n\n`,
          'data: [DONE]\n\n',
        ];
        let i = 0;
        const tick = () => {
          if (i >= chunks.length) return res.end();
          res.write(chunks[i++]);
          setTimeout(tick, 5);
        };
        tick();
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-test',
          object: 'chat.completion',
          model: body.model || 'm1',
          choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
          _label: label,
        })
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/* ------------------------------ 测试工具 ------------------------------ */

let pass = 0;
let failCount = 0;

function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    failCount++;
    console.log(`  ✗ ${name}${extra ? ' → ' + JSON.stringify(extra) : ''}`);
  }
}

const BASE = 'https://relay.test';

function makeEnv(db, upstreams, extra = {}) {
  return {
    DB: db,
    UPSTREAMS: JSON.stringify(upstreams),
    PRICING: JSON.stringify({ m1: { in: 2, out: 10 }, '*': { in: 3, out: 12 } }),
    ALIASES: JSON.stringify({ 'gpt-4o-mini': 'm1' }),
    ADMIN_TOKEN: 'admin-secret',
    SITE_NAME: 'Test Relay',
    ...extra,
  };
}

async function call(env, path, { method = 'GET', key, body, admin } = {}) {
  const headers = {};
  if (key) headers.authorization = `Bearer ${key}`;
  if (admin) headers.authorization = `Bearer ${admin}`;
  if (body) headers['content-type'] = 'application/json';
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException: () => {} };
  const req = new Request(BASE + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(req, env, ctx);
  const text = await res.text();
  await Promise.all(pending);
  return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

/* ------------------------------ 主流程 ------------------------------ */

console.log('\n=== API Relay 本地自测 ===\n');

const good = await startUpstream({ label: 'good' });
const bad = await startUpstream({ fail: true, label: 'bad' });

// 固定随机数，让 fail 上游（高 weight）排在前，从而强制走故障切换分支
Math.random = () => 0.99;

const db = makeDB();
const upstreams = [
  { name: 'good', base: `http://127.0.0.1:${good.port}/v1`, key: 'k-good', models: ['m1', '*'], weight: 1 },
  { name: 'bad', base: `http://127.0.0.1:${bad.port}/v1`, key: 'k-bad', models: ['*'], weight: 100 },
];
const env = makeEnv(db, upstreams);

// 1. 无密钥
let r = await call(env, '/v1/chat/completions', { method: 'POST', body: { model: 'm1', messages: [] } });
ok(r.status === 401, '无密钥返回 401', r.status);

// 2. 管理接口鉴权
r = await call(env, '/admin/users', { admin: 'wrong' });
ok(r.status === 401, '错误管理令牌返回 401', r.status);

// 3. 创建用户
r = await call(env, '/admin/keys', { method: 'POST', admin: 'admin-secret', body: { name: 'alice', credit_usd: 1 } });
const key = r.json && r.json.api_key;
ok(r.status === 201 && typeof key === 'string' && key.startsWith('sk-relay-'), '创建用户成功', r.json);

// 4. 模型列表
r = await call(env, '/v1/models', { key });
ok(r.status === 200 && r.json.data.some((m) => m.id === 'm1'), '模型列表包含 m1', r.json);

// 5. 非流式请求（bad 上游 500 → 自动切 good）
r = await call(env, '/v1/chat/completions', {
  method: 'POST',
  key,
  body: { model: 'm1', messages: [{ role: 'user', content: '你好' }] },
});
ok(r.status === 200 && r.json.choices, '非流式请求成功（跳过故障上游）', r.status);
const expected1 = 1000 * 2 + 500 * 10; // 7000 微美元
const u1 = db._users.get(key);
ok(u1.balance === 1_000_000 - expected1, '非流式计费正确', { balance: u1.balance, expected: 1_000_000 - expected1 });
const balAfterFirst = u1.balance;

// 6. 流式请求 + usage 抽取
r = await call(env, '/v1/chat/completions', {
  method: 'POST',
  key,
  body: { model: 'm1', stream: true, messages: [{ role: 'user', content: '你好' }] },
});
ok(r.status === 200 && r.text.includes('data: [DONE]'), '流式透传正常', r.status);
const expected2 = 100 * 2 + 200 * 10; // 2200
const u2 = db._users.get(key);
ok(u2.balance === balAfterFirst - expected2, '流式按 usage 计费正确', { balance: u2.balance, expected: balAfterFirst - expected2 });

// 7. 别名解析
r = await call(env, '/v1/chat/completions', {
  method: 'POST',
  key,
  body: { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
});
ok(r.status === 200 && r.json.model === 'm1', '别名 gpt-4o-mini → m1', r.json && r.json.model);

// 8. 上游通配：未单列的模型也能透传，按 "*" 兜底价计费（防止漏配）
const before8 = db._users.get(key).balance;
r = await call(env, '/v1/chat/completions', {
  method: 'POST',
  key,
  body: { model: 'no-such-model', messages: [] },
});
const wildcardCost = 1000 * 3 + 500 * 12; // 按 "*" 价：3000 + 6000
ok(
  r.status === 200 && db._users.get(key).balance === before8 - wildcardCost,
  '通配模型按 "*" 兜底价计费',
  { status: r.status, balance: db._users.get(key).balance, expected: before8 - wildcardCost }
);

// 9. 余额耗尽
db._users.get(key).balance = 0;
r = await call(env, '/v1/chat/completions', { method: 'POST', key, body: { model: 'm1', messages: [] } });
ok(r.status === 402, '余额为 0 返回 402', r.status);

// 10. 充值
r = await call(env, '/admin/topup', { method: 'POST', admin: 'admin-secret', body: { api_key: key, usd: 2 } });
ok(r.status === 200 && r.json.balance_usd === 2, '充值后余额 $2', r.json);

// 11. 统计接口
r = await call(env, '/admin/stats', { admin: 'admin-secret' });
ok(r.status === 200 && r.json.requests === 4, '用量账本记录 4 笔', r.json);

// 12. 落地页与健康检查
r = await call(env, '/health');
ok(r.status === 200 && r.json.ok === true && r.json.upstreams === 2, '健康检查', r.json);
r = await call(env, '/');
ok(r.status === 200 && r.text.includes('Test Relay'), '落地页渲染');

// 13. 停用账户
await call(env, '/admin/disable', { method: 'POST', admin: 'admin-secret', body: { api_key: key, disabled: true } });
r = await call(env, '/v1/models', { key });
ok(r.status === 403, '停用后返回 403', r.status);

good.server.close();
bad.server.close();

console.log(`\n结果：${pass} 通过 / ${failCount} 失败\n`);
process.exit(failCount ? 1 : 0);
