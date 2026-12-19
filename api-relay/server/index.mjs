/**
 * API Relay — 完整单进程服务（Node 24 + node:sqlite）
 * 模块：认证 / 中转 / 计费 / 签到 / 支付 / 分销(T2T2C) / 探活 / 静态前端
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------ 配置 ------------------------------ */

function loadDotEnv() {
  const p = join(process.cwd(), '.env');
  if (!existsSync(p)) return;
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(k in process.env)) process.env[k] = v;
  }
}
loadDotEnv();

const env = process.env;
const parseJson = (raw, fallback) => {
  if (raw == null || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return fallback; }
};

const CFG = {
  port: Number(env.PORT || 8787),
  dbFile: env.DB_FILE || join(ROOT, 'data', 'relay.db'),
  adminEmail: env.ADMIN_EMAIL || '',
  adminPassword: env.ADMIN_PASSWORD || '',
  adminToken: env.ADMIN_TOKEN || '',
  siteName: env.SITE_NAME || 'Relay API',
  siteTagline: env.SITE_TAGLINE || '一个密钥，接入主流大模型。OpenAI 兼容，按量计费。',
  signupBonusMicro: Number(env.SIGNUP_BONUS_MICRO ?? 100000),
  mockPay: env.MOCK_PAY === '1',
  epayGateway: (env.EPAY_GATEWAY || '').replace(/\/+$/, ''),
  epayPid: env.EPAY_PID || '',
  epayKey: env.EPAY_KEY || '',
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  commissionRate: Number(env.COMMISSION_RATE ?? 0.1),
  freeDailyRequests: Number(env.FREE_DAILY_REQUESTS ?? 100),
  freeRpm: Number(env.FREE_RPM ?? 20),
  defaultRpm: Number(env.DEFAULT_RPM ?? 30),
  maxTokensCap: Number(env.MAX_TOKENS_CAP ?? 32768),
  defaultMaxTokens: Number(env.DEFAULT_MAX_TOKENS ?? 1024),
  freeBalanceCap: Number(env.FREE_BALANCE_CAP_MICRO ?? 5000000),
  probeEnabled: env.PROBE_ENABLED !== '0',
  probeIntervalMs: Number(env.PROBE_INTERVAL_MS ?? 300000),
  probeMaxTokens: Number(env.PROBE_MAX_TOKENS ?? 16),
  injectStreamUsage: env.INJECT_STREAM_USAGE !== '0',
};

/* ------------------------------ 数据库 ------------------------------ */

mkdirSync(dirname(CFG.dbFile), { recursive: true });
const db = new DatabaseSync(CFG.dbFile);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA busy_timeout = 5000;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec(readFileSync(join(ROOT, 'schema.sql'), 'utf8'));

const now = () => Date.now();
const tx = (fn) => {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
};

const UPSTREAMS = (() => {
  const raw = parseJson(env.UPSTREAMS, null);
  let list = Array.isArray(raw) ? raw : [];
  if (!list.length) {
    list = [{ name: 'pollinations', base: 'https://text.pollinations.ai/openai', key: '', models: ['openai'], weight: 1 }];
  }
  const out = [];
  for (const u of list) {
    if (!u || !u.base) continue;
    const keys = [];
    if (Array.isArray(u.keys)) for (const k of u.keys) if (typeof k === 'string' && k.trim()) keys.push(k.trim());
    if (typeof u.key === 'string') for (const k of u.key.split(',')) if (k.trim()) keys.push(k.trim());
    if (!keys.length && u.key !== '') continue;
    out.push({
      name: String(u.name || new URL(u.base).host),
      base: String(u.base).replace(/\/+$/, ''),
      keys,
      models: Array.isArray(u.models) && u.models.length ? u.models.map(String) : ['*'],
      weight: Math.max(0.01, Number(u.weight) || 1),
    });
  }
  return out;
})();

/* ------------------------------ 种子数据 ------------------------------ */

function seed() {
  const count = db.prepare('SELECT COUNT(*) AS c FROM pricing').get().c;
  if (count === 0) {
    const p = parseJson(env.PRICING, null);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO pricing (model, price_in_micro, price_out_micro, cost_in_micro, cost_out_micro, context, free_eligible, enabled, updated_at) VALUES (?,?,?,?,?,?,?,1,?)'
    );
    if (p && typeof p === 'object') {
      for (const [model, row] of Object.entries(p)) {
        if (model === '*' || !row) continue;
        ins.run(
          model,
          Math.round(Number(row.in || 0)),
          Math.round(Number(row.out || 0)),
          Math.round(Number(row.cost_in ?? row.in ?? 0)),
          Math.round(Number(row.cost_out ?? row.out ?? 0)),
          Number(row.context || 0),
          row.free_eligible === 0 ? 0 : 1,
          now()
        );
      }
    } else {
      const set = new Set();
      for (const u of UPSTREAMS) for (const m of u.models) if (m !== '*') set.add(m);
      for (const m of set) ins.run(m, 0, 0, 0, 0, 0, 1, now());
    }
  }

  const pkgs = parseJson(env.PACKAGES, null) || [
    { id: 'p10', title: '¥10 体验包', amount_fen: 1000, credit_micro: 10000000 },
    { id: 'p50', title: '¥50 标准包', amount_fen: 5000, credit_micro: 55000000 },
    { id: 'p100', title: '¥100 专业包', amount_fen: 10000, credit_micro: 115000000 },
  ];
  if (db.prepare('SELECT COUNT(*) AS c FROM packages').get().c === 0) {
    const ins = db.prepare('INSERT OR IGNORE INTO packages (id, title, amount_fen, credit_micro, active, sort) VALUES (?,?,?,?,1,?)');
    pkgs.forEach((p, i) => ins.run(String(p.id), String(p.title), Math.round(p.amount_fen), Math.round(p.credit_micro), i));
  }

  if (CFG.adminEmail && CFG.adminPassword && !db.prepare("SELECT 1 FROM accounts WHERE role='admin' LIMIT 1").get()) {
    db.prepare('INSERT OR IGNORE INTO accounts (email, password_hash, role, commission_rate, invite_code, created_at) VALUES (?,?,?,?,?,?)')
      .run(CFG.adminEmail.toLowerCase(), hashPassword(CFG.adminPassword), 'admin', CFG.commissionRate, randomCode(8), now());
  }
}

/* ------------------------------ 工具 ------------------------------ */

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const randomHex = (n = 24) => crypto.randomBytes(n).toString('hex');
const randomCode = (n = 8) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(n);
  return [...b].map((x) => chars[x % chars.length]).join('');
};
function hashPassword(pw) {
  const salt = randomHex(16);
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3) return false;
  const calc = crypto.scryptSync(pw, parts[1], 32).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(parts[2], 'hex'));
}
const shanghaiDate = (ts) => new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
const dayAdd = (date, n) => new Date(Date.parse(date + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, x-api-key, x-admin-token, idempotency-key',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

function json(res, status, data, extra = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra });
  res.end(JSON.stringify(data));
}
function errBody(message, type = 'invalid_request_error', code = null) {
  return { error: { message, type, code, param: null } };
}
function sendErr(res, status, message, type, code) {
  json(res, status, errBody(message, type, code));
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); }
  catch { throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }); }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const COOKIE_SECURE = env.COOKIE_SECURE === '1';
function setSessionCookie(res, token, maxAgeSec = 30 * 86400) {
  const c = `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${COOKIE_SECURE ? '; Secure' : ''}`;
  res.setHeader('set-cookie', c);
}

function createSession(accountId) {
  const token = randomHex(24);
  db.prepare('INSERT INTO sessions (token, account_id, expires_at, created_at) VALUES (?,?,?,?)')
    .run(token, accountId, now() + 30 * 86400 * 1000, now());
  return token;
}

function getAccount(req) {
  const sid = parseCookies(req).sid;
  if (!sid) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token=?').get(sid);
  if (!s || s.expires_at < now()) return null;
  const a = db.prepare('SELECT * FROM accounts WHERE id=?').get(s.account_id);
  if (!a || a.status !== 'active') return null;
  return a;
}

function publicAccount(a) {
  return {
    id: a.id,
    email: a.email,
    role: a.role,
    balance_micro: a.balance_micro,
    free_balance_micro: a.free_balance_micro,
    frozen_micro: a.frozen_micro,
    spent_micro: a.spent_micro,
    commission_micro: a.commission_micro,
    commission_rate: a.commission_rate,
    invite_code: a.invite_code,
    streak: a.streak,
    makeup_cards: a.makeup_cards,
    first_call_at: a.first_call_at,
    created_at: a.created_at,
  };
}

/* ------------------------------ 限流 ------------------------------ */

