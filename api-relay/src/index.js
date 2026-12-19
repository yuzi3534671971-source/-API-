/**
 * API Relay — OpenAI 兼容中转站
 * 运行时：Cloudflare Workers（无需服务器）
 * 存储：D1（用户 / 余额 / 用量账本）
 *
 * 环境变量：
 *   UPSTREAMS     JSON 数组，上游列表（见 README）
 *   PRICING       JSON 对象，对用户的售价 $/1M tokens
 *   ALIASES       JSON 对象，模型别名映射（可选）
 *   ADMIN_TOKEN   管理接口令牌（secret）
 *   SITE_NAME     站点名（可选）
 *   SITE_TAGLINE  一句话标语（可选）
 *   INJECT_STREAM_USAGE  默认 "1"，流式请求注入 stream_options.include_usage
 */

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers':
    'authorization, content-type, x-requested-with, openai-organization, openai-beta, x-api-key',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '86400',
};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });

const fail = (status, message, type = 'invalid_request_error', code = null) =>
  json({ error: { message, type, code, param: null } }, status);

const now = () => Date.now();

function parseJson(raw, fallback) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/* ---------------------------- 上游与选路 ---------------------------- */

function loadUpstreams(env) {
  const raw = parseJson(env.UPSTREAMS, []);
  const out = [];
  for (const u of Array.isArray(raw) ? raw : []) {
    if (!u || !u.base) continue;
    const keys = [];
    if (Array.isArray(u.keys)) {
      for (const k of u.keys) if (typeof k === 'string' && k.trim()) keys.push(k.trim());
    }
    if (typeof u.key === 'string') {
      for (const k of u.key.split(',')) if (k.trim()) keys.push(k.trim());
    }
    // key 显式为空字符串 = 免认证上游（如 Pollinations），允许零 key
    if (!keys.length && u.key !== '') continue;
    out.push({
      name: String(u.name || new URL(u.base).host).trim(),
      base: String(u.base).replace(/\/+$/, ''),
      keys,
      models: Array.isArray(u.models) && u.models.length ? u.models.map(String) : ['*'],
      weight: Math.max(0.01, Number(u.weight) || 1),
    });
  }
  return out;
}

/** 失败上游的短期冷却表：keyId -> 解禁时间戳。单 isolate 内存，够用且零成本。 */
const cooldown = new Map();

function isCooling(id) {
  const until = cooldown.get(id);
  if (!until) return false;
  if (until <= now()) {
    cooldown.delete(id);
    return false;
  }
  return true;
}

function markCooling(id, ms) {
  cooldown.set(id, now() + ms);
  if (cooldown.size > 500) {
    const t = now();
    for (const [k, v] of cooldown) if (v <= t) cooldown.delete(k);
  }
}

/**
 * 解析用户请求的模型 → 真实上游模型 + 是否锁定上游。
 * 支持 "provider/model" 直指某个上游，以及 ALIASES 别名。
 */
function resolveModel(requested, env, upstreams) {
  let model = String(requested || '').trim();
  if (!model) return null;

  const aliases = parseJson(env.ALIASES, {});
  if (aliases && Object.prototype.hasOwnProperty.call(aliases, model)) {
    model = String(aliases[model]);
  }

  let forced = null;
  const slash = model.indexOf('/');
  if (slash > 0) {
    const head = model.slice(0, slash);
    const tail = model.slice(slash + 1);
    const hit = upstreams.find((u) => u.name === head);
    if (hit && tail) {
      forced = hit.name;
      model = tail;
    }
  }
  return { model, forced };
}

