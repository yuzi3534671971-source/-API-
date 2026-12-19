/**
 * 端到端测试：起 mock 上游 + 真实服务（临时 SQLite），走完整业务流
 * 运行：node test/e2e.mjs
 */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8790;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = '/tmp/relay-e2e.db';

let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra !== undefined ? ' → ' + JSON.stringify(extra) : ''}`); }
};

/* ---------- mock 上游 ---------- */
const up = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch {}
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 50 } })}\n\n`,
        'data: [DONE]\n\n',
      ];
      let i = 0;
      const tick = () => { if (i >= chunks.length) return res.end(); res.write(chunks[i++]); setTimeout(tick, 5); };
      return tick();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-test', object: 'chat.completion', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
    }));
  });
});
await new Promise((r) => up.listen(9911, '127.0.0.1', r));

/* ---------- 启动服务 ---------- */
for (const f of [DB, DB + '-wal', DB + '-shm']) { try { rmSync(f); } catch {} }
const env = {
  ...process.env,
  PORT: String(PORT), DB_FILE: DB,
  ADMIN_EMAIL: 'admin@test.com', ADMIN_PASSWORD: 'admin123456',
  UPSTREAMS: JSON.stringify([{ name: 'mock', base: 'http://127.0.0.1:9911/v1', key: 'test-up-key', models: ['test-model', 'paid-model'], weight: 1 }]),
  PRICING: JSON.stringify({
    'test-model': { in: 10, out: 20, cost_in: 5, cost_out: 10, free_eligible: 1 },
    'paid-model': { in: 10, out: 20, cost_in: 5, cost_out: 10, free_eligible: 0 },
  }),
  PACKAGES: JSON.stringify([{ id: 'p10', title: '¥10 包', amount_fen: 1000, credit_micro: 10000000 }]),
  SIGNUP_BONUS_MICRO: '0',
  MOCK_PAY: '1',
  EPAY_GATEWAY: 'http://epay.mock', EPAY_PID: '1001', EPAY_KEY: 'testkey',
  PROBE_ENABLED: '0',
  COMMISSION_RATE: '0.1',
};
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));

for (let i = 0; i < 50; i++) {
  try { const r = await fetch(BASE + '/api/public/site'); if (r.ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 200));
}

/* ---------- 工具 ---------- */
async function req(path, { method = 'GET', body, cookie, key } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  const setCookie = r.headers.get('set-cookie') || '';
  const sid = setCookie.match(/sid=([^;]+)/)?.[1];
  return { status: r.status, text, json, cookie: sid ? `sid=${sid}` : null, headers: r.headers };
}
const epaySign = (params, key) => {
  const ks = Object.keys(params).filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== '' && params[k] != null).sort();
  return crypto.createHash('md5').update(ks.map((k) => `${k}=${params[k]}`).join('&') + key).digest('hex');
};

console.log('\n=== API Relay E2E ===\n');

// 1. 公开信息
let r = await req('/api/public/site');
ok(r.status === 200 && r.json.pricing.some((p) => p.model === 'test-model'), '公开站点信息与定价');

// 2. 注册
r = await req('/api/auth/register', { method: 'POST', body: { email: 'u1@test.com', password: 'pass123456' } });
ok(r.status === 201 && r.json.api_key && r.json.api_key.startsWith('sk-relay-'), '注册返回 API Key', r.json);
const key1 = r.json.api_key; const c1 = r.cookie;

// 3. 签到
r = await req('/api/checkin/status', { cookie: c1 });
ok(r.status === 200 && r.json.checked_in_today === false, '签到状态：今日未签');
r = await req('/api/checkin', { method: 'POST', body: {}, cookie: c1 });
ok(r.status === 200 && r.json.already === false && r.json.reward_tokens === 500000, '首次签到发放 50 万 token', r.json);
r = await req('/api/checkin', { method: 'POST', body: {}, cookie: c1 });
ok(r.status === 200 && r.json.already === true, '重复签到幂等 already=true');
r = await req('/api/me', { cookie: c1 });
ok(r.json.account.free_balance_micro === 500000, '免费额度到账 500000', r.json.account.free_balance_micro);