const buckets = new Map();
function rateLimited(key, limit) {
  if (!limit || limit <= 0) return false;
  const t = now();
  const b = buckets.get(key);
  if (!b || t - b.start >= 60000) {
    buckets.set(key, { start: t, n: 1 });
    if (buckets.size > 5000) for (const [k, v] of buckets) if (t - v.start >= 60000) buckets.delete(k);
    return false;
  }
  b.n += 1;
  return b.n > limit;
}

/* ------------------------------ 上游与冷却 ------------------------------ */

const cooldown = new Map();
const isCooling = (id) => {
  const until = cooldown.get(id);
  if (!until) return false;
  if (until <= now()) { cooldown.delete(id); return false; }
  return true;
};
const markCooling = (id, ms) => cooldown.set(id, now() + ms);

function candidatesFor(model) {
  const list = [];
  for (const u of UPSTREAMS) {
    if (!(u.models.includes('*') || u.models.includes(model))) continue;
    if (!u.keys.length) {
      const id = `${u.name}#free`;
      if (!isCooling(id)) list.push({ u, key: '', id, score: Math.random() ** (1 / u.weight) });
      continue;
    }
    u.keys.forEach((k, i) => {
      const id = `${u.name}#${i}`;
      if (!isCooling(id)) list.push({ u, key: k, id, score: Math.random() ** (1 / u.weight) });
    });
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

/* ------------------------------ 计费 ------------------------------ */

function priceRow(model) {
  return db.prepare('SELECT * FROM pricing WHERE model=? AND enabled=1').get(model) || null;
}

function releaseHold(accountId, hold) {
  if (hold > 0) db.prepare('UPDATE accounts SET frozen_micro = MAX(0, frozen_micro - ?) WHERE id=?').run(hold, accountId);
}

function insertLedger(accountId, bucket, type, amount, balanceAfter, refType, refId, idem, note) {
  db.prepare(
    `INSERT INTO ledger (account_id, bucket, type, amount_micro, balance_after, ref_type, ref_id, idempotency_key, note, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?)`
  ).run(accountId, bucket, type, amount, balanceAfter, refType || null, refId || null, idem, note || null, now());
}

function settleUsage({ accountId, keyId, requestId, model, upstream, price, promptTokens, completionTokens, cachedTokens, estimated, stream, status, latencyMs, hold }) {
  const revenue = Math.max(0, Math.round(promptTokens * price.price_in_micro + completionTokens * price.price_out_micro));
  const cost = Math.max(0, Math.round(promptTokens * price.cost_in_micro + completionTokens * price.cost_out_micro));
  tx(() => {
    if (db.prepare('SELECT 1 FROM usage_log WHERE request_id=?').get(requestId)) return;
    let freeUsed = 0, paidUsed = 0;
    if (revenue > 0) {
      let left = revenue;
      const grants = db.prepare(
        "SELECT id, remaining_micro FROM credit_grants WHERE account_id=? AND status='active' AND expires_at>? AND remaining_micro>0 ORDER BY expires_at ASC, id ASC"
      ).all(accountId, now());
      for (const g of grants) {
        if (left <= 0) break;
        const use = Math.min(g.remaining_micro, left);
        db.prepare(
          "UPDATE credit_grants SET remaining_micro = remaining_micro - ?, status = CASE WHEN remaining_micro - ? = 0 THEN 'used' ELSE 'active' END WHERE id=? AND remaining_micro >= ?"
        ).run(use, use, g.id, use);
        left -= use;
        freeUsed += use;
      }
      paidUsed = left;
    }
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
    const paidDeduct = Math.min(paidUsed, acc.balance_micro);
    db.prepare(
      'UPDATE accounts SET free_balance_micro = MAX(0, free_balance_micro - ?), balance_micro = balance_micro - ?, frozen_micro = MAX(0, frozen_micro - ?), spent_micro = spent_micro + ? WHERE id=?'
    ).run(freeUsed, paidDeduct, hold, revenue, accountId);
    const acc2 = db.prepare('SELECT balance_micro, free_balance_micro FROM accounts WHERE id=?').get(accountId);
    db.prepare(
      `INSERT INTO usage_log (request_id, account_id, key_id, model, upstream, prompt_tokens, cached_tokens, completion_tokens,
        price_in_micro, price_out_micro, cost_in_micro, cost_out_micro, revenue_micro, cost_micro, status, estimated, stream, latency_ms, day, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      requestId, accountId, keyId, model, upstream, promptTokens, cachedTokens || 0, completionTokens,
      price.price_in_micro, price.price_out_micro, price.cost_in_micro, price.cost_out_micro,
      revenue, cost, status, estimated ? 1 : 0, stream ? 1 : 0, latencyMs, shanghaiDate(now()), now()
    );
    if (freeUsed > 0) insertLedger(accountId, 'free', 'consume', -freeUsed, acc2.free_balance_micro, 'usage', requestId, `usage:${requestId}:free`, model);
    if (paidDeduct > 0) insertLedger(accountId, 'paid', 'consume', -paidDeduct, acc2.balance_micro, 'usage', requestId, `usage:${requestId}:paid`, model);
    if (!acc.first_call_at) db.prepare('UPDATE accounts SET first_call_at=? WHERE id=?').run(now(), accountId);
  });
}

/* ------------------------------ 中转网关 ------------------------------ */

function extractApiKey(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = req.headers['x-api-key'];
  return alt ? String(alt).trim() : '';
}

function estimateTokens(chars) {
  return Math.max(1, Math.ceil(chars / 1.2));
}

async function meterSSE(stream, counter) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let chars = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j.usage && typeof j.usage === 'object') counter.usage = j.usage;
          const d = j.choices && j.choices[0] && j.choices[0].delta;
          if (d && typeof d.content === 'string') chars += d.content.length;
          if (j.choices && j.choices[0] && typeof j.choices[0].text === 'string') chars += j.choices[0].text.length;
        } catch {}
      }
    }
  } catch (e) { console.error('meterSSE', e && e.message); }
  counter.chars = chars;
}

async function handleRelay(req, res, url) {
  const path = url.pathname;
  const keyPlain = extractApiKey(req);
  if (!keyPlain) return sendErr(res, 401, '缺少 API 密钥（Authorization: Bearer sk-relay-...）', 'authentication_error');

  const keyRow = db.prepare(
    `SELECT k.id AS key_id, k.rpm, k.status AS key_status, a.*
     FROM api_keys k JOIN accounts a ON a.id = k.account_id
     WHERE k.key_hash = ?`
  ).get(sha256(keyPlain));
  if (!keyRow) return sendErr(res, 401, 'API 密钥无效', 'authentication_error');
  if (keyRow.key_status !== 'active' || keyRow.status !== 'active') return sendErr(res, 403, '账户或密钥已停用', 'permission_error');

  if (path === '/v1/models' && req.method === 'GET') {
    const rows = db.prepare('SELECT model FROM pricing WHERE enabled=1 ORDER BY model').all();
    return json(res, 200, { object: 'list', data: rows.map((r) => ({ id: r.model, object: 'model', created: 0, owned_by: 'relay' })) });
  }

  const started = now();
  const requestId = crypto.randomUUID();
  const ct = req.headers['content-type'] || '';
  let payload = null;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    if (ct.includes('application/json')) {
      try { payload = await readJson(req, 4 * 1024 * 1024); }
      catch { return sendErr(res, 400, '请求体不是合法 JSON'); }
    }
  }
  const model = payload && typeof payload.model === 'string' ? payload.model.trim() : '';
  if (!model) return sendErr(res, 400, '缺少 model 字段');

  const price = priceRow(model);
  if (!price) return sendErr(res, 404, `模型 ${model} 不存在或未启用`, 'invalid_request_error', 'model_not_found');

  // 请求参数校验
  const stream = payload.stream === true;
  let maxTokens = Number(payload.max_tokens ?? payload.max_completion_tokens ?? CFG.defaultMaxTokens);
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) maxTokens = CFG.defaultMaxTokens;
  maxTokens = Math.min(Math.floor(maxTokens), CFG.maxTokensCap);
  const promptChars = Array.isArray(payload.messages)
    ? payload.messages.reduce((n, m) => n + String(m && m.content ? m.content : '').length, 0)
    : 0;

  // 限速
  if (rateLimited(`key:${keyRow.key_id}`, keyRow.rpm || CFG.defaultRpm)) {
    return sendErr(res, 429, `请求过于频繁（限制 ${keyRow.rpm || CFG.defaultRpm} 次/分钟）`, 'rate_limit_error', 'rate_limit_exceeded');
  }
  const freeOnly = keyRow.balance_micro <= 0;
  if (freeOnly) {
    if (!price.free_eligible) return sendErr(res, 402, '该模型不支持免费额度，请先充值', 'insufficient_quota', 'free_model_only');
    if (rateLimited(`free:${keyRow.id}`, CFG.freeRpm)) return sendErr(res, 429, '免费额度请求过于频繁', 'rate_limit_error', 'rate_limit_exceeded');
    const today = shanghaiDate(now());
    const used = db.prepare('SELECT COUNT(*) AS c FROM usage_log WHERE account_id=? AND day=?').get(keyRow.id, today).c;
    if (used >= CFG.freeDailyRequests) return sendErr(res, 429, '今日免费额度请求次数已用完', 'rate_limit_error', 'free_daily_limit');
  }

  // 预扣
  const hold = Math.max(1, estimateTokens(promptChars) * price.price_in_micro + maxTokens * price.price_out_micro);
  const holdRes = db.prepare(
    'UPDATE accounts SET frozen_micro = frozen_micro + ? WHERE id=? AND status=? AND balance_micro + free_balance_micro - frozen_micro >= ?'
  ).run(hold, keyRow.id, 'active', hold);
  if (holdRes.changes !== 1) return sendErr(res, 402, '余额不足，请充值或签到领取免费额度', 'insufficient_quota', 'insufficient_balance');

  const candidates = candidatesFor(model);
  if (!candidates.length) { releaseHold(keyRow.id, hold); return sendErr(res, 503, `模型 ${model} 暂时没有可用上游，请稍后重试`, 'server_error', 'no_upstream'); }

  const maxTry = Math.min(candidates.length, 3);
  let lastErr = '';
  for (let i = 0; i < maxTry; i++) {
    const cand = candidates[i];
    const headers = new Headers();
    if (cand.key) {
      const safe = [...cand.key].map((c) => (c.charCodeAt(0) > 255 ? '?' : c)).join('');
      headers.set('authorization', `Bearer ${safe}`);
    }
    headers.set('content-type', 'application/json');
    const clone = { ...payload, model };
    if (CFG.injectStreamUsage && clone.stream === true && clone.stream_options !== false) {
      clone.stream_options = { ...(clone.stream_options || {}), include_usage: true };
    }
    const upUrl = cand.u.base + path.replace(/^\/v1/, '') + (url.search || '');
    let up;
    try {
      up = await fetch(upUrl, { method: req.method, headers, body: JSON.stringify(clone), signal: AbortSignal.timeout(180000) });
    } catch (e) {
      markCooling(cand.id, 30000); lastErr = e && e.message; continue;
    }
    if (up.status === 429 || up.status >= 500) {
      markCooling(cand.id, up.status === 429 ? 60000 : 20000);
      lastErr = `upstream ${cand.u.name} ${up.status}`;
      try { await up.body?.cancel(); } catch {}
      continue;
    }

    if (stream && up.ok && up.body) {
      res.writeHead(200, {
        ...CORS,
        'content-type': up.headers.get('content-type') || 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        'x-request-id': requestId,
      });
      const reader = up.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let chars = 0;
      let usage = null;
      let clientGone = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const text = dec.decode(value, { stream: true });
          if (!clientGone) { try { res.write(value); } catch { clientGone = true; } }
          buf += text;
          let idx;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const pl = line.slice(5).trim();
            if (!pl || pl === '[DONE]') continue;
            try {
              const j = JSON.parse(pl);
              if (j.usage && typeof j.usage === 'object') usage = j.usage;
              const d = j.choices && j.choices[0] && j.choices[0].delta;
              if (d && typeof d.content === 'string') chars += d.content.length;
            } catch {}
          }
        }
      } catch (e) { lastErr = e && e.message; }
      if (!clientGone) res.end();
      const pt = Number(usage?.prompt_tokens ?? estimateTokens(promptChars));
      const ct2 = Number(usage?.completion_tokens ?? Math.min(maxTokens, Math.max(1, Math.ceil(chars / 1.6))));
      settleUsage({
        accountId: keyRow.id, keyId: keyRow.key_id, requestId, model, upstream: cand.u.name, price,
        promptTokens: pt, completionTokens: ct2, cachedTokens: Number(usage?.prompt_tokens_details?.cached_tokens || 0),
        estimated: !usage, stream: true, status: 200, latencyMs: now() - started, hold,
      });
      return;
    }

    const text = await up.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    if (up.ok && body && body.error) { lastErr = 'upstream error body'; markCooling(cand.id, 20000); continue; }
    const usage = body && body.usage ? body.usage : null;
    if (up.ok) {
      const pt = Number(usage?.prompt_tokens ?? estimateTokens(promptChars));
      const ct2 = Number(usage?.completion_tokens ?? Math.max(1, Math.ceil(text.length / 3.5)));
      settleUsage({
        accountId: keyRow.id, keyId: keyRow.key_id, requestId, model, upstream: cand.u.name, price,
        promptTokens: pt, completionTokens: ct2, cachedTokens: Number(usage?.prompt_tokens_details?.cached_tokens || 0),
        estimated: !usage, stream: false, status: up.status, latencyMs: now() - started, hold,
      });
    } else {
      releaseHold(keyRow.id, hold);
    }
    res.writeHead(up.status, {
      ...CORS,
      'content-type': up.headers.get('content-type') || 'application/json; charset=utf-8',
      'x-request-id': requestId,
    });
    res.end(text);
    return;
  }

  releaseHold(keyRow.id, hold);
  console.error('all upstreams failed', lastErr);
  return sendErr(res, 502, `上游暂不可用（${lastErr || '无可用节点'}），请稍后重试`, 'server_error', 'upstream_error');
}

/* ------------------------------ 认证接口 ------------------------------ */

function originOf(req) {
  if (CFG.publicUrl) return CFG.publicUrl;
  return `http://${req.headers.host || 'localhost'}`;
}

function createApiKey(accountId, name = 'default', rpm = CFG.defaultRpm) {
  const plain = 'sk-relay-' + randomHex(20);
  db.prepare('INSERT INTO api_keys (key_hash, key_prefix, key_last4, account_id, name, rpm, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(sha256(plain), plain.slice(0, 15), plain.slice(-4), accountId, name, rpm, now());
  return plain;
}

function findKeyByPlain(plain) {
  return db.prepare('SELECT * FROM api_keys WHERE key_hash=?').get(sha256(plain));
}

async function apiAuthRegister(req, res) {
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const invite = String(b.invite_code || '').trim().toUpperCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendErr(res, 400, '邮箱格式不正确');
  if (password.length < 6) return sendErr(res, 400, '密码至少 6 位');
  if (rateLimited(`reg:${req.socket.remoteAddress}`, 10)) return sendErr(res, 429, '注册过于频繁，请稍后再试', 'rate_limit_error');

  let reseller = null;
  if (invite) reseller = db.prepare("SELECT * FROM accounts WHERE invite_code=? AND role IN ('reseller','admin')").get(invite);

  try {
    const r = db.prepare(
      'INSERT INTO accounts (email, password_hash, role, reseller_id, created_at) VALUES (?,?,?,?,?)'
    ).run(email, hashPassword(password), 'user', reseller ? reseller.id : null, now());
    const accountId = Number(r.lastInsertRowid);
    const plainKey = createApiKey(accountId, 'default');
    if (CFG.signupBonusMicro > 0) {
      tx(() => {
        db.prepare('UPDATE accounts SET balance_micro = balance_micro + ? WHERE id=?').run(CFG.signupBonusMicro, accountId);
        insertLedger(accountId, 'paid', 'bonus', CFG.signupBonusMicro, CFG.signupBonusMicro, 'signup', String(accountId), `bonus:signup:${accountId}`, '注册赠送');
      });
    }
    const token = createSession(accountId);
    setSessionCookie(res, token);
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
    return json(res, 201, { account: publicAccount(acc), api_key: plainKey, base_url: `${originOf(req)}/v1` });
  } catch (e) {
    if (String(e.message || '').includes('UNIQUE')) return sendErr(res, 409, '该邮箱已注册');
    throw e;
  }
}

async function apiAuthLogin(req, res) {
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (rateLimited(`login:${req.socket.remoteAddress}`, 20)) return sendErr(res, 429, '登录尝试过于频繁', 'rate_limit_error');
  const acc = db.prepare('SELECT * FROM accounts WHERE email=?').get(email);
  if (!acc || !verifyPassword(password, acc.password_hash)) return sendErr(res, 401, '邮箱或密码错误', 'authentication_error');
  if (acc.status !== 'active') return sendErr(res, 403, '账户已停用');
  db.prepare('UPDATE accounts SET last_login_at=? WHERE id=?').run(now(), acc.id);
  const token = createSession(acc.id);
  setSessionCookie(res, token);
  return json(res, 200, { account: publicAccount(acc) });
}

/* ------------------------------ 签到 ------------------------------ */

const CHECKIN_TIERS = [500000, 500000, 500000, 500000, 500000, 500000, 1000000];
const FREE_TOKEN_MICRO = 1; // 折算价 ¥1 / 百万 token

function recomputeStreak(accountId, today) {
  const rows = db.prepare(
    'SELECT checkin_date FROM checkin_log WHERE account_id=? AND checkin_date<=? ORDER BY checkin_date DESC LIMIT 60'
  ).all(accountId, today);
  if (!rows.length) return 0;
  let cursor = rows[0].checkin_date === today ? today : dayAdd(today, -1);
  let streak = 0;
  for (const r of rows) {
    if (r.checkin_date === cursor) { streak++; cursor = dayAdd(cursor, -1); }
    else if (r.checkin_date < cursor) break;
  }
  return streak;
}

async function apiCheckin(req, res, account) {
  if (rateLimited(`checkin:${account.id}`, 5)) return sendErr(res, 429, '操作过快，请稍后再试', 'rate_limit_error');
  const date = shanghaiDate(now());
  const result = tx(() => {
    const exists = db.prepare('SELECT * FROM checkin_log WHERE account_id=? AND checkin_date=?').get(account.id, date);
    if (exists) return { already: true, row: exists };
    const prev = db.prepare('SELECT streak FROM checkin_log WHERE account_id=? AND checkin_date=?').get(account.id, dayAdd(date, -1));
    const streak = prev ? prev.streak + 1 : 1;
    const tier = (streak - 1) % 7;
    const tokens = CHECKIN_TIERS[tier];
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account.id);
    let grantId = null;
    let granted = 0;
    if (acc.free_balance_micro + tokens <= CFG.freeBalanceCap) {
      const g = db.prepare(
        "INSERT INTO credit_grants (account_id, source, source_key, tokens_granted, amount_micro, remaining_micro, expires_at, status, created_at) VALUES (?,?,?,?,?,?,?, 'active', ?)"
      ).run(account.id, 'checkin', `checkin:${account.id}:${date}`, tokens, tokens * FREE_TOKEN_MICRO, tokens * FREE_TOKEN_MICRO, now() + 7 * 86400 * 1000, now());
      grantId = Number(g.lastInsertRowid);
      granted = tokens * FREE_TOKEN_MICRO;
      db.prepare('UPDATE accounts SET free_balance_micro = free_balance_micro + ?, streak=?, last_checkin_date=?, makeup_cards = makeup_cards + ? WHERE id=?')
        .run(granted, streak, date, tier === 6 ? 1 : 0, account.id);
      const acc2 = db.prepare('SELECT free_balance_micro FROM accounts WHERE id=?').get(account.id);
      insertLedger(account.id, 'free', 'grant', granted, acc2.free_balance_micro, 'checkin', date, `grant:checkin:${account.id}:${date}`, '每日签到');
    } else {
      db.prepare('UPDATE accounts SET streak=?, last_checkin_date=? WHERE id=?').run(streak, date, account.id);
    }
    const row = db.prepare('INSERT INTO checkin_log (account_id, checkin_date, streak, reward_tokens, reward_micro, grant_id, is_makeup, created_at) VALUES (?,?,?,?,?,?,0,?)')
      .run(account.id, date, streak, tokens, granted, grantId, now());
    return { already: false, streak, tokens, granted, grantId: Number(row.lastInsertRowid) };
  });
  const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account.id);
  return json(res, 200, {
    ok: true,
    already: result.already,
    date,
    streak: result.already ? result.row.streak : result.streak,
    reward_tokens: result.already ? result.row.reward_tokens : result.tokens,
    reward_micro: result.already ? result.row.reward_micro : result.granted,
    free_balance_micro: acc.free_balance_micro,
    makeup_cards: acc.makeup_cards,
  });
}

function checkinStatus(account) {
  const today = shanghaiDate(now());
  const dates = new Set(db.prepare('SELECT checkin_date FROM checkin_log WHERE account_id=? AND checkin_date>=?').all(account.id, dayAdd(today, -6)).map((r) => r.checkin_date));
  const calendar = [];
  for (let i = 6; i >= 0; i--) {
    const d = dayAdd(today, -i);
    calendar.push({ date: d, checked: dates.has(d) });
  }
  const nextTier = ((account.streak) % 7);
  return {
    checked_in_today: dates.has(today),
    date: today,
    streak: account.streak,
    today_reward_tokens: CHECKIN_TIERS[nextTier],
    next_reward_tokens: CHECKIN_TIERS[nextTier],
    makeup_cards: account.makeup_cards,
    calendar,
    free_balance_micro: account.free_balance_micro,
    free_balance_tokens: account.free_balance_micro,
  };
}

async function apiCheckinMakeup(req, res, account) {
  const b = await readJson(req);
  const today = shanghaiDate(now());
  const date = String(b.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendErr(res, 400, '日期格式不正确');
  if (date >= today || date < dayAdd(today, -3)) return sendErr(res, 400, '只能补签最近 3 天内（不含今天）的日期');
  const month = today.slice(0, 7);
  const used = db.prepare("SELECT COUNT(*) AS c FROM checkin_log WHERE account_id=? AND is_makeup=1 AND checkin_date LIKE ?").get(account.id, month + '%').c;
  if (used >= 2) return sendErr(res, 409, '本月补签次数已用完');
  const out = tx(() => {
    if (db.prepare('SELECT 1 FROM checkin_log WHERE account_id=? AND checkin_date=?').get(account.id, date)) return { err: [409, '该日期已签到'] };
    const r = db.prepare('UPDATE accounts SET makeup_cards = makeup_cards - 1 WHERE id=? AND makeup_cards >= 1').run(account.id);
    if (r.changes !== 1) return { err: [409, '补签卡不足'] };
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account.id);
    const streak = recomputeStreak(account.id, today);
    const tokens = CHECKIN_TIERS[(Math.max(streak, 1) - 1) % 7];
    const g = db.prepare(
      "INSERT INTO credit_grants (account_id, source, source_key, tokens_granted, amount_micro, remaining_micro, expires_at, status, created_at) VALUES (?,?,?,?,?,?,?, 'active', ?)"
    ).run(account.id, 'makeup', `makeup:${account.id}:${date}`, tokens, tokens, tokens, now() + 7 * 86400 * 1000, now());
    db.prepare('UPDATE accounts SET free_balance_micro = free_balance_micro + ?, streak=? WHERE id=?').run(tokens, streak, account.id);
    db.prepare('INSERT INTO checkin_log (account_id, checkin_date, streak, reward_tokens, reward_micro, grant_id, is_makeup, created_at) VALUES (?,?,?,?,?,?,1,?)')
      .run(account.id, date, streak, tokens, tokens, Number(g.lastInsertRowid), now());
    const acc2 = db.prepare('SELECT free_balance_micro FROM accounts WHERE id=?').get(account.id);
    insertLedger(account.id, 'free', 'grant', tokens, acc2.free_balance_micro, 'makeup', date, `grant:makeup:${account.id}:${date}`, '补签');
    return { ok: true, streak, tokens };
  });
  if (out.err) return sendErr(res, out.err[0], out.err[1]);
  return json(res, 200, out);
}

/* ------------------------------ 支付 ------------------------------ */

function epaySign(params, key) {
  const keys = Object.keys(params).filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null).sort();
  const str = keys.map((k) => `${k}=${params[k]}`).join('&') + key;
  return md5(str).toLowerCase();
}

function newOrderNo() {
  return 'R' + Date.now().toString(36).toUpperCase() + randomCode(4);
}

function fulfillOrder(orderNo, tradeNo) {
  return tx(() => {
    const o = db.prepare('SELECT * FROM orders WHERE order_no=?').get(orderNo);
    if (!o) return { ok: false, reason: 'not_found' };
    if (o.status === 'fulfilled' || o.status === 'paid') return { ok: true, duplicate: true };
    if (o.status !== 'pending') return { ok: false, reason: 'bad_status' };
    const upd = db.prepare("UPDATE orders SET status='paid', trade_no=?, paid_at=? WHERE order_no=? AND status='pending'").run(tradeNo || null, now(), orderNo);
    if (upd.changes !== 1) return { ok: true, duplicate: true };
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(o.account_id);
    const newBal = acc.balance_micro + o.credit_micro;
    db.prepare('UPDATE accounts SET balance_micro = balance_micro + ? WHERE id=?').run(o.credit_micro, o.account_id);
    insertLedger(o.account_id, 'paid', 'topup', o.credit_micro, newBal, 'order', orderNo, `order:${orderNo}`, o.channel);
    if (o.reseller_id) {
      const rs = db.prepare('SELECT * FROM accounts WHERE id=?').get(o.reseller_id);
      if (rs && rs.commission_rate > 0) {
        const comm = Math.round(o.credit_micro * rs.commission_rate);
        if (comm > 0) {
          db.prepare('UPDATE accounts SET commission_micro = commission_micro + ? WHERE id=?').run(comm, rs.id);
          insertLedger(rs.id, 'commission', 'commission', comm, rs.commission_micro + comm, 'order', orderNo, `commission:${orderNo}`, '分销佣金');
          db.prepare('UPDATE orders SET commission_micro=? WHERE order_no=?').run(comm, orderNo);
        }
      }
    }
    db.prepare("UPDATE orders SET status='fulfilled', fulfilled_at=? WHERE order_no=?").run(now(), orderNo);
    return { ok: true };
  });
}

async function apiCreateOrder(req, res, account) {
  const b = await readJson(req);
  const pkg = db.prepare('SELECT * FROM packages WHERE id=? AND active=1').get(String(b.package_id || ''));
  if (!pkg) return sendErr(res, 400, '套餐不存在');
  const channel = String(b.channel || 'epay_alipay');

  // 30 秒内同套餐 pending 订单复用，防连点
  const recent = db.prepare("SELECT * FROM orders WHERE account_id=? AND package_id=? AND status='pending' AND created_at>? ORDER BY id DESC LIMIT 1")
    .get(account.id, pkg.id, now() - 30000);
  if (recent && recent.expires_at > now()) {
    return json(res, 200, { order_no: recent.order_no, pay_url: recent.pay_url, amount_fen: recent.amount_fen, reused: true });
  }

  const orderNo = newOrderNo();
  let payUrl = null;
  if (channel.startsWith('epay')) {
    if (!CFG.epayGateway || !CFG.epayPid || !CFG.epayKey) return sendErr(res, 503, '支付渠道未配置，请使用卡密兑换或联系管理员');
    const type = channel === 'epay_wxpay' ? 'wxpay' : 'alipay';
    const params = {
      pid: CFG.epayPid,
      type,
      out_trade_no: orderNo,
      notify_url: `${originOf(req)}/api/pay/epay/notify`,
      return_url: `${originOf(req)}/app#orders`,
      name: pkg.title,
      money: (pkg.amount_fen / 100).toFixed(2),
    };
    params.sign = epaySign(params, CFG.epayKey);
    params.sign_type = 'MD5';
    payUrl = `${CFG.epayGateway}/submit.php?${new URLSearchParams(params).toString()}`;
  } else if (channel === 'mock') {
    if (!CFG.mockPay) return sendErr(res, 400, '未开启模拟支付');
    payUrl = `${originOf(req)}/api/pay/mock?order_no=${orderNo}`;
  } else {
    return sendErr(res, 400, '不支持的支付渠道');
  }

  db.prepare(
    "INSERT INTO orders (order_no, account_id, reseller_id, package_id, amount_fen, credit_micro, channel, status, pay_url, created_at, expires_at) VALUES (?,?,?,?,?,?,?, 'pending', ?, ?, ?)"
  ).run(orderNo, account.id, account.reseller_id || null, pkg.id, pkg.amount_fen, pkg.credit_micro, channel, payUrl, now(), now() + 15 * 60000);
  return json(res, 200, { order_no: orderNo, pay_url: payUrl, amount_fen: pkg.amount_fen, reused: false });
}

function handleEpayNotify(req, res, url) {
  const params = {};
  for (const [k, v] of url.searchParams) params[k] = v;
  const raw = JSON.stringify(params);
  let signOk = false;
  try { signOk = params.sign && epaySign(params, CFG.epayKey) === String(params.sign).toLowerCase(); } catch {}
  db.prepare('INSERT INTO pay_notifications (channel, order_no, trade_no, raw, sign_ok, result, received_at) VALUES (?,?,?,?,?,?,?)')
    .run('epay', params.out_trade_no || null, params.trade_no || null, raw, signOk ? 1 : 0, 'received', now());
  if (!signOk) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('fail'); }
  if (params.pid && String(params.pid) !== String(CFG.epayPid)) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('fail'); }
  const o = db.prepare('SELECT * FROM orders WHERE order_no=?').get(String(params.out_trade_no || ''));
  if (!o) { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('fail'); }
  if (String(params.money) !== (o.amount_fen / 100).toFixed(2)) {
    db.prepare('UPDATE pay_notifications SET result=? WHERE id=(SELECT MAX(id) FROM pay_notifications)').run('amount_mismatch');
    res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('fail');
  }
  if (params.trade_status && params.trade_status !== 'TRADE_SUCCESS') {
    res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('success');
  }
  const r = fulfillOrder(o.order_no, params.trade_no || null);
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end(r.ok ? 'success' : 'fail');
}

async function apiRedeem(req, res, account) {
  const b = await readJson(req);
  const code = String(b.code || '').trim().toUpperCase();
  if (!code) return sendErr(res, 400, '请输入卡密');
  const out = tx(() => {
    const r = db.prepare("UPDATE redeem_codes SET status='used', used_by=?, used_at=? WHERE code=? AND status='unused' AND (expires_at IS NULL OR expires_at > ?)")
      .run(account.id, now(), code, now());
    if (r.changes !== 1) return { err: [404, '卡密无效或已被使用'] };
    const c = db.prepare('SELECT * FROM redeem_codes WHERE code=?').get(code);
    const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(account.id);
    db.prepare('UPDATE accounts SET balance_micro = balance_micro + ? WHERE id=?').run(c.credit_micro, account.id);
    insertLedger(account.id, 'paid', 'topup', c.credit_micro, acc.balance_micro + c.credit_micro, 'redeem', code, `redeem:${code}`, '卡密兑换');
    db.prepare(
      "INSERT INTO orders (order_no, account_id, reseller_id, package_id, amount_fen, credit_micro, channel, status, created_at, expires_at, paid_at, fulfilled_at) VALUES (?,?,?,?,?,?, 'redeem', 'fulfilled', ?, ?, ?, ?)"
    ).run('RD' + randomCode(10), account.id, account.reseller_id || null, 'redeem', 0, c.credit_micro, now(), now(), now(), now());
    return { ok: true, credit_micro: c.credit_micro, balance_micro: acc.balance_micro + c.credit_micro };
  });
  if (out.err) return sendErr(res, out.err[0], out.err[1]);
  return json(res, 200, out);
}

/* ------------------------------ 模型探活 ------------------------------ */

function insertProbe(model, upstream, ts, ok, httpStatus, errorCode, ttft, total, tokens, tps) {
  db.prepare(
    'INSERT INTO model_probes (model, upstream, ts, ok, http_status, error_code, ttft_ms, total_ms, completion_tokens, tokens_per_sec) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).run(model, upstream, ts, ok ? 1 : 0, httpStatus || null, errorCode || null, ttft || null, total || null, tokens || 0, tps || null);
}

async function probeModel(model) {
  const cands = candidatesFor(model);
  if (!cands.length) { insertProbe(model, 'none', now(), false, 503, 'no_upstream', null, null, 0, null); return; }
  const cand = cands[Math.floor(Math.random() * cands.length)];
  const t0 = now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const headers = { 'content-type': 'application/json' };
    if (cand.key) headers.authorization = 'Bearer ' + cand.key;
    const up = await fetch(cand.u.base + '/chat/completions', {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: CFG.probeMaxTokens, stream: true, stream_options: { include_usage: true } }),
    });
    if (!up.ok || !up.body) {
      clearTimeout(timer);
      insertProbe(model, cand.u.name, t0, false, up.status, 'http_' + up.status, null, null, 0, null);
      markCooling(cand.id, 30000);
      return;
    }
    const reader = up.body.getReader();
    const dec = new TextDecoder();
    let buf = '', ttft = null, chars = 0, usage = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const pl = line.slice(5).trim();
        if (!pl || pl === '[DONE]') continue;
        try {
          const j = JSON.parse(pl);
          if (j.usage) usage = j.usage;
          const d = j.choices && j.choices[0] && j.choices[0].delta;
          if (d && typeof d.content === 'string' && d.content.length) {
            if (ttft === null) ttft = now() - t0;
            chars += d.content.length;
          }
        } catch {}
      }
    }
    clearTimeout(timer);
    const total = now() - t0;
    const comp = Number(usage?.completion_tokens ?? Math.max(1, Math.ceil(chars / 2)));
    const genMs = Math.max(1, total - (ttft ?? total));
    const tps = ttft === null ? 0 : Number((comp / (genMs / 1000)).toFixed(1));
    insertProbe(model, cand.u.name, t0, true, up.status, null, ttft ?? total, total, comp, tps);
  } catch (e) {
    clearTimeout(timer);
    insertProbe(model, cand.u.name, t0, false, 0, e.name === 'AbortError' ? 'timeout' : 'network', null, null, 0, null);
  }
}