/** 返回按权重随机排序的候选（已过滤冷却中的 key）。 */
function buildCandidates(upstreams, model, forced) {
  const list = [];
  for (const u of upstreams) {
    if (forced && u.name !== forced) continue;
    const supports = u.models.includes('*') || u.models.includes(model);
    if (!supports) continue;
    if (!u.keys.length) {
      // 免认证上游：生成一个匿名候选
      const id = `${u.name}#free`;
      if (isCooling(id)) continue;
      const score = Math.random() ** (1 / u.weight);
      list.push({ u, key: '', id, score });
      continue;
    }
    for (let i = 0; i < u.keys.length; i++) {
      const id = `${u.name}#${i}`;
      if (isCooling(id)) continue;
      // 加权随机：weight 越大，随机分越小，越靠前
      const score = Math.random() ** (1 / u.weight);
      list.push({ u, key: u.keys[i], id, score });
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

/* ---------------------------- 计费 ---------------------------- */

function priceFor(pricing, model) {
  if (!pricing || typeof pricing !== 'object') return null;
  const row = pricing[model] || pricing['*'];
  if (!row) return null;
  const pin = Number(row.in);
  const pout = Number(row.out);
  if (!Number.isFinite(pin) || !Number.isFinite(pout)) return null;
  return { in: pin, out: pout };
}

/** prompt/completion tokens → 微美元（1 微美元 = $0.000001） */
function costMicro(price, pt, ct) {
  return Math.max(0, Math.round(pt * price.in + ct * price.out));
}

function approxTokens(chars) {
  return Math.max(1, Math.round(chars / 3.5));
}

/* ---------------------------- D1 ---------------------------- */

async function getUser(env, key) {
  return (
    (await env.DB.prepare('SELECT * FROM users WHERE api_key = ?').bind(key).first()) || null
  );
}

async function settle(env, { apiKey, model, upstream, pt, ct, cost, status, ms }) {
  try {
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE users SET balance = MAX(0, balance - ?), spent = spent + ? WHERE api_key = ?'
      ).bind(cost, cost, apiKey),
      env.DB.prepare(
        `INSERT INTO usage_log (api_key, model, upstream, prompt_tokens, completion_tokens, cost, status, ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(apiKey, model, upstream, pt, ct, cost, status, ms, now()),
    ]);
  } catch (e) {
    console.error('settle failed', e && e.message);
  }
}

/* ---------------------------- SSE 用量抽取 ---------------------------- */

/** 从 SSE 流里提取最后一次 usage，同时统计输出字符数做兜底估算。 */
async function meterSSE(stream, counter) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let chars = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = dec.decode(value, { stream: true });
      buf += text;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const j = JSON.parse(payload);
          if (j.usage && typeof j.usage === 'object') {
            counter.usage = j.usage;
          }
          const delta = j.choices && j.choices[0] && j.choices[0].delta;
          if (delta && typeof delta.content === 'string') chars += delta.content.length;
          if (j.choices && j.choices[0] && typeof j.choices[0].text === 'string') {
            chars += j.choices[0].text.length;
          }
        } catch {
          /* 非 JSON 片段，忽略 */
        }
      }
    }
  } catch (e) {
    console.error('meterSSE', e && e.message);
  }
  counter.chars = chars;
}

/* ---------------------------- 主转发 ---------------------------- */

function upstreamUrl(u, path) {
  // 用户请求 /v1/chat/completions，上游 base 形如 https://api.deepseek.com/v1
  const sub = path.replace(/^\/v1/, '');
  return u.base + sub;
}

async function forward(request, env, ctx, user, reqUrl) {
  const path = reqUrl.pathname;
  const started = now();
  const upstreams = loadUpstreams(env);
  if (!upstreams.length) return fail(500, '服务未配置上游，请联系管理员', 'server_error');

  const ct = request.headers.get('content-type') || '';
  const isJson = ct.includes('application/json');
  let payload = null;
  let rawBody = null;

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (isJson) {
      try {
        payload = await request.json();
      } catch {
        return fail(400, '请求体不是合法 JSON');
      }
    } else {
      rawBody = await request.arrayBuffer();
    }
  }

  let requestedModel = payload && payload.model;
  if (!requestedModel && !isJson) {
    // 非 JSON（如音频 multipart）无法按模型选上游，走第一个可用上游
    requestedModel = null;
  }
  const resolved = requestedModel ? resolveModel(requestedModel, env, upstreams) : null;
  if (requestedModel && !resolved) return fail(400, '缺少 model 字段');

  const pricing = parseJson(env.PRICING, {});
  const price = resolved ? priceFor(pricing, resolved.model) : priceFor(pricing, '*');
  if (!price) {
    return fail(
      400,
      `模型 ${resolved ? resolved.model : '(未知)'} 未定价，请联系管理员在 PRICING 中添加`,
      'invalid_request_error',
      'model_not_priced'
    );
  }

  const candidates = resolved
    ? buildCandidates(upstreams, resolved.model, resolved.forced)
    : buildCandidates(upstreams, '*', null); // 无 model 的请求只能用通配上游

  if (!candidates.length) {
    return fail(
      404,
      `没有可用上游支持模型 ${resolved ? resolved.model : ''}（可能全部处于故障冷却）`,
      'invalid_request_error',
      'model_not_found'
    );
  }

  const injectUsage = env.INJECT_STREAM_USAGE !== '0';
  const promptChars =
    payload && Array.isArray(payload.messages)
      ? payload.messages.reduce((n, m) => n + String(m && m.content ? m.content : '').length, 0)
      : payload && typeof payload.prompt === 'string'
      ? payload.prompt.length
      : payload && Array.isArray(payload.input)
      ? JSON.stringify(payload.input).length
      : 0;

  let lastErr = null;
  const maxTry = Math.min(candidates.length, 4);

  for (let i = 0; i < maxTry; i++) {
    const cand = candidates[i];
    const u = cand.u;

    // 组装上游请求
    let outBody;
    const headers = new Headers();
    if (cand.key) {
      // header 值只允许 Latin-1：净化掉非法字符，防止异常请求/配置把服务打崩
      const safeKey = [...cand.key].map((c) => (c.charCodeAt(0) > 255 ? '?' : c)).join('');
      headers.set('authorization', `Bearer ${safeKey}`);
    }
    headers.set('content-type', ct || 'application/json');
    const org = request.headers.get('openai-organization');
    if (org) headers.set('openai-organization', org);

    if (payload) {
      const clone = { ...payload };
      if (requestedModel) clone.model = resolved.model;
      const wantStreamUsage = injectUsage && clone.stream === true && clone.stream_options !== false;
      if (wantStreamUsage) {
        clone.stream_options = { ...(clone.stream_options || {}), include_usage: true };
      }
      outBody = JSON.stringify(clone);
    } else if (rawBody) {
      outBody = rawBody;
    } else {
      outBody = undefined;
    }

    let up;
    try {
      up = await fetch(upstreamUrl(u, path) + (reqUrl.search || ''), {
        method: request.method,
        headers,
        body: outBody,
      });
    } catch (e) {
      // 网络层抖动（尤其免费上游）：同一 key 立即重试一次再冷却
      try {
        up = await fetch(upstreamUrl(u, path) + (reqUrl.search || ''), {
          method: request.method,
          headers,
          body: outBody,
        });
      } catch (e2) {
        markCooling(cand.id, 30_000);
        lastErr = e2 && e2.message;
        continue;
      }
    }

    // 上游明确失败 → 换下一个
    if (up.status === 429 || up.status >= 500) {
      markCooling(cand.id, up.status === 429 ? 60_000 : 20_000);
      lastErr = `upstream ${u.name} ${up.status}`;
      // 先消耗掉响应体释放连接
      try {
        await up.body?.cancel();
      } catch {}
      continue;
    }

    // 流式转发
    if (payload && payload.stream === true && up.ok && up.body) {
      const [toClient, toMeter] = up.body.tee();
      const counter = { usage: null, chars: 0 };
      ctx.waitUntil(
        (async () => {
          await meterSSE(toMeter, counter);
          const usage = counter.usage || {};
          const pt = Number(usage.prompt_tokens ?? usage.input_tokens ?? approxTokens(promptChars));
          const ct2 = Number(
            usage.completion_tokens ?? usage.output_tokens ?? approxTokens(counter.chars)
          );
          const cost = costMicro(price, pt, ct2);
          await settle(env, {
            apiKey: user.api_key,
            model: resolved ? resolved.model : '-',
            upstream: u.name,
            pt,
            ct: ct2,
            cost,
            status: 200,
            ms: now() - started,
          });
        })()
      );
      const h = new Headers(CORS);
      h.set('content-type', up.headers.get('content-type') || 'text/event-stream; charset=utf-8');
      h.set('cache-control', 'no-cache');
      return new Response(toClient, { status: 200, headers: h });
    }

    // 非流式
    const text = await up.text();
    let usage = null;
    if (up.ok) {
      try {
        const j = JSON.parse(text);
        usage = j.usage || null;
      } catch {}
    }

    let pt = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
    let ct2 = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
    if (!usage && up.ok) {
      pt = approxTokens(promptChars);
      ct2 = approxTokens(text.length);
    }
    const cost = up.ok ? costMicro(price, pt, ct2) : 0;
    ctx.waitUntil(
      settle(env, {
        apiKey: user.api_key,
        model: resolved ? resolved.model : '-',
        upstream: u.name,
        pt,
        ct: ct2,
        cost,
        status: up.status,
        ms: now() - started,
      })
    );

    const h = new Headers(CORS);
    h.set('content-type', up.headers.get('content-type') || 'application/json; charset=utf-8');
    return new Response(text, { status: up.status, headers: h });
  }

  console.error('all upstreams failed', lastErr);
  return fail(502, `上游暂不可用（${lastErr || '无可用节点'}），请稍后重试`, 'server_error');
}

/* ---------------------------- 限速 ---------------------------- */

const buckets = new Map();

function rateLimited(key, rpm) {
  if (!rpm || rpm <= 0) return false;
  const t = now();
  const b = buckets.get(key);
  if (!b || t - b.start >= 60_000) {
    buckets.set(key, { start: t, n: 1 });
    if (buckets.size > 2000) {
      for (const [k, v] of buckets) if (t - v.start >= 60_000) buckets.delete(k);
    }
    return false;
  }
  b.n += 1;
  return b.n > rpm;
}

/* ---------------------------- 管理接口 ---------------------------- */

function adminOk(request, env) {
  const token = env.ADMIN_TOKEN;
  if (!token) return false;
  const auth = request.headers.get('authorization') || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  return given.length > 0 && given === token;
}

function randomKey() {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sk-relay-${hex}`;
}

async function adminApi(request, env, reqUrl) {
  if (!adminOk(request, env)) return fail(401, '管理令牌无效', 'authentication_error');
  const action = reqUrl.pathname.replace(/^\/admin\/?/, '');

  if (request.method === 'GET' && action === 'users') {
    const { results } = await env.DB.prepare(
      'SELECT api_key, name, balance, spent, rpm, disabled, created_at FROM users ORDER BY created_at DESC LIMIT 500'
    ).all();
    return json({ count: results.length, users: results });
  }

  if (request.method === 'GET' && action === 'stats') {
    const since = now() - 24 * 3600 * 1000;
    const row = await env.DB.prepare(
      `SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens),0) AS pt,
              COALESCE(SUM(completion_tokens),0) AS ct, COALESCE(SUM(cost),0) AS revenue,
              SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
       FROM usage_log WHERE created_at >= ?`
    )
      .bind(since)
      .first();
    return json({ window: '24h', ...row, revenue_usd: (row.revenue || 0) / 1e6 });
  }

  if (request.method === 'POST' && action === 'keys') {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, '请求体必须是 JSON');
    }
    const name = String(body.name || 'unnamed').slice(0, 64);
    const creditUsd = Number(body.credit_usd ?? 0);
    const rpm = Number(body.rpm ?? 30);
    const key = randomKey();
    const balance = Math.round(Math.max(0, creditUsd) * 1e6);
    await env.DB.prepare(
      'INSERT INTO users (api_key, name, balance, spent, rpm, disabled, created_at) VALUES (?, ?, ?, 0, ?, 0, ?)'
    )
      .bind(key, name, balance, rpm, now())
      .run();
    return json({ api_key: key, name, balance_usd: balance / 1e6, rpm }, 201);
  }

  if (request.method === 'POST' && action === 'topup') {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, '请求体必须是 JSON');
    }
    const key = String(body.api_key || '').trim();
    const usd = Number(body.usd ?? 0);
    if (!key) return fail(400, '缺少 api_key');
    if (!Number.isFinite(usd) || usd === 0) return fail(400, 'usd 无效');
    const delta = Math.round(usd * 1e6);
    const res = await env.DB.prepare(
      'UPDATE users SET balance = MAX(0, balance + ?) WHERE api_key = ?'
    )
      .bind(delta, key)
      .run();
    if (!res.meta || res.meta.changes === 0) return fail(404, '用户不存在');
    const u = await getUser(env, key);
    return json({ api_key: key, balance_usd: u.balance / 1e6, spent_usd: u.spent / 1e6 });
  }

  if (request.method === 'POST' && action === 'disable') {
    let body;
    try {
      body = await request.json();
    } catch {
      return fail(400, '请求体必须是 JSON');
    }
    const key = String(body.api_key || '').trim();
    const disabled = body.disabled ? 1 : 0;
    const res = await env.DB.prepare('UPDATE users SET disabled = ? WHERE api_key = ?')
      .bind(disabled, key)
      .run();
    if (!res.meta || res.meta.changes === 0) return fail(404, '用户不存在');
    return json({ api_key: key, disabled: !!disabled });
  }

  return fail(404, '未知管理接口');
}

