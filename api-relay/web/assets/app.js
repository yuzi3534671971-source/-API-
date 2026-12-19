/* Relay API 控制台 */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yuan = (micro) => '¥' + (Number(micro || 0) / 1e6).toFixed(2);
const fmtTime = (ts) => (ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—');
const SPEED = { ultra: '极速', fast: '快', medium: '中', slow: '慢' };
const STATUS = { up: '在线', degraded: '降级', down: '故障', unknown: '待探测' };
const ORDER_STATUS = { pending: '待支付', paid: '已支付', fulfilled: '已完成', canceled: '已取消', expired: '已过期', refunded: '已退款' };

const S = { me: null, tempKey: null, freshKey: null, timer: null, authMode: 'login', days: 7 };

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toast').appendChild(t);
  setTimeout(() => t.remove(), 2400);
}

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
  if (opts.body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const r = await fetch(path, init);
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error((data && data.error && data.error.message) || `请求失败 (${r.status})`);
    e.status = r.status;
    throw e;
  }
  return data;
}

function copyText(text, okMsg = '已复制') {
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast(okMsg); } catch { toast('复制失败，请手动复制'); }
    ta.remove();
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(() => toast(okMsg)).catch(fallback);
  } else fallback();
}

/* ------------------------------ 认证 ------------------------------ */

function showAuth(mode = 'login') {
  S.authMode = mode;
  $('#appView').classList.add('hidden');
  $('#authView').classList.remove('hidden');
  const isReg = mode === 'register';
  $('#authTitle').textContent = isReg ? '注册账号' : '登录控制台';
  $('#authSub').textContent = isReg ? '注册即自动生成 API Key，并赠送体验额度。' : '使用邮箱登录，管理密钥、余额与用量。';
  $('#inviteField').classList.toggle('hidden', !isReg);
  $('#authSubmit').textContent = isReg ? '注册并获取 API Key' : '登录';
  $('#authSwitchText').textContent = isReg ? '已有账号？' : '还没有账号？';
  $('#authSwitch').textContent = isReg ? '登录' : '注册';
  $('#authErr').textContent = '';
}