// 4. 无余额调用免费模型（走免费额度）
r = await req('/v1/chat/completions', { method: 'POST', key: key1, body: { model: 'test-model', messages: [{ role: 'user', content: 'hi' }] } });
ok(r.status === 200 && r.json.choices, '非流式调用成功', r.status);
r = await req('/api/me', { cookie: c1 });
// 100*10 + 50*20 = 2000
ok(r.json.account.free_balance_micro === 500000 - 2000, '免费额度精确扣减 2000', r.json.account.free_balance_micro);

// 5. 流式调用
r = await req('/v1/chat/completions', { method: 'POST', key: key1, body: { model: 'test-model', stream: true, messages: [{ role: 'user', content: 'hi' }] } });
ok(r.status === 200 && r.text.includes('data: [DONE]'), '流式透传正常');
await new Promise((res) => setTimeout(res, 200));
r = await req('/api/me', { cookie: c1 });
ok(r.json.account.free_balance_micro === 500000 - 4000, '流式按 usage 扣减 2000', r.json.account.free_balance_micro);

// 6. 非 free_eligible 模型无付费余额 → 402
r = await req('/v1/chat/completions', { method: 'POST', key: key1, body: { model: 'paid-model', messages: [{ role: 'user', content: 'hi' }] } });
ok(r.status === 402, '非免费额度模型且无付费余额返回 402', r.status);

// 7. 未知模型 404
r = await req('/v1/chat/completions', { method: 'POST', key: key1, body: { model: 'nope', messages: [] } });
ok(r.status === 404, '未知模型返回 404', r.status);

// 8. 管理员登录 + 生成卡密 + 用户兑换
r = await req('/api/auth/login', { method: 'POST', body: { email: 'admin@test.com', password: 'admin123456' } });
const adminCookie = r.cookie;
ok(r.status === 200 && adminCookie, '管理员登录');
r = await req('/api/admin/codes', { method: 'POST', cookie: adminCookie, body: { count: 1, credit_micro: 1000000 } });
const code = r.json.codes[0];
ok(r.status === 200 && code, '生成卡密', code);
r = await req('/api/redeem', { method: 'POST', cookie: c1, body: { code } });
ok(r.status === 200 && r.json.balance_micro === 1000000, '卡密兑换到账 1 元', r.json);
r = await req('/api/redeem', { method: 'POST', cookie: c1, body: { code } });
ok(r.status === 404, '卡密重复兑换被拒', r.status);

// 9. 付费模型调用（先免费额度还是先付费？免费额度还剩 496000，先扣免费）
r = await req('/v1/chat/completions', { method: 'POST', key: key1, body: { model: 'paid-model', messages: [{ role: 'user', content: 'hi' }] } });
ok(r.status === 200, '有付费余额后可调用付费模型', r.status);
r = await req('/api/me', { cookie: c1 });
ok(r.json.account.free_balance_micro === 494000 && r.json.account.balance_micro === 1000000, '先扣免费额度，再扣付费余额', { free: r.json.account.free_balance_micro, paid: r.json.account.balance_micro });

// 10. 订单：mock 支付
r = await req('/api/orders', { method: 'POST', cookie: c1, body: { package_id: 'p10', channel: 'mock' } });
const orderNo = r.json.order_no;
ok(r.status === 200 && orderNo, '创建 mock 支付订单', r.json);
r = await req('/api/orders', { method: 'POST', cookie: c1, body: { package_id: 'p10', channel: 'mock' } });
ok(r.json.reused === true && r.json.order_no === orderNo, '30 秒内重复下单复用同一订单');
r = await req(`/api/pay/mock?order_no=${orderNo}`);
ok(r.status === 302, '模拟支付回调 302');
r = await req(`/api/orders/${orderNo}`, { cookie: c1 });
ok(r.json.status === 'fulfilled', '订单状态 fulfilled', r.json.status);
r = await req('/api/me', { cookie: c1 });
ok(r.json.account.balance_micro === 11000000, '充值到账 10 元', r.json.account.balance_micro);
// 重复回调幂等
await req(`/api/pay/mock?order_no=${orderNo}`);
r = await req('/api/me', { cookie: c1 });
ok(r.json.account.balance_micro === 11000000, '重复支付回调不重复入账');