let probing = false;
async function runProbes() {
  if (probing) return;
  probing = true;
  try {
    const models = db.prepare('SELECT model FROM pricing WHERE enabled=1 ORDER BY model').all().map((r) => r.model);
    for (let i = 0; i < models.length; i += 2) {
      await Promise.all(models.slice(i, i + 2).map((m) => probeModel(m)));
    }
    const cutoff = now() - 3 * 86400 * 1000;
    db.prepare('DELETE FROM model_probes WHERE ts < ?').run(cutoff);
  } catch (e) { console.error('probe error', e && e.message); }
  finally { probing = false; }
}

function percentile(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.floor((s.length - 1) * p));
  return s[i];
}

function modelStatusData(windowMs = 3600000) {
  const t = now();
  const rows = db.prepare('SELECT model FROM pricing WHERE enabled=1 ORDER BY model').all();
  const out = [];
  for (const { model } of rows) {
    const probes = db.prepare('SELECT ts, ok, ttft_ms, tokens_per_sec FROM model_probes WHERE model=? AND ts>=? ORDER BY ts ASC').all(model, t - windowMs);
    const recent = db.prepare('SELECT ok FROM model_probes WHERE model=? ORDER BY ts DESC LIMIT 3').all(model);
    const samples = probes.length;
    const okProbes = probes.filter((p) => p.ok === 1);
    const ttfts = okProbes.map((p) => p.ttft_ms).filter((x) => x != null);
    const tpss = okProbes.map((p) => p.tokens_per_sec).filter((x) => x != null);
    const uptime = samples ? okProbes.length / samples : null;
    const p50 = percentile(ttfts, 0.5);
    const p95 = percentile(ttfts, 0.95);
    const avgTps = tpss.length ? Number((tpss.reduce((a, b) => a + b, 0) / tpss.length).toFixed(1)) : null;
    let status = 'unknown';
    if (samples > 0) {
      const last3Fail = recent.length === 3 && recent.every((r) => r.ok === 0);
      if (last3Fail || uptime < 0.5) status = 'down';
      else if (uptime < 0.9 || (p95 && p95 > 5000) || (avgTps != null && avgTps < 5)) status = 'degraded';
      else status = 'up';
    }
    let speed = null;
    if (p50 != null && avgTps != null) {
      if (p50 <= 500 && avgTps >= 60) speed = 'ultra';
      else if (p50 <= 1500 && avgTps >= 30) speed = 'fast';
      else if (p50 <= 3500 && avgTps >= 12) speed = 'medium';
      else speed = 'slow';
    }
    // 最近 12 个 5 分钟桶的 p50 ttft
    const spark = [];
    for (let b = 11; b >= 0; b--) {
      const start = t - (b + 1) * 300000;
      const end = t - b * 300000;
      const vals = db.prepare('SELECT ttft_ms FROM model_probes WHERE model=? AND ts>=? AND ts<? AND ok=1 AND ttft_ms IS NOT NULL').all(model, start, end).map((x) => x.ttft_ms);
      spark.push(vals.length ? percentile(vals, 0.5) : null);
    }
    const price = db.prepare('SELECT * FROM pricing WHERE model=?').get(model);
    out.push({
      model, status, speed, samples,
      ttft_p50_ms: p50, ttft_p95_ms: p95, tps_avg: avgTps,
      uptime_pct: uptime == null ? null : Math.round(uptime * 1000) / 10,
      last_probe_at: probes.length ? probes[probes.length - 1].ts : null,
      spark,
      price_in_micro: price.price_in_micro, price_out_micro: price.price_out_micro,
      free_eligible: !!price.free_eligible,
    });
  }
  const summary = {
    total: out.length,
    up: out.filter((x) => x.status === 'up').length,
    degraded: out.filter((x) => x.status === 'degraded').length,
    down: out.filter((x) => x.status === 'down').length,
    unknown: out.filter((x) => x.status === 'unknown').length,
  };
  return { updated_at: t, summary, models: out };
}