/* ---------------------------- 落地页 ---------------------------- */

function landing(env, reqUrl) {
  const name = env.SITE_NAME || 'Relay API';
  const tagline = env.SITE_TAGLINE || '一个密钥，接入主流大模型。OpenAI 兼容，按量计费。';
  const pricing = parseJson(env.PRICING, {});
  const isHttps = reqUrl.protocol === 'https:';
  const baseUrl = `${reqUrl.origin}/v1`;
  const rows = Object.keys(pricing)
    .filter((k) => k !== '*')
    .slice(0, 12)
    .map((model) => {
      const p = pricing[model];
      const pin = Number(p.in || 0);
      const pout = Number(p.out || 0);
      return `<tr><td><code>${escapeHtml(model)}</code></td><td>$${pin.toFixed(2)}</td><td>$${pout.toFixed(2)}</td></tr>`;
    })
    .join('');

  const html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(name)}</title>
<style>
:root{--bg:#0f1115;--panel:#161a22;--line:#262c38;--fg:#e8ebf0;--mute:#8b94a7;--acc:#5eead4}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 500px at 70% -10%,#1b2733 0%,var(--bg) 55%);color:var(--fg);
font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.wrap{max-width:920px;margin:0 auto;padding:56px 22px 80px}
header{display:flex;align-items:center;gap:12px;margin-bottom:44px}
.dot{width:10px;height:10px;border-radius:50%;background:var(--acc);box-shadow:0 0 18px var(--acc)}
.brand{font-weight:700;letter-spacing:.02em}
nav{margin-left:auto;font-size:14px}
nav a{color:var(--mute);text-decoration:none;margin-left:18px}
nav a:hover{color:var(--fg)}
h1{font-size:clamp(30px,5vw,46px);line-height:1.15;margin:0 0 16px;letter-spacing:-.02em}
h1 span{color:var(--acc)}
p.lead{color:var(--mute);font-size:18px;max-width:620px;margin:0 0 36px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:20px}
.card h2{font-size:15px;text-transform:uppercase;letter-spacing:.08em;color:var(--mute);margin:0 0 14px;font-weight:600}
pre{margin:0;overflow-x:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#cbd5e1}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace}
h3{font-size:22px;margin:44px 0 14px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{padding:10px 12px;border-bottom:1px solid var(--line);text-align:left}
th{color:var(--mute);font-weight:600;font-size:13px}
.foot{margin-top:52px;color:var(--mute);font-size:13px}
@media(max-width:720px){.grid{grid-template-columns:1fr}.wrap{padding-top:34px}nav{display:none}}
</style>
</head><body><div class="wrap">
<header><span class="dot"></span><span class="brand">${escapeHtml(name)}</span>
<nav><a href="#start">接入</a><a href="#price">价格</a></nav></header>
<h1>一个密钥，<br><span>直连所有模型。</span></h1>
<p class="lead">${escapeHtml(tagline)}</p>
<div class="grid">
  <div class="card"><h2>Base URL</h2><pre>${escapeHtml(baseUrl)}</pre></div>
  <div class="card"><h2>可用模型</h2><pre>GET /v1/models</pre></div>
</div>
<h3 id="start">三步接入</h3>
<div class="card"><pre># 1. 用你的密钥替换 $KEY
export KEY="sk-relay-..."

# 2. 请求
curl ${escapeHtml(baseUrl)}/chat/completions \\
  -H "Authorization: Bearer $KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"deepseek-chat","messages":[{"role":"user","content":"你好"}]}'

# 3. OpenAI SDK 直接改 base_url
client = OpenAI(base_url="${escapeHtml(baseUrl)}", api_key="$KEY")</pre></div>
<h3 id="price">价格（每 100 万 tokens）</h3>
<div class="card"><table><thead><tr><th>模型</th><th>输入</th><th>输出</th></tr></thead>
<tbody>${rows || '<tr><td colspan="3">详见 /v1/models</td></tr>'}</tbody></table></div>
<div class="foot">${isHttps ? '' : ''}按量计费 · 余额实时扣减 · 支持流式输出</div>
</div></body></html>`;
  return new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8', ...CORS },
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------------------------- 入口 ---------------------------- */

export default {
  async fetch(request, env, ctx) {
    const reqUrl = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    // 健康检查
    if (reqUrl.pathname === '/health' || reqUrl.pathname === '/healthz') {
      const ups = loadUpstreams(env);
      return json({
        ok: true,
        upstreams: ups.length,
        models: [...new Set(ups.flatMap((u) => u.models))].filter((m) => m !== '*').length,
        time: new Date().toISOString(),
      });
    }

    // 管理接口
    if (reqUrl.pathname.startsWith('/admin')) {
      return adminApi(request, env, reqUrl);
    }

    // 根路径落地页
    if (reqUrl.pathname === '/' && request.method === 'GET') {
      return landing(env, reqUrl);
    }

    // 模型列表
    if (reqUrl.pathname === '/v1/models' && request.method === 'GET') {
      const key = extractKey(request);
      if (!key) return fail(401, '缺少 API 密钥', 'authentication_error');
      const user = await getUser(env, key);
      if (!user) return fail(401, 'API 密钥无效', 'authentication_error');
      if (user.disabled) return fail(403, '账户已停用', 'permission_error');

      const pricing = parseJson(env.PRICING, {});
      const ups = loadUpstreams(env);
      const names = new Set(Object.keys(pricing).filter((k) => k !== '*'));
      for (const u of ups) {
        for (const m of u.models) if (m !== '*') names.add(m);
      }
      const data = [...names].sort().map((id) => ({
        id,
        object: 'model',
        created: 0,
        owned_by: 'relay',
      }));
      return json({ object: 'list', data });
    }

    // 其余 /v1/* 转发
    if (reqUrl.pathname.startsWith('/v1/')) {
      const key = extractKey(request);
      if (!key) return fail(401, '缺少 API 密钥（Authorization: Bearer sk-relay-...）', 'authentication_error');

      const user = await getUser(env, key);
      if (!user) return fail(401, 'API 密钥无效', 'authentication_error');
      if (user.disabled) return fail(403, '账户已停用', 'permission_error');
      if (user.balance <= 0) {
        return fail(402, '余额不足，请联系管理员充值', 'insufficient_quota', 'insufficient_balance');
      }
      if (rateLimited(key, user.rpm)) {
        return fail(429, `请求过于频繁（限制 ${user.rpm} 次/分钟）`, 'rate_limit_error', 'rate_limit_exceeded');
      }

      return forward(request, env, ctx, user, reqUrl);
    }

    return fail(404, 'Not found');
  },
};

function extractKey(request) {
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const alt = request.headers.get('x-api-key');
  return alt ? alt.trim() : '';
}