// 11. 易支付：签名下单 + 回调验签 + 幂等 + 篡改金额
r = await req('/api/orders', { method: 'POST', cookie: c1, body: { package_id: 'p10', channel: 'epay_alipay' } });
const epayOrder = r.json.order_no;
ok(r.status === 200 && r.json.pay_url.includes('sign='), '易支付下单生成签名 pay_url', r.json.pay_url && r.json.pay_url.slice(0, 80));
const params = { pid: '1001', trade_no: 'T' + Date.now(), out_trade_no: epayOrder, type: 'alipay', name: '¥10 包', money: '10.00', trade_status: 'TRADE_SUCCESS' };
params.sign = epaySign(params, 'testkey'); params.sign_type = 'MD5';
r = await req('/api/pay/epay/notify?' + new URLSearchParams(params).toString());
ok(r.text === 'success', '易支付合法回调返回 success', r.text);
r = await req(`/api/orders/${epayOrder}`, { cookie: c1 });
ok(r.json.status === 'fulfilled', '易支付回调后订单 fulfilled');
const balAfterEpay = (await req('/api/me', { cookie: c1 })).json.account.balance_micro;
r = await req('/api/pay/epay/notify?' + new URLSearchParams(params).toString());
ok(r.text === 'success', '易支付重复回调仍返回 success');
const balAfterDup = (await req('/api/me', { cookie: c1 })).json.account.balance_micro;
ok(balAfterDup === balAfterEpay, '易支付重复回调不重复入账');
const bad = { ...params, trade_no: 'T' + Date.now(), money: '0.01' };
bad.sign = epaySign(bad, 'testkey');
r = await req('/api/pay/epay/notify?' + new URLSearchParams(bad).toString());
ok(r.text === 'fail', '金额不一致的回调被拒绝');

// 12. 分销（T2T2C）
r = await req('/api/auth/register', { method: 'POST', body: { email: 'reseller@test.com', password: 'pass123456' } });
const resellerCookie = r.cookie; const resellerId = r.json.account.id;
r = await req('/api/admin/reseller', { method: 'POST', cookie: adminCookie, body: { account_id: resellerId, rate: 0.1 } });
const inviteCode = r.json.invite_code;
ok(r.status === 200 && inviteCode, '设为分销商并生成邀请码', r.json);
r = await req('/api/auth/register', { method: 'POST', body: { email: 'c2@test.com', password: 'pass123456', invite_code: inviteCode } });
const c2 = r.cookie;
r = await req('/api/orders', { method: 'POST', cookie: c2, body: { package_id: 'p10', channel: 'mock' } });
await req(`/api/pay/mock?order_no=${r.json.order_no}`);
r = await req('/api/reseller/summary', { cookie: resellerCookie });
ok(r.json.customers === 1 && r.json.commission_micro === 1000000, '分销商获得 10% 佣金（1 元）', r.json);

// 13. 退款
r = await req(`/api/admin/orders/${epayOrder}/refund`, { method: 'POST', cookie: adminCookie, body: {} });
ok(r.status === 200, '管理员退款成功');
r = await req(`/api/orders/${epayOrder}`, { cookie: c1 });
ok(r.json.status === 'refunded', '订单状态 refunded');
r = await req('/api/usage?days=7', { cookie: c1 });
ok(r.json.summary.requests === 3, '用量统计 3 笔请求', r.json.summary.requests);

// 14. 管理统计
r = await req('/api/admin/stats', { cookie: adminCookie });
ok(r.status === 200 && r.json.today_orders >= 1, '管理统计接口', r.json);

// 15. 权限
r = await req('/api/admin/stats', { cookie: c1 });
ok(r.status === 403, '普通用户访问管理接口 403', r.status);
r = await req('/v1/models', { key: 'sk-relay-invalid' });
ok(r.status === 401, '无效 key 返回 401', r.status);

child.kill();
up.close();
console.log(`\n结果：${pass} 通过 / ${fail} 失败\n`);
process.exit(fail ? 1 : 0);