/* ------------------------------ 其他 API ------------------------------ */

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const account = getAccount(req);

  // ---- 公开 ----
  if (method === 'GET' && p === '/api/public/site') {
    const pricing = db.prepare('SELECT model, price_in_micro, price_out_micro, free_eligible FROM pricing WHERE enabled=1 ORDER BY model').all();
    const packages = db.prepare('SELECT * FROM packages WHERE active=1 ORDER BY sort').all();
    const st = modelStatusData(3600000);
    return json(res, 200, {
      site_name: CFG.siteName, tagline: CFG.siteTagline,
      pricing: pricing.map((x) => ({ model: x.model, price_in_micro: x.price_in_micro, price_out_micro: x.price_out_micro, free_eligible: !!x.free_eligible })),
      packages, summary: st.summary, models: st.models,
      mock_pay: CFG.mockPay, epay_enabled: !!(CFG.epayGateway && CFG.epayPid && CFG.epayKey),
    });
  }
  if (method === 'GET' && p === '/api/models/status') {
    const win = url.searchParams.get('window') === '24h' ? 24 * 3600000 : 3600000;
    return json(res, 200, modelStatusData(win));
  }
  if (method === 'GET' && p.startsWith('/api/models/') && p.endsWith('/metrics')) {
    const model = decodeURIComponent(p.slice('/api/models/'.length, -'/metrics'.length));
    const range = url.searchParams.get('range') === '24h' ? 24 : 1;
    const t = now();
    const series = [];
    for (let b = range * 12 - 1; b >= 0; b--) {
      const start = t - (b + 1) * 300000, end = t - b * 300000;
      const rows = db.prepare('SELECT ok, ttft_ms, tokens_per_sec FROM model_probes WHERE model=? AND ts>=? AND ts<?').all(model, start, end);
      const ok = rows.filter((r) => r.ok === 1);
      const ttfts = ok.map((r) => r.ttft_ms).filter((x) => x != null);
      series.push({
        t: start,
        samples: rows.length,
        ttft_p50_ms: percentile(ttfts, 0.5),
        tps_avg: ok.length ? Number((ok.reduce((a, r) => a + (r.tokens_per_sec || 0), 0) / ok.length).toFixed(1)) : null,
        uptime_pct: rows.length ? Math.round((ok.length / rows.length) * 1000) / 10 : null,
      });
    }
    return json(res, 200, { model, series });
  }

  // ---- 认证 ----
  if (method === 'POST' && p === '/api/auth/register') return apiAuthRegister(req, res);
  if (method === 'POST' && p === '/api/auth/login') return apiAuthLogin(req, res);
  if (method === 'POST' && p === '/api/auth/logout') {
    const sid = parseCookies(req).sid;
    if (sid) db.prepare('DELETE FROM sessions WHERE token=?').run(sid);
    res.setHeader('set-cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return json(res, 200, { ok: true });
  }

  // ---- 以下都需要登录 ----
  if (p.startsWith('/api/pay/epay/notify')) return handleEpayNotify(req, res, url);
  if (method === 'GET' && p === '/api/pay/mock') {
    if (!CFG.mockPay) return sendErr(res, 404, 'Not found');
    const orderNo = url.searchParams.get('order_no') || '';
    const r = fulfillOrder(orderNo, 'MOCK' + randomCode(8));
    res.writeHead(302, { location: `/app#orders${r.ok ? '?paid=' + encodeURIComponent(orderNo) : ''}` });
    return res.end();
  }

  if (!account) return sendErr(res, 401, '请先登录', 'authentication_error');

  // 同源校验（CSRF 轻量防护）
  if (method !== 'GET' && req.headers.origin) {
    try {
      const o = new URL(req.headers.origin);
      if (o.host !== req.headers.host) return sendErr(res, 403, '跨站请求被拒绝');
    } catch {}
  }

  if (method === 'GET' && p === '/api/me') return json(res, 200, { account: publicAccount(account) });

  // ---- 签到 ----
  if (method === 'GET' && p === '/api/checkin/status') return json(res, 200, checkinStatus(account));
  if (method === 'POST' && p === '/api/checkin') return apiCheckin(req, res, account);
  if (method === 'POST' && p === '/api/checkin/makeup') return apiCheckinMakeup(req, res, account);

  // ---- Key ----
  if (method === 'GET' && p === '/api/keys') {
    const rows = db.prepare('SELECT id, key_prefix, key_last4, name, status, rpm, created_at, last_used_at FROM api_keys WHERE account_id=? ORDER BY id DESC').all(account.id);
    return json(res, 200, { keys: rows.map((k) => ({ ...k, masked: `${k.key_prefix}…${k.key_last4}` })) });
  }
  if (method === 'POST' && p === '/api/keys') {
    const b = await readJson(req);
    const name = String(b.name || 'default').slice(0, 40);
    const plain = createApiKey(account.id, name, CFG.defaultRpm);
    const k = findKeyByPlain(plain);
    return json(res, 201, { id: k.id, key: plain, prefix: k.key_prefix, last4: k.key_last4, name, rpm: k.rpm });
  }
  if (method === 'POST' && p.startsWith('/api/keys/') && p.endsWith('/rotate')) {
    const id = Number(p.split('/')[3]);
    const k = db.prepare('SELECT * FROM api_keys WHERE id=? AND account_id=?').get(id, account.id);
    if (!k) return sendErr(res, 404, '密钥不存在');
    const plain = 'sk-relay-' + randomHex(20);
    db.prepare('UPDATE api_keys SET key_hash=?, key_prefix=?, key_last4=? WHERE id=?').run(sha256(plain), plain.slice(0, 15), plain.slice(-4), id);
    return json(res, 200, { id, key: plain, prefix: plain.slice(0, 15) });
  }
  if (method === 'PATCH' && p.startsWith('/api/keys/')) {
    const id = Number(p.split('/')[3]);
    const b = await readJson(req);
    const k = db.prepare('SELECT * FROM api_keys WHERE id=? AND account_id=?').get(id, account.id);
    if (!k) return sendErr(res, 404, '密钥不存在');
    const status = b.status === 'disabled' ? 'disabled' : b.status === 'active' ? 'active' : k.status;
    db.prepare('UPDATE api_keys SET status=?, name=? WHERE id=?').run(status, b.name ? String(b.name).slice(0, 40) : k.name, id);
    return json(res, 200, { ok: true });
  }

  // ---- 模型 ----
  if (method === 'GET' && p === '/api/models') {
    const st = modelStatusData(3600000);
    const map = new Map(st.models.map((m) => [m.model, m]));
    const rows = db.prepare('SELECT * FROM pricing WHERE enabled=1 ORDER BY model').all();
    return json(res, 200, {
      models: rows.map((r) => ({
        model: r.model, price_in_micro: r.price_in_micro, price_out_micro: r.price_out_micro,
        context: r.context, free_eligible: !!r.free_eligible, ...(map.get(r.model) || {}),
      })),
    });
  }

  // ---- 用量与钱包 ----
  if (method === 'GET' && p === '/api/usage') {
    const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days') || 7)));
    const since = now() - days * 86400000;
    const summary = db.prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS prompt_tokens, COALESCE(SUM(completion_tokens),0) AS completion_tokens,
              COALESCE(SUM(revenue_micro),0) AS revenue_micro, COALESCE(SUM(cost_micro),0) AS cost_micro
       FROM usage_log WHERE account_id=? AND created_at>=?`
    ).get(account.id, since);
    const daily = db.prepare(
      `SELECT day, COUNT(*) AS requests, COALESCE(SUM(revenue_micro),0) AS revenue_micro,
              COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens
       FROM usage_log WHERE account_id=? AND created_at>=? GROUP BY day ORDER BY day`
    ).all(account.id, since);
    const recent = db.prepare(
      `SELECT request_id, model, upstream, prompt_tokens, completion_tokens, revenue_micro, status, stream, latency_ms, created_at
       FROM usage_log WHERE account_id=? ORDER BY id DESC LIMIT 50`
    ).all(account.id);
    return json(res, 200, { summary, daily, recent });
  }
  if (method === 'GET' && p === '/api/wallet') {
    const grants = db.prepare("SELECT id, source, tokens_granted, amount_micro, remaining_micro, expires_at, status, created_at FROM credit_grants WHERE account_id=? ORDER BY expires_at ASC LIMIT 50").all(account.id);
    const ledger = db.prepare('SELECT id, bucket, type, amount_micro, balance_after, note, ref_type, ref_id, created_at FROM ledger WHERE account_id=? ORDER BY id DESC LIMIT 50').all(account.id);
    return json(res, 200, { grants, ledger });
  }
  if (method === 'GET' && p === '/api/onboarding') {
    return json(res, 200, {
      has_key: !!db.prepare('SELECT 1 FROM api_keys WHERE account_id=? AND status=? LIMIT 1').get(account.id, 'active'),
      first_call_at: account.first_call_at || null,
      base_url: `${originOf(req)}/v1`,
    });
  }

  // ---- 支付/订单 ----
  if (method === 'GET' && p === '/api/packages') {
    return json(res, 200, { packages: db.prepare('SELECT * FROM packages WHERE active=1 ORDER BY sort').all(), mock_pay: CFG.mockPay, epay_enabled: !!(CFG.epayGateway && CFG.epayPid && CFG.epayKey) });
  }
  if (method === 'POST' && p === '/api/orders') return apiCreateOrder(req, res, account);
  if (method === 'GET' && p === '/api/orders') {
    const rows = db.prepare('SELECT order_no, package_id, amount_fen, credit_micro, channel, status, created_at, paid_at, expires_at FROM orders WHERE account_id=? ORDER BY id DESC LIMIT 100').all(account.id);
    return json(res, 200, { orders: rows });
  }
  if (method === 'GET' && p.startsWith('/api/orders/')) {
    const no = decodeURIComponent(p.slice('/api/orders/'.length));
    const o = db.prepare('SELECT order_no, package_id, amount_fen, credit_micro, channel, status, created_at, paid_at, expires_at FROM orders WHERE order_no=? AND account_id=?').get(no, account.id);
    if (!o) return sendErr(res, 404, '订单不存在');
    return json(res, 200, o);
  }
  if (method === 'POST' && p === '/api/redeem') return apiRedeem(req, res, account);

  // ---- 分销（T2T2C）----
  if (method === 'GET' && p === '/api/reseller/summary') {
    const customers = db.prepare('SELECT COUNT(*) AS c FROM accounts WHERE reseller_id=?').get(account.id).c;
    const paid = db.prepare("SELECT COALESCE(SUM(commission_micro),0) AS s FROM orders WHERE reseller_id=? AND status='fulfilled'").get(account.id).s;
    const pending = db.prepare("SELECT COALESCE(SUM(amount_micro),0) AS s FROM withdrawals WHERE account_id=? AND status='pending'").get(account.id).s;
    return json(res, 200, {
      is_reseller: account.role === 'reseller' || account.role === 'admin',
      invite_code: account.invite_code,
      commission_rate: account.commission_rate,
      commission_micro: account.commission_micro,
      total_commission_micro: paid,
      pending_withdraw_micro: pending,
      customers,
    });
  }
  if (method === 'GET' && p === '/api/reseller/customers') {
    const rows = db.prepare('SELECT email, created_at, spent_micro FROM accounts WHERE reseller_id=? ORDER BY id DESC LIMIT 200').all(account.id);
    return json(res, 200, { customers: rows });
  }
  if (method === 'POST' && p === '/api/reseller/withdraw') {
    const b = await readJson(req);
    const amount = Math.floor(Number(b.amount_micro || 0));
    if (!Number.isFinite(amount) || amount <= 0) return sendErr(res, 400, '金额不正确');
    const out = tx(() => {
      const r = db.prepare('UPDATE accounts SET commission_micro = commission_micro - ? WHERE id=? AND commission_micro >= ?').run(amount, account.id, amount);
      if (r.changes !== 1) return { err: [400, '可提现佣金不足'] };
      const w = db.prepare('INSERT INTO withdrawals (account_id, amount_micro, status, created_at) VALUES (?,?,?,?)').run(account.id, amount, 'pending', now());
      const acc = db.prepare('SELECT commission_micro FROM accounts WHERE id=?').get(account.id);
      insertLedger(account.id, 'commission', 'withdraw', -amount, acc.commission_micro, 'withdrawal', String(w.lastInsertRowid), `withdraw:${w.lastInsertRowid}`, '提现申请');
      return { ok: true, id: Number(w.lastInsertRowid) };
    });
    if (out.err) return sendErr(res, out.err[0], out.err[1]);
    return json(res, 200, out);
  }

  // ---- 管理员 ----
  const isAdmin = account.role === 'admin' || (CFG.adminToken && req.headers['x-admin-token'] === CFG.adminToken);
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin) return sendErr(res, 403, '需要管理员权限', 'permission_error');

    if (method === 'GET' && p === '/api/admin/stats') {
      const todayStart = Date.parse(shanghaiDate(now()) + 'T00:00:00+08:00');
      const orders = db.prepare("SELECT COUNT(*) AS c, COALESCE(SUM(amount_fen),0) AS fen FROM orders WHERE status IN ('paid','fulfilled') AND paid_at>=?").get(todayStart);
      const usage = db.prepare('SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens, COALESCE(SUM(revenue_micro),0) AS revenue_micro, COALESCE(SUM(cost_micro),0) AS cost_micro FROM usage_log WHERE created_at>=?').get(todayStart);
      const users = db.prepare('SELECT COUNT(*) AS c FROM accounts').get().c;
      return json(res, 200, {
        today_orders: orders.c, today_revenue_fen: orders.fen,
        today_requests: usage.requests, today_tokens: usage.tokens,
        today_revenue_micro: usage.revenue_micro, today_cost_micro: usage.cost_micro,
        users,
      });
    }
    if (method === 'GET' && p === '/api/admin/users') {
      const rows = db.prepare('SELECT id, email, role, status, balance_micro, free_balance_micro, spent_micro, commission_micro, reseller_id, created_at FROM accounts ORDER BY id DESC LIMIT 200').all();
      return json(res, 200, { users: rows });
    }
    if (method === 'GET' && p === '/api/admin/orders') {
      const rows = db.prepare('SELECT order_no, account_id, reseller_id, package_id, amount_fen, credit_micro, commission_micro, channel, status, created_at, paid_at FROM orders ORDER BY id DESC LIMIT 200').all();
      return json(res, 200, { orders: rows });
    }
    if (method === 'POST' && p === '/api/admin/adjust') {
      const b = await readJson(req);
      const accountId = Number(b.account_id), micro = Math.floor(Number(b.micro || 0));
      if (!accountId || !Number.isFinite(micro) || micro === 0) return sendErr(res, 400, '参数不正确');
      const out = tx(() => {
        const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
        if (!acc) return { err: [404, '账户不存在'] };
        const newBal = Math.max(0, acc.balance_micro + micro);
        db.prepare('UPDATE accounts SET balance_micro=? WHERE id=?').run(newBal, accountId);
        insertLedger(accountId, 'paid', 'adjust', newBal - acc.balance_micro, newBal, 'admin', String(account.id), `adjust:${randomHex(8)}`, String(b.note || '管理员调整'));
        return { ok: true, balance_micro: newBal };
      });
      if (out.err) return sendErr(res, out.err[0], out.err[1]);
      return json(res, 200, out);
    }
    if (method === 'POST' && p === '/api/admin/codes') {
      const b = await readJson(req);
      const count = Math.min(100, Math.max(1, Number(b.count || 1)));
      const credit = Math.floor(Number(b.credit_micro || 0));
      if (!Number.isFinite(credit) || credit <= 0) return sendErr(res, 400, '额度不正确');
      const batch = String(b.batch || 'B' + shanghaiDate(now()).replace(/-/g, ''));
      const codes = [];
      for (let i = 0; i < count; i++) {
        const code = 'RC-' + randomCode(4) + '-' + randomCode(4) + '-' + randomCode(4);
        db.prepare('INSERT INTO redeem_codes (code, batch, credit_micro, status, created_at) VALUES (?,?,?,?,?)').run(code, batch, credit, 'unused', now());
        codes.push(code);
      }
      return json(res, 200, { batch, codes });
    }
    if (method === 'GET' && p === '/api/admin/codes') {
      return json(res, 200, { codes: db.prepare('SELECT code, batch, credit_micro, status, used_by, used_at, created_at FROM redeem_codes ORDER BY created_at DESC LIMIT 200').all() });
    }
    if (method === 'POST' && p === '/api/admin/reseller') {
      const b = await readJson(req);
      const accountId = Number(b.account_id), rate = Number(b.rate ?? CFG.commissionRate);
      const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
      if (!acc) return sendErr(res, 404, '账户不存在');
      const code = acc.invite_code || randomCode(8);
      db.prepare("UPDATE accounts SET role=?, commission_rate=?, invite_code=? WHERE id=?").run('reseller', Math.max(0, Math.min(0.5, rate)), code, accountId);
      return json(res, 200, { ok: true, invite_code: code, commission_rate: rate });
    }
    if (method === 'GET' && p === '/api/admin/withdrawals') {
      return json(res, 200, { withdrawals: db.prepare('SELECT w.*, a.email FROM withdrawals w JOIN accounts a ON a.id=w.account_id ORDER BY w.id DESC LIMIT 200').all() });
    }
    if (method === 'POST' && /^\/api\/admin\/withdrawals\/\d+$/.test(p)) {
      const id = Number(p.split('/').pop());
      const b = await readJson(req);
      const action = b.action === 'paid' ? 'paid' : 'rejected';
      const out = tx(() => {
        const w = db.prepare('SELECT * FROM withdrawals WHERE id=? AND status=?').get(id, 'pending');
        if (!w) return { err: [404, '提现申请不存在或已处理'] };
        db.prepare('UPDATE withdrawals SET status=?, processed_at=? WHERE id=?').run(action, now(), id);
        if (action === 'rejected') {
          const acc = db.prepare('SELECT commission_micro FROM accounts WHERE id=?').get(w.account_id);
          db.prepare('UPDATE accounts SET commission_micro = commission_micro + ? WHERE id=?').run(w.amount_micro, w.account_id);
          insertLedger(w.account_id, 'commission', 'adjust', w.amount_micro, acc.commission_micro + w.amount_micro, 'withdrawal', String(id), `withdraw-reject:${id}`, '提现驳回退回');
        }
        return { ok: true };
      });
      if (out.err) return sendErr(res, out.err[0], out.err[1]);
      return json(res, 200, out);
    }
    if (method === 'POST' && /^\/api\/admin\/orders\/[^/]+\/refund$/.test(p)) {
      const orderNo = decodeURIComponent(p.split('/')[4]);
      const out = tx(() => {
        const o = db.prepare('SELECT * FROM orders WHERE order_no=?').get(orderNo);
        if (!o) return { err: [404, '订单不存在'] };
        if (o.status !== 'fulfilled') return { err: [409, '订单状态不允许退款'] };
        const acc = db.prepare('SELECT * FROM accounts WHERE id=?').get(o.account_id);
        if (acc.balance_micro < o.credit_micro) return { err: [409, '用户余额不足，无法退款'] };
        db.prepare('UPDATE accounts SET balance_micro = balance_micro - ? WHERE id=?').run(o.credit_micro, o.account_id);
        insertLedger(o.account_id, 'paid', 'refund', -o.credit_micro, acc.balance_micro - o.credit_micro, 'order', orderNo, `refund:${orderNo}`, '管理员退款');
        if (o.reseller_id && o.commission_micro > 0) {
          const rs = db.prepare('SELECT * FROM accounts WHERE id=?').get(o.reseller_id);
          const newComm = Math.max(0, rs.commission_micro - o.commission_micro);
          const dec = rs.commission_micro - newComm;
          db.prepare('UPDATE accounts SET commission_micro=? WHERE id=?').run(newComm, o.reseller_id);
          if (dec > 0) insertLedger(o.reseller_id, 'commission', 'adjust', -dec, newComm, 'order', orderNo, `refund-comm:${orderNo}`, '退款扣回佣金');
        }
        db.prepare("UPDATE orders SET status='refunded', refund_fen=?, refunded_at=? WHERE order_no=?").run(o.amount_fen, now(), orderNo);
        return { ok: true };
      });
      if (out.err) return sendErr(res, out.err[0], out.err[1]);
      return json(res, 200, out);
    }
    if (method === 'POST' && p === '/api/admin/probe/run') {
      runProbes().catch(() => {});
      return json(res, 200, { ok: true, started: true });
    }
    return sendErr(res, 404, '未知管理接口');
  }

  return sendErr(res, 404, 'Not found');
}

/* ------------------------------ 静态文件 ------------------------------ */

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, url) {
  let rel = url.pathname;
  if (rel === '/' || rel === '') rel = '/index.html';
  else if (rel === '/app' || rel === '/app/') rel = '/app.html';
  else if (rel === '/admin' || rel === '/admin/') rel = '/app.html';
  const file = join(ROOT, 'web', rel.replace(/^\/+/, ''));
  if (!file.startsWith(join(ROOT, 'web')) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
}

/* ------------------------------ 定时任务 ------------------------------ */

function expireOrders() {
  try {
    db.prepare("UPDATE orders SET status='expired' WHERE status='pending' AND expires_at < ?").run(now());
    db.prepare("UPDATE credit_grants SET status='expired', remaining_micro=0 WHERE status='active' AND expires_at <= ?").run(now());
    db.prepare('UPDATE accounts SET free_balance_micro = COALESCE((SELECT SUM(remaining_micro) FROM credit_grants g WHERE g.account_id=accounts.id AND g.status=? AND g.expires_at>?),0)').run('active', now());
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now());
  } catch (e) { console.error('job error', e && e.message); }
}

/* ------------------------------ 启动 ------------------------------ */

seed();
setInterval(expireOrders, 60000).unref();
if (CFG.probeEnabled) {
  setTimeout(() => runProbes().catch(() => {}), 4000).unref();
  setInterval(() => runProbes().catch(() => {}), CFG.probeIntervalMs).unref();
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (url.pathname.startsWith('/v1/')) return await handleRelay(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, e.status || 500, errBody(e.status ? e.message : '服务器内部错误', 'server_error'));
    else try { res.end(); } catch {}
  }
});

server.listen(CFG.port, () => {
  console.log(`[api-relay] http://127.0.0.1:${CFG.port}  db=${CFG.dbFile}  upstreams=${UPSTREAMS.length}`);
});