async function submitAuth() {
  const email = $('#authEmail').value.trim();
  const password = $('#authPass').value;
  const errEl = $('#authErr');
  errEl.textContent = '';
  if (!email || !password) { errEl.textContent = '请填写邮箱和密码'; return; }
  const btn = $('#authSubmit');
  btn.disabled = true;
  try {
    if (S.authMode === 'register') {
      const invite = $('#authInvite').value.trim();
      const d = await api('/api/auth/register', { method: 'POST', body: { email, password, invite_code: invite } });
      S.freshKey = d.api_key;
      toast('注册成功，已为你生成 API Key');
    } else {
      await api('/api/auth/login', { method: 'POST', body: { email, password } });
    }
    await enterApp();
  } catch (e) {
    errEl.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

async function enterApp() {
  const d = await api('/api/me');
  S.me = d.account;
  $('#authView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  updateTop();
  $('#navAdmin').classList.toggle('hidden', S.me.role !== 'admin');
  if (!location.hash) location.hash = '#quickstart';
  route();
}

function updateTop() {
  if (!S.me) return;
  $('#topBalance').textContent = yuan(S.me.balance_micro);
  $('#topFree').textContent = yuan(S.me.free_balance_micro);
  $('#sideEmail').textContent = S.me.email;
}

async function refreshMe() {
  try {
    const d = await api('/api/me');
    S.me = d.account;
    updateTop();
  } catch {}
}

/* ------------------------------ 路由 ------------------------------ */

const TITLES = {
  quickstart: '快速开始', overview: '概览', keys: 'API 密钥', models: '模型列表',
  usage: '用量与账单', topup: '充值', orders: '订单记录', checkin: '每日签到',
  reseller: '分销推广', docs: 'API 文档', admin: '平台管理',
};

const RENDER = {};

function route() {
  if (!S.me) return;
  if (S.timer) { clearInterval(S.timer); S.timer = null; }
  const hash = location.hash.replace(/^#/, '');
  const r = (hash.split('?')[0] || 'quickstart');
  const fn = RENDER[r] || RENDER.quickstart;
  const title = TITLES[r] || TITLES.quickstart;
  $('#pageTitle').textContent = title;
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.r === r));
  $('#side').classList.remove('open');
  const content = $('#content');
  content.innerHTML = '<div class="empty">加载中…</div>';
  Promise.resolve(fn(content)).catch((e) => {
    content.innerHTML = `<div class="card"><div class="muted">${esc(e.message)}</div></div>`;
  });
}

/* ------------------------------ 快速开始 ------------------------------ */

function sampleTabs(base, key) {
  const samples = {
    'curl': `curl ${base}/chat/completions \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"openai","messages":[{"role":"user","content":"你好"}]}'`,
    'Python': `from openai import OpenAI

client = OpenAI(base_url="${base}", api_key="${key}")
resp = client.chat.completions.create(
    model="openai",
    messages=[{"role": "user", "content": "你好"}],
)
print(resp.choices[0].message.content)`,
    'Node.js': `import OpenAI from "openai";

const client = new OpenAI({ baseURL: "${base}", apiKey: "${key}" });
const r = await client.chat.completions.create({
  model: "openai",
  messages: [{ role: "user", content: "你好" }],
});
console.log(r.choices[0].message.content);`,
    'Cherry Studio': `设置 → 模型服务 → 添加
类型：OpenAI
API 地址：${base}
API 密钥：${key}
然后添加模型名（从「模型列表」复制）`,
    'ChatBox': `设置 → 模型提供方 → 添加自定义提供方
API 域名：${base.replace(/\/v1$/, '')}
API 路径：/v1/chat/completions
API Key：${key}`,
    'Dify': `模型供应商 → OpenAI-API-compatible
Base URL：${base}
API Key：${key}
模型名称：openai`,
    'Cursor': `Settings → Models → Override OpenAI Base URL
Base URL：${base}
API Key：${key}
添加模型名后即可使用`,
  };
  return samples;
}

RENDER.quickstart = async (el) => {
  const [onb, keys] = await Promise.all([api('/api/onboarding'), api('/api/keys')]);
  const base = onb.base_url;
  const active = keys.keys.find((k) => k.status === 'active');
  const showKey = S.tempKey || S.freshKey || (active ? active.masked : '（还没有可用 Key）');
  const hasRealKey = !!(S.tempKey || S.freshKey);

  el.innerHTML = `
    ${S.freshKey ? `<div class="card" style="border-color:#BFE0D6;background:var(--accent-weak);margin-bottom:14px">
      <div class="spread"><div><b>注册成功，这是你的 API Key（只显示这一次）</b><div class="keybox" style="margin-top:8px;background:#fff">${esc(S.freshKey)}</div></div>
      <button class="btn primary" id="copyFresh">复制并开始</button></div></div>` : ''}

    <div class="page-head"><h2>三步接入</h2><p>注册后 30 秒完成第一次调用。</p></div>

    <div class="grid2">
      <div class="card">
        <h3>1. Base URL</h3>
        <div class="keybox"><span class="grow">${esc(base)}</span><button class="btn sm" id="copyBase">复制</button></div>
        <p class="small muted" style="margin:8px 0 0">OpenAI SDK 只需把 base_url 改成这个地址。</p>
      </div>
      <div class="card">
        <h3>2. API Key</h3>
        <div class="keybox"><span class="grow" id="keyShown">${esc(showKey)}</span><button class="btn sm" id="copyKey">复制</button></div>
        <div class="inline" style="margin-top:10px">
          <button class="btn sm" id="newKeyBtn">新建并复制</button>
          <span class="small muted">明文只在创建时显示一次</span>
        </div>
      </div>
    </div>

    <div class="card">
      <h3>3. 发送第一条消息</h3>
      <div class="tabs" id="sampleTabs"></div>
      <div class="codebox" id="sampleCode"></div>
      <div class="inline" style="margin-top:12px">
        <button class="btn" id="testBtn">测试连接</button>
        <span class="small muted" id="testResult"></span>
      </div>
    </div>

    <div class="card">
      <h3>接入进度</h3>
      <div class="steps">
        <div class="step ${hasRealKey ? 'done' : ''}"><span class="n">1</span><span>生成并复制 API Key</span></div>
        <div class="step ${onb.first_call_at ? 'done' : ''}"><span class="n">2</span><span>发送第一条请求 ${onb.first_call_at ? '（已完成）' : ''}</span></div>
        <div class="step"><span class="n">3</span><span><a href="#usage">查看用量与账单</a></span></div>
      </div>
    </div>`;

  const samples = sampleTabs(base, hasRealKey ? showKey : 'sk-relay-你的Key');
  const names = Object.keys(samples);
  let cur = names[0];
  const tabsEl = $('#sampleTabs', el);
  const codeEl = $('#sampleCode', el);
  const drawTabs = () => {
    tabsEl.innerHTML = names.map((n) => `<button class="tab ${n === cur ? 'active' : ''}" data-tab="${esc(n)}">${esc(n)}</button>`).join('');
    codeEl.innerHTML = `<button class="copy" id="copySample">复制</button>${esc(samples[cur])}`;
    tabsEl.querySelectorAll('.tab').forEach((b) => b.onclick = () => { cur = b.dataset.tab; drawTabs(); });
    $('#copySample', el).onclick = () => copyText(samples[cur]);
  };
  drawTabs();

  if (S.freshKey) {
    $('#copyFresh', el).onclick = () => {
      copyText(S.freshKey, 'API Key 已复制');
      S.tempKey = S.freshKey;
      S.freshKey = null;
      route();
    };
  }
  $('#copyBase', el).onclick = () => copyText(base);
  $('#copyKey', el).onclick = () => {
    if (hasRealKey) copyText(showKey);
    else toast('请先点「新建并复制」生成 Key');
  };
  $('#newKeyBtn', el).onclick = async () => {
    try {
      const d = await api('/api/keys', { method: 'POST', body: { name: 'default' } });
      S.tempKey = d.key;
      copyText(d.key, '已生成并复制 API Key');
      route();
    } catch (e) { toast(e.message); }
  };
  $('#testBtn', el).onclick = async () => {
    const out = $('#testResult', el);
    if (!hasRealKey) { out.textContent = '请先新建并复制一个 Key 再测试'; return; }
    out.textContent = '测试中…';
    const t0 = performance.now();
    try {
      const r = await fetch(base + '/models', { headers: { Authorization: 'Bearer ' + showKey } });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error?.message || ('HTTP ' + r.status));
      out.textContent = `连接成功 · ${d.data.length} 个模型 · ${Math.round(performance.now() - t0)}ms`;
    } catch (e) {
      out.textContent = '连接失败：' + e.message;
    }
  };
};

/* ------------------------------ 概览 ------------------------------ */

function barChart(daily) {
  if (!daily.length) return '<div class="empty">暂无用量数据</div>';
  const max = Math.max(...daily.map((d) => d.revenue_micro), 1);
  const w = 560, h = 120, gap = 10;
  const bw = Math.max(8, (w - gap * (daily.length - 1)) / daily.length);
  const bars = daily.map((d, i) => {
    const bh = Math.max(2, Math.round((d.revenue_micro / max) * 90));
    const x = i * (bw + gap);
    const y = h - bh - 16;
    return `<g><rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="3" fill="#0E7C66" opacity="0.85"></rect>
      <text x="${x + bw / 2}" y="${h - 4}" font-size="10" text-anchor="middle" fill="#6B6F76">${esc(d.day.slice(5))}</text></g>`;
  }).join('');
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none">${bars}</svg>`;
}

RENDER.overview = async (el) => {
  const d = await api('/api/usage?days=7');
  const sm = d.summary;
  el.innerHTML = `
    <div class="page-head"><h2>概览</h2><p>最近 7 天的使用情况。</p></div>
    <div class="stats">
      <div class="stat"><div class="k">付费余额</div><div class="v">${yuan(S.me.balance_micro)}</div><div class="s">充值到账，永不过期</div></div>
      <div class="stat"><div class="k">免费额度</div><div class="v">${yuan(S.me.free_balance_micro)}</div><div class="s">签到获得，7 天有效</div></div>
      <div class="stat"><div class="k">7 日请求</div><div class="v">${sm.requests}</div><div class="s">${sm.prompt_tokens + sm.completion_tokens} tokens</div></div>
      <div class="stat"><div class="k">7 日消费</div><div class="v">${yuan(sm.revenue_micro)}</div><div class="s">按量计费</div></div>
    </div>
    <div class="card">
      <h3>7 日消费</h3>
      ${barChart(d.daily)}
    </div>
    <div class="card">
      <h3>最近请求</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>时间</th><th>模型</th><th class="r">输入</th><th class="r">输出</th><th class="r">费用</th><th class="r">延迟</th><th>状态</th></tr></thead>
        <tbody>${d.recent.map((r) => `<tr>
          <td class="num small">${fmtTime(r.created_at)}</td><td><code>${esc(r.model)}</code></td>
          <td class="r num">${r.prompt_tokens}</td><td class="r num">${r.completion_tokens}</td>
          <td class="r num">${yuan(r.revenue_micro)}</td><td class="r num">${r.latency_ms}ms</td>
          <td>${r.status === 200 ? '<span class="badge ok">成功</span>' : `<span class="badge danger">${r.status}</span>`}</td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">还没有请求，去「快速开始」发第一条消息吧</td></tr>'}</tbody>
      </table></div>
    </div>`;
};

/* ------------------------------ API 密钥 ------------------------------ */

RENDER.keys = async (el) => {
  const d = await api('/api/keys');
  el.innerHTML = `
    <div class="page-head"><h2>API 密钥</h2><p>可创建多个密钥用于不同设备或项目，随时可禁用或轮换。</p></div>
    ${S.freshKey ? `<div class="card" style="border-color:#BFE0D6;background:var(--accent-weak);margin-bottom:14px">
      <b>新密钥已生成（只显示这一次）</b>
      <div class="keybox" style="margin-top:8px;background:#fff">${esc(S.freshKey)}</div>
      <button class="btn primary sm" style="margin-top:10px" id="copyNewKey">复制</button>
    </div>` : ''}
    <div class="card">
      <div class="inline" style="margin-bottom:12px">
        <input class="input" id="newKeyName" placeholder="密钥名称（如：我的电脑）" style="max-width:260px">
        <button class="btn primary" id="createKeyBtn">新建密钥</button>
      </div>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>名称</th><th>密钥</th><th>状态</th><th class="r">RPM</th><th>创建时间</th><th></th></tr></thead>
        <tbody>${d.keys.map((k) => `<tr>
          <td>${esc(k.name)}</td><td><code>${esc(k.masked)}</code></td>
          <td>${k.status === 'active' ? '<span class="badge ok">启用</span>' : '<span class="badge">已禁用</span>'}</td>
          <td class="r num">${k.rpm}</td><td class="num small">${fmtTime(k.created_at)}</td>
          <td class="r"><button class="btn sm" data-rotate="${k.id}">轮换</button>
          <button class="btn sm" data-toggle="${k.id}" data-st="${k.status}">${k.status === 'active' ? '禁用' : '启用'}</button></td>
        </tr>`).join('') || '<tr><td colspan="6" class="empty">还没有密钥</td></tr>'}</tbody>
      </table></div>
    </div>`;

  if (S.freshKey) {
    $('#copyNewKey', el).onclick = () => { copyText(S.freshKey); S.tempKey = S.freshKey; S.freshKey = null; };
  }
  $('#createKeyBtn', el).onclick = async () => {
    const name = $('#newKeyName', el).value.trim() || 'default';
    try {
      const r = await api('/api/keys', { method: 'POST', body: { name } });
      S.freshKey = r.key;
      S.tempKey = r.key;
      copyText(r.key, '已创建并复制新密钥');
      route();
    } catch (e) { toast(e.message); }
  };
  el.querySelectorAll('[data-rotate]').forEach((b) => b.onclick = async () => {
    if (!confirm('轮换后旧密钥立即失效，确定继续？')) return;
    try {
      const r = await api(`/api/keys/${b.dataset.rotate}/rotate`, { method: 'POST' });
      S.freshKey = r.key; S.tempKey = r.key;
      copyText(r.key, '已轮换并复制新密钥');
      route();
    } catch (e) { toast(e.message); }
  });
  el.querySelectorAll('[data-toggle]').forEach((b) => b.onclick = async () => {
    const next = b.dataset.st === 'active' ? 'disabled' : 'active';
    try {
      await api(`/api/keys/${b.dataset.toggle}`, { method: 'PATCH', body: { status: next } });
      route();
    } catch (e) { toast(e.message); }
  });
};

/* ------------------------------ 模型列表 ------------------------------ */

function sparkline(arr) {
  if (!arr || arr.every((v) => v == null)) return '<span class="muted small">—</span>';
  const vals = arr.map((v) => (v == null ? 0 : v));
  const max = Math.max(...vals, 1);
  const w = 72, h = 22;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1 || 1)) * w},${h - 2 - (v / max) * (h - 4)}`).join(' ');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline fill="none" stroke="#0E7C66" stroke-width="1.5" points="${pts}"/></svg>`;
}

RENDER.models = async (el) => {
  const d = await api('/api/models');
  const models = d.models;
  el.innerHTML = `
    <div class="page-head spread"><div><h2>模型列表</h2><p>服务端每 5 分钟真实探活一次：首字延迟（TTFT）、输出速度、可用率。</p></div>
      <button class="btn sm" id="refreshModels">刷新</button></div>
    <div class="card" style="padding:0"><div class="table-wrap"><table class="table">
      <thead><tr><th>模型</th><th>状态</th><th>速度</th><th class="r">首字延迟</th><th class="r">输出速度</th><th>可用率</th><th>延迟走势</th><th class="r">输入价</th><th class="r">输出价</th></tr></thead>
      <tbody>${models.map((m) => {
        const st = m.status || 'unknown';
        const up = m.uptime_pct;
        const cls = st === 'up' ? '' : st === 'degraded' ? 'warn' : 'down';
        return `<tr>
          <td><code>${esc(m.model)}</code>${m.free_eligible ? ' <span class="badge accent">免费额度可用</span>' : ''}</td>
          <td><span class="dot ${st}"></span> <span class="small">${STATUS[st] || st}</span></td>
          <td>${m.speed ? `<span class="badge accent">${SPEED[m.speed]}</span>` : '<span class="muted">—</span>'}</td>
          <td class="r num">${m.ttft_p50_ms != null ? m.ttft_p50_ms + ' ms' : '—'}</td>
          <td class="r num">${m.tps_avg != null ? m.tps_avg + ' tok/s' : '—'}</td>
          <td>${up != null ? `<div class="inline"><div class="prog ${cls}"><i style="width:${up}%"></i></div><span class="num small">${up}%</span></div>` : '<span class="muted small">暂无数据</span>'}</td>
          <td>${sparkline(m.spark)}</td>
          <td class="r num">${yuan(m.price_in_micro)}</td>
          <td class="r num">${yuan(m.price_out_micro)}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="9" class="empty">暂无模型</td></tr>'}</tbody>
    </table></div></div>`;
  $('#refreshModels', el).onclick = () => route();
  S.timer = setInterval(() => { if (location.hash.startsWith('#models')) route(); }, 30000);
};

/* ------------------------------ 用量与账单 ------------------------------ */

RENDER.usage = async (el) => {
  const d = await api(`/api/usage?days=${S.days}`);
  const sm = d.summary;
  el.innerHTML = `
    <div class="page-head spread"><div><h2>用量与账单</h2><p>每笔请求的 token、费用与状态。</p></div>
      <div class="tabs"><button class="tab ${S.days === 7 ? 'active' : ''}" data-d="7">近 7 天</button><button class="tab ${S.days === 30 ? 'active' : ''}" data-d="30">近 30 天</button></div></div>
    <div class="stats">
      <div class="stat"><div class="k">请求数</div><div class="v">${sm.requests}</div></div>
      <div class="stat"><div class="k">输入 tokens</div><div class="v">${sm.prompt_tokens}</div></div>
      <div class="stat"><div class="k">输出 tokens</div><div class="v">${sm.completion_tokens}</div></div>
      <div class="stat"><div class="k">消费金额</div><div class="v">${yuan(sm.revenue_micro)}</div></div>
    </div>
    <div class="card"><h3>按天汇总</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>日期</th><th class="r">请求</th><th class="r">tokens</th><th class="r">消费</th></tr></thead>
        <tbody>${d.daily.map((r) => `<tr><td class="num">${esc(r.day)}</td><td class="r num">${r.requests}</td><td class="r num">${r.tokens}</td><td class="r num">${yuan(r.revenue_micro)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">暂无数据</td></tr>'}</tbody>
      </table></div>
    </div>
    <div class="card"><h3>请求明细（最近 50 条）</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>时间</th><th>模型</th><th class="r">输入</th><th class="r">输出</th><th class="r">费用</th><th class="r">延迟</th><th>状态</th></tr></thead>
        <tbody>${d.recent.map((r) => `<tr>
          <td class="num small">${fmtTime(r.created_at)}</td><td><code>${esc(r.model)}</code></td>
          <td class="r num">${r.prompt_tokens}</td><td class="r num">${r.completion_tokens}</td>
          <td class="r num">${yuan(r.revenue_micro)}</td><td class="r num">${r.latency_ms}ms</td>
          <td>${r.status === 200 ? '<span class="badge ok">成功</span>' : `<span class="badge danger">${r.status}</span>`}</td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">暂无请求</td></tr>'}</tbody>
      </table></div>
    </div>`;
  el.querySelectorAll('[data-d]').forEach((b) => b.onclick = () => { S.days = Number(b.dataset.d); route(); });
};

/* ------------------------------ 充值 ------------------------------ */

RENDER.topup = async (el) => {
  const d = await api('/api/packages');
  el.innerHTML = `
    <div class="page-head"><h2>充值</h2><p>选择套餐并支付，到账后自动开通。当前付费余额：<b class="num">${yuan(S.me.balance_micro)}</b></p></div>
    <div class="grid3">${d.packages.map((p) => `
      <div class="pkg" data-id="${esc(p.id)}">
        <div class="t">${esc(p.title)}</div>
        <div class="p">¥${(p.amount_fen / 100).toFixed(2)}</div>
        <div class="c">到账额度 <b class="num">${yuan(p.credit_micro)}</b></div>
        <button class="btn primary" data-buy="${esc(p.id)}">立即充值</button>
      </div>`).join('')}</div>

    <div class="card" style="margin-top:16px">
      <h3>支付方式</h3>
      <div class="inline" style="flex-wrap:wrap">
        <select class="input" id="payChannel" style="max-width:220px">
          ${d.epay_enabled ? '<option value="epay_alipay">支付宝</option><option value="epay_wxpay">微信支付</option>' : ''}
          ${d.mock_pay ? '<option value="mock">模拟支付（测试）</option>' : ''}
          <option value="redeem">卡密兑换</option>
        </select>
        <span class="small muted">${d.epay_enabled ? '' : '在线支付渠道未配置：请用卡密兑换，或在 .env 配置 EPAY_*'}</span>
      </div>
      <div id="payResult" style="margin-top:12px"></div>
    </div>

    <div class="card">
      <h3>卡密兑换</h3>
      <div class="inline">
        <input class="input" id="redeemCode" placeholder="输入卡密，例如 RC-XXXX-XXXX-XXXX" style="max-width:320px">
        <button class="btn primary" id="redeemBtn">兑换</button>
      </div>
      <p class="small muted" style="margin:8px 0 0">卡密可向管理员购买；兑换后额度立即到账。</p>
    </div>`;

  el.querySelectorAll('[data-buy]').forEach((b) => b.onclick = async () => {
    const channel = $('#payChannel', el).value;
    if (channel === 'redeem') { $('#redeemCode', el).focus(); return; }
    const pkgId = b.dataset.buy;
    try {
      const r = await api('/api/orders', { method: 'POST', body: { package_id: pkgId, channel } });
      if (r.pay_url) {
        window.open(r.pay_url, '_blank');
        $('#payResult', el).innerHTML = `<div class="card" style="padding:14px"><b>订单已创建：</b><code>${esc(r.order_no)}</code> · 请在支付页面完成付款，到账后自动开通。<br><a href="${esc(r.pay_url)}" target="_blank">如果未自动打开支付页，点这里</a></div>`;
        pollOrder(r.order_no, el);
      }
    } catch (e) { toast(e.message); }
  });

  $('#redeemBtn', el).onclick = async () => {
    const code = $('#redeemCode', el).value.trim();
    if (!code) return;
    try {
      const r = await api('/api/redeem', { method: 'POST', body: { code } });
      toast(`兑换成功，到账 ${yuan(r.credit_micro)}`);
      await refreshMe();
      route();
    } catch (e) { toast(e.message); }
  };
};

async function pollOrder(orderNo, el) {
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    try {
      const o = await api(`/api/orders/${orderNo}`);
      if (o.status === 'fulfilled') {
        toast('支付成功，额度已到账');
        await refreshMe();
        route();
        return;
      }
      if (o.status === 'expired' || o.status === 'canceled') { toast('订单已过期'); return; }
    } catch {}
  }
}

/* ------------------------------ 订单记录 ------------------------------ */

RENDER.orders = async (el) => {
  const d = await api('/api/orders');
  el.innerHTML = `
    <div class="page-head"><h2>订单记录</h2><p>充值订单与状态。</p></div>
    <div class="card" style="padding:0"><div class="table-wrap"><table class="table">
      <thead><tr><th>订单号</th><th>时间</th><th>套餐</th><th class="r">金额</th><th class="r">到账</th><th>渠道</th><th>状态</th></tr></thead>
      <tbody>${d.orders.map((o) => `<tr>
        <td><code>${esc(o.order_no)}</code></td><td class="num small">${fmtTime(o.created_at)}</td>
        <td>${esc(o.package_id)}</td><td class="r num">¥${(o.amount_fen / 100).toFixed(2)}</td>
        <td class="r num">${yuan(o.credit_micro)}</td><td>${esc(o.channel)}</td>
        <td><span class="badge ${o.status === 'fulfilled' ? 'ok' : o.status === 'pending' ? 'warn' : ''}">${ORDER_STATUS[o.status] || o.status}</span></td>
      </tr>`).join('') || '<tr><td colspan="7" class="empty">暂无订单</td></tr>'}</tbody>
    </table></div></div>`;
};

/* ------------------------------ 每日签到 ------------------------------ */

RENDER.checkin = async (el) => {
  const d = await api('/api/checkin/status');
  el.innerHTML = `
    <div class="page-head"><h2>每日签到</h2><p>每日签到送 50 万免费 token，连续第 7 天送 100 万；额度 7 天有效，仅限免费额度可用模型。</p></div>
    <div class="grid2">
      <div class="card">
        <h3>今日签到</h3>
        <div class="stats" style="grid-template-columns:1fr 1fr;margin-bottom:14px">
          <div class="stat"><div class="k">连续签到</div><div class="v">${d.streak} 天</div></div>
          <div class="stat"><div class="k">免费额度</div><div class="v">${yuan(d.free_balance_micro)}</div><div class="s">${d.free_balance_tokens} token 等值</div></div>
        </div>
        <button class="btn primary" id="checkinBtn" ${d.checked_in_today ? 'disabled' : ''}>${d.checked_in_today ? '今日已签到' : `签到领取 ${(d.today_reward_tokens / 10000)} 万 token`}</button>
        <p class="small muted" style="margin-top:10px">补签卡：${d.makeup_cards} 张（连续签到满 7 天赠送 1 张）</p>
      </div>
      <div class="card">
        <h3>最近 7 天</h3>
        <div class="cal">${d.calendar.map((c) => `<div class="day ${c.checked ? 'done' : ''} ${c.date === d.date ? 'today' : ''}"><div class="d">${c.date.slice(5)}</div><div>${c.checked ? '✓' : '—'}</div></div>`).join('')}</div>
      </div>
    </div>
    <div class="card">
      <h3>补签</h3>
      <div class="inline">
        <input class="input" type="date" id="makeupDate" style="max-width:180px">
        <button class="btn" id="makeupBtn" ${d.makeup_cards < 1 ? 'disabled' : ''}>消耗 1 张补签卡</button>
        <span class="small muted">仅可补最近 3 天内漏签日期，每月最多 2 次</span>
      </div>
    </div>`;

  $('#checkinBtn', el).onclick = async () => {
    try {
      const r = await api('/api/checkin', { method: 'POST', body: {} });
      toast(r.already ? '今日已签到' : `签到成功，领取 ${(r.reward_tokens / 10000)} 万 token`);
      await refreshMe();
      route();
    } catch (e) { toast(e.message); }
  };
  $('#makeupBtn', el).onclick = async () => {
    const date = $('#makeupDate', el).value;
    if (!date) return toast('请选择日期');
    try {
      const r = await api('/api/checkin/makeup', { method: 'POST', body: { date } });
      toast(`补签成功，连续 ${r.streak} 天`);
      await refreshMe();
      route();
    } catch (e) { toast(e.message); }
  };
};

/* ------------------------------ 分销推广（T2T2C） ------------------------------ */

RENDER.reseller = async (el) => {
  const [sum, cus] = await Promise.all([api('/api/reseller/summary'), api('/api/reseller/customers')]);
  const link = `${location.origin}/app?invite=${sum.invite_code || ''}`;
  el.innerHTML = `
    <div class="page-head"><h2>分销推广</h2><p>平台 → 分销商 → 用户：邀请好友注册，好友每笔充值自动返佣 ${(sum.commission_rate * 100).toFixed(0)}%。</p></div>
    ${!sum.is_reseller ? `<div class="card"><p>当前账号还不是分销商。联系管理员开通后即可获得邀请码与佣金。</p></div>` : ''}
    <div class="stats">
      <div class="stat"><div class="k">我的邀请码</div><div class="v" style="font-size:20px">${esc(sum.invite_code || '—')}</div><div class="s"><a href="#" id="copyInvite">复制邀请链接</a></div></div>
      <div class="stat"><div class="k">已邀请客户</div><div class="v">${sum.customers}</div></div>
      <div class="stat"><div class="k">累计佣金</div><div class="v">${yuan(sum.total_commission_micro)}</div></div>
      <div class="stat"><div class="k">可提现佣金</div><div class="v">${yuan(sum.commission_micro)}</div><div class="s">待处理 ${yuan(sum.pending_withdraw_micro)}</div></div>
    </div>
    <div class="card">
      <h3>提现申请</h3>
      <div class="inline">
        <input class="input" id="withdrawAmount" type="number" min="1" step="0.01" placeholder="提现金额（元）" style="max-width:200px">
        <button class="btn primary" id="withdrawBtn">申请提现</button>
        <span class="small muted">提交后由管理员审核打款</span>
      </div>
    </div>
    <div class="card"><h3>我的客户</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>邮箱</th><th>注册时间</th><th class="r">累计消费</th></tr></thead>
        <tbody>${cus.customers.map((c) => `<tr><td>${esc(c.email)}</td><td class="num small">${fmtTime(c.created_at)}</td><td class="r num">${yuan(c.spent_micro)}</td></tr>`).join('') || '<tr><td colspan="3" class="empty">还没有邀请客户</td></tr>'}</tbody>
      </table></div>
    </div>`;
  const ci = $('#copyInvite', el);
  if (ci) ci.onclick = (e) => { e.preventDefault(); copyText(link, '邀请链接已复制'); };
  $('#withdrawBtn', el).onclick = async () => {
    const yuanAmt = Number($('#withdrawAmount', el).value);
    if (!yuanAmt || yuanAmt <= 0) return toast('请输入正确金额');
    try {
      await api('/api/reseller/withdraw', { method: 'POST', body: { amount_micro: Math.round(yuanAmt * 1e6) } });
      toast('提现申请已提交');
      route();
    } catch (e) { toast(e.message); }
  };
};

/* ------------------------------ API 文档 ------------------------------ */

RENDER.docs = async (el) => {
  const base = `${location.origin}/v1`;
  el.innerHTML = `
    <div class="page-head"><h2>API 文档</h2><p>OpenAI 兼容接口，支持流式输出。</p></div>
    <div class="card doc">
      <h3>Base URL</h3>
      <div class="keybox"><span class="grow">${esc(base)}</span><button class="btn sm" id="copyBase">复制</button></div>
      <h3>鉴权</h3>
      <p>请求头携带 <code>Authorization: Bearer sk-relay-...</code>（也兼容 <code>x-api-key</code>）。</p>
      <h3>GET /v1/models</h3>
      <p>返回可用模型列表（OpenAI 标准格式）。</p>
      <h3>POST /v1/chat/completions</h3>
      <div class="codebox">curl ${base}/chat/completions \\
  -H "Authorization: Bearer sk-relay-你的Key" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"openai","messages":[{"role":"user","content":"你好"}],"stream":true}'</div>
      <p>支持 <code>stream: true</code>，返回 SSE；错误格式统一为 <code>{"error":{"message","type","code"}}</code>。</p>
      <h3>计费规则</h3>
      <p>按实际 token 用量扣费：<code>输入 tokens × 输入单价 + 输出 tokens × 输出单价</code>。先扣免费额度（最早到期批次），再扣付费余额。上游失败不扣费。</p>
      <h3>限速</h3>
      <p>每个密钥默认 30 RPM；使用免费额度时 20 RPM、每日 100 次。超出返回 429 与 <code>Retry-After</code>。</p>
      <h3>错误码</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>HTTP</th><th>code</th><th>含义</th></tr></thead>
        <tbody>
          <tr><td>401</td><td>authentication_error</td><td>缺少或无效的 API Key</td></tr>
          <tr><td>402</td><td>insufficient_balance</td><td>余额不足</td></tr>
          <tr><td>402</td><td>free_model_only</td><td>该模型不支持免费额度</td></tr>
          <tr><td>404</td><td>model_not_found</td><td>模型不存在或未启用</td></tr>
          <tr><td>429</td><td>rate_limit_exceeded</td><td>超过频率限制</td></tr>
          <tr><td>502</td><td>upstream_error</td><td>上游暂不可用，未扣费</td></tr>
        </tbody>
      </table></div>
    </div>`;
  $('#copyBase', el).onclick = () => copyText(base);
};

/* ------------------------------ 平台管理 ------------------------------ */

RENDER.admin = async (el) => {
  if (S.me.role !== 'admin') { el.innerHTML = '<div class="card">需要管理员权限</div>'; return; }
  const [st, users, orders, codes, wds] = await Promise.all([
    api('/api/admin/stats'), api('/api/admin/users'), api('/api/admin/orders'),
    api('/api/admin/codes'), api('/api/admin/withdrawals'),
  ]);
  el.innerHTML = `
    <div class="page-head"><h2>平台管理</h2><p>营收、用户、订单、卡密与分销提现。</p></div>
    <div class="stats">
      <div class="stat"><div class="k">今日营收</div><div class="v">¥${(st.today_revenue_fen / 100).toFixed(2)}</div><div class="s">${st.today_orders} 笔订单</div></div>
      <div class="stat"><div class="k">今日请求</div><div class="v">${st.today_requests}</div><div class="s">${st.today_tokens} tokens</div></div>
      <div class="stat"><div class="k">今日用量收入</div><div class="v">${yuan(st.today_revenue_micro)}</div></div>
      <div class="stat"><div class="k">注册用户</div><div class="v">${st.users}</div></div>
    </div>

    <div class="card">
      <h3>生成卡密</h3>
      <div class="inline" style="flex-wrap:wrap">
        <input class="input" id="codeCount" type="number" value="5" min="1" max="100" style="width:100px" placeholder="数量">
        <input class="input" id="codeCredit" type="number" value="10" min="1" step="1" style="width:130px" placeholder="额度（元）">
        <button class="btn primary" id="genCodesBtn">生成</button>
        <button class="btn" id="probeBtn">立即探活一轮</button>
        <span class="small muted" id="genOut"></span>
      </div>
    </div>

    <div class="card"><h3>最近订单</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>订单号</th><th>用户</th><th class="r">金额</th><th class="r">到账</th><th>渠道</th><th>状态</th><th></th></tr></thead>
        <tbody>${orders.orders.map((o) => `<tr>
          <td><code>${esc(o.order_no)}</code></td><td>#${o.account_id}</td>
          <td class="r num">¥${(o.amount_fen / 100).toFixed(2)}</td><td class="r num">${yuan(o.credit_micro)}</td>
          <td>${esc(o.channel)}</td><td><span class="badge ${o.status === 'fulfilled' ? 'ok' : ''}">${ORDER_STATUS[o.status] || o.status}</span></td>
          <td class="r">${o.status === 'fulfilled' ? `<button class="btn sm danger" data-refund="${esc(o.order_no)}">退款</button>` : ''}</td>
        </tr>`).join('') || '<tr><td colspan="7" class="empty">暂无订单</td></tr>'}</tbody>
      </table></div>
    </div>

    <div class="card"><h3>用户</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>ID</th><th>邮箱</th><th>角色</th><th class="r">付费余额</th><th class="r">免费额度</th><th class="r">累计消费</th><th></th></tr></thead>
        <tbody>${users.users.map((u) => `<tr>
          <td>${u.id}</td><td>${esc(u.email)}</td><td>${esc(u.role)}</td>
          <td class="r num">${yuan(u.balance_micro)}</td><td class="r num">${yuan(u.free_balance_micro)}</td><td class="r num">${yuan(u.spent_micro)}</td>
          <td class="r">${u.role === 'user' ? `<button class="btn sm" data-promote="${u.id}">设为分销商</button>` : ''}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>

    <div class="card"><h3>卡密</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>卡密</th><th class="r">额度</th><th>状态</th><th>批次</th></tr></thead>
        <tbody>${codes.codes.map((c) => `<tr><td><code>${esc(c.code)}</code></td><td class="r num">${yuan(c.credit_micro)}</td>
          <td>${c.status === 'unused' ? '<span class="badge ok">未使用</span>' : '<span class="badge">已使用</span>'}</td><td>${esc(c.batch)}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">暂无卡密</td></tr>'}</tbody>
      </table></div>
    </div>

    <div class="card"><h3>提现申请</h3>
      <div class="table-wrap"><table class="table">
        <thead><tr><th>ID</th><th>用户</th><th class="r">金额</th><th>状态</th><th></th></tr></thead>
        <tbody>${wds.withdrawals.map((w) => `<tr><td>${w.id}</td><td>${esc(w.email)}</td><td class="r num">${yuan(w.amount_micro)}</td>
          <td>${w.status}</td><td class="r">${w.status === 'pending' ? `<button class="btn sm" data-wd="${w.id}" data-act="paid">已打款</button> <button class="btn sm danger" data-wd="${w.id}" data-act="rejected">驳回</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">暂无提现申请</td></tr>'}</tbody>
      </table></div>
    </div>`;

  $('#genCodesBtn', el).onclick = async () => {
    const count = Number($('#codeCount', el).value);
    const yuanAmt = Number($('#codeCredit', el).value);
    try {
      const r = await api('/api/admin/codes', { method: 'POST', body: { count, credit_micro: Math.round(yuanAmt * 1e6) } });
      $('#genOut', el).textContent = `已生成 ${r.codes.length} 张：` + r.codes.join('  ');
      toast('卡密已生成');
    } catch (e) { toast(e.message); }
  };
  $('#probeBtn', el).onclick = async () => {
    try { await api('/api/admin/probe/run', { method: 'POST', body: {} }); toast('已触发探活，稍后刷新模型列表'); } catch (e) { toast(e.message); }
  };
  el.querySelectorAll('[data-promote]').forEach((b) => b.onclick = async () => {
    try {
      const r = await api('/api/admin/reseller', { method: 'POST', body: { account_id: Number(b.dataset.promote), rate: 0.1 } });
      toast('已设为分销商，邀请码 ' + r.invite_code);
      route();
    } catch (e) { toast(e.message); }
  });
  el.querySelectorAll('[data-refund]').forEach((b) => b.onclick = async () => {
    if (!confirm('确认退款？将从用户余额扣回到账额度。')) return;
    try { await api(`/api/admin/orders/${encodeURIComponent(b.dataset.refund)}/refund`, { method: 'POST', body: {} }); toast('已退款'); route(); }
    catch (e) { toast(e.message); }
  });
  el.querySelectorAll('[data-wd]').forEach((b) => b.onclick = async () => {
    try { await api(`/api/admin/withdrawals/${b.dataset.wd}`, { method: 'POST', body: { action: b.dataset.act } }); toast('已处理'); route(); }
    catch (e) { toast(e.message); }
  });
};

/* ------------------------------ 启动 ------------------------------ */

function bindGlobal() {
  $('#authSubmit').onclick = submitAuth;
  $('#authSwitch').onclick = (e) => { e.preventDefault(); showAuth(S.authMode === 'login' ? 'register' : 'login'); };
  $('#authPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') submitAuth(); });
  $('#logoutBtn').onclick = async (e) => {
    e.preventDefault();
    try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch {}
    S.me = null; S.tempKey = null;
    showAuth('login');
  };
  $('#menuBtn').onclick = () => $('#side').classList.toggle('open');
  window.addEventListener('hashchange', route);
}

async function boot() {
  bindGlobal();
  const qs = new URLSearchParams(location.search);
  if (qs.get('invite')) { $('#authInvite').value = qs.get('invite'); }
  try {
    const d = await api('/api/me');
    S.me = d.account;
    if (qs.get('invite')) { S.authMode = 'register'; }
    await enterApp();
  } catch {
    showAuth(qs.get('invite') ? 'register' : 'login');
  }
}

boot();
