-- API Relay 完整表结构（SQLite / node:sqlite）
-- 单位：人民币金额用分（_fen）；额度用微元（_micro，1 元 = 1,000,000 微元）
-- 时间：UTC 毫秒；业务日期 day 按 Asia/Shanghai 计算

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','reseller','admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
  balance_micro INTEGER NOT NULL DEFAULT 0 CHECK(balance_micro >= 0),
  free_balance_micro INTEGER NOT NULL DEFAULT 0 CHECK(free_balance_micro >= 0),
  frozen_micro INTEGER NOT NULL DEFAULT 0 CHECK(frozen_micro >= 0),
  spent_micro INTEGER NOT NULL DEFAULT 0,
  commission_micro INTEGER NOT NULL DEFAULT 0,
  commission_rate REAL NOT NULL DEFAULT 0,
  invite_code TEXT UNIQUE,
  reseller_id INTEGER,
  streak INTEGER NOT NULL DEFAULT 0,
  last_checkin_date TEXT,
  makeup_cards INTEGER NOT NULL DEFAULT 0,
  first_call_at INTEGER,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  key_last4 TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  name TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
  rpm INTEGER NOT NULL DEFAULT 30,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_keys_account ON api_keys(account_id);

CREATE TABLE IF NOT EXISTS credit_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('checkin','makeup','promo','admin')),
  source_key TEXT NOT NULL UNIQUE,
  tokens_granted INTEGER NOT NULL,
  amount_micro INTEGER NOT NULL,
  remaining_micro INTEGER NOT NULL CHECK(remaining_micro >= 0),
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','used','expired','void')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grants_consume ON credit_grants(account_id, status, expires_at);

CREATE TABLE IF NOT EXISTS checkin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  checkin_date TEXT NOT NULL,
  streak INTEGER NOT NULL,
  reward_tokens INTEGER NOT NULL,
  reward_micro INTEGER NOT NULL,
  grant_id INTEGER,
  is_makeup INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(account_id, checkin_date)
);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  bucket TEXT NOT NULL DEFAULT 'paid' CHECK(bucket IN ('paid','free','commission')),
  type TEXT NOT NULL CHECK(type IN ('topup','bonus','consume','refund','adjust','expire','grant','commission','withdraw')),
  amount_micro INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_acc ON ledger(account_id, created_at);

CREATE TABLE IF NOT EXISTS usage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE,
  account_id INTEGER NOT NULL,
  key_id INTEGER NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  price_in_micro INTEGER NOT NULL,
  price_out_micro INTEGER NOT NULL,
  cost_in_micro INTEGER NOT NULL,
  cost_out_micro INTEGER NOT NULL,
  revenue_micro INTEGER NOT NULL,
  cost_micro INTEGER NOT NULL,
  status INTEGER NOT NULL,
  estimated INTEGER NOT NULL DEFAULT 0,
  stream INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  day TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_acc_time ON usage_log(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_day ON usage_log(day);

CREATE TABLE IF NOT EXISTS packages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  amount_fen INTEGER NOT NULL,
  credit_micro INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS pricing (
  model TEXT PRIMARY KEY,
  price_in_micro INTEGER NOT NULL DEFAULT 0,
  price_out_micro INTEGER NOT NULL DEFAULT 0,
  cost_in_micro INTEGER NOT NULL DEFAULT 0,
  cost_out_micro INTEGER NOT NULL DEFAULT 0,
  context INTEGER NOT NULL DEFAULT 0,
  free_eligible INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no TEXT NOT NULL UNIQUE,
  account_id INTEGER NOT NULL,
  reseller_id INTEGER,
  package_id TEXT NOT NULL,
  amount_fen INTEGER NOT NULL CHECK(amount_fen >= 0),
  credit_micro INTEGER NOT NULL CHECK(credit_micro > 0),
  commission_micro INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','fulfilled','canceled','expired','refunded')),
  trade_no TEXT,
  pay_url TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  paid_at INTEGER,
  fulfilled_at INTEGER,
  refunded_at INTEGER,
  refund_fen INTEGER NOT NULL DEFAULT 0,
  meta TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_acc ON orders(account_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_trade ON orders(channel, trade_no) WHERE trade_no IS NOT NULL;

CREATE TABLE IF NOT EXISTS redeem_codes (
  code TEXT PRIMARY KEY,
  batch TEXT NOT NULL,
  credit_micro INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'unused' CHECK(status IN ('unused','used','void')),
  used_by INTEGER,
  used_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pay_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL,
  order_no TEXT,
  trade_no TEXT,
  raw TEXT NOT NULL,
  sign_ok INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notify_order ON pay_notifications(order_no);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  amount_micro INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','rejected')),
  created_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE TABLE IF NOT EXISTS model_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT NOT NULL,
  upstream TEXT NOT NULL,
  ts INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  error_code TEXT,
  ttft_ms INTEGER,
  total_ms INTEGER,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  tokens_per_sec REAL
);
CREATE INDEX IF NOT EXISTS idx_probe_model_ts ON model_probes(model, ts);

CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY,
  v TEXT
);
