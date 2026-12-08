/**
 * SQLite database initializer for offline Desktop mode.
 *
 * Uses sql.js (pure-JS SQLite compiled from C via Emscripten) so no native
 * build tools are needed.  The DB file lives at %APPDATA%/ccms/ccms.db on
 * Windows and is created automatically on first launch.
 */

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

let _db: SqlJsDatabase | null = null;

// ─── Transaction support ──────────────────────────────────────────────────────

/**
 * When > 0, saveDatabase() becomes a no-op.
 * Ref-counted so nested or concurrent callers never prematurely un-suppress saves
 * or leak suppression across exceptions.
 */
let _suppressSaveDepth = 0;

export function setSuppressSave(value: boolean): void {
  if (value) {
    _suppressSaveDepth++;
  } else {
    _suppressSaveDepth = Math.max(0, _suppressSaveDepth - 1);
  }
}

export function isSaveSuppressed(): boolean {
  return _suppressSaveDepth > 0;
}

/**
 * Serializes async SQLite transactions on the single shared sql.js instance so
 * concurrent requests (e.g. double-clicks, LAN terminals, or background sync)
 * never collide with "cannot start a transaction within a transaction" and
 * never leak save suppression.
 */
let _txChain: Promise<void> = Promise.resolve();

export async function withSqliteTransaction<T>(
  fn: (db: SqlJsDatabase | null) => Promise<T> | T,
  opts: { autoSave?: boolean } = {}
): Promise<T> {
  const autoSave = opts.autoSave !== false;
  let releaseGate!: () => void;
  const nextGate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const prevGate = _txChain;
  _txChain = prevGate.then(() => nextGate, () => nextGate);

  await prevGate;

  let db: SqlJsDatabase | null = null;
  try {
    db = getDb();
  } catch {
    db = null;
  }

  let startedTx = false;
  try {
    if (db) {
      try {
        db.run('BEGIN');
        startedTx = true;
        setSuppressSave(true);
      } catch (beginErr: any) {
        const msg = String(beginErr?.message || beginErr || '');
        if (!/within a transaction/i.test(msg)) {
          throw beginErr;
        }
        // Already inside an outer transaction (e.g. unit test harness); run inline without nested BEGIN
        startedTx = false;
      }
    }

    const result = await fn(db);

    if (startedTx && db) {
      db.run('COMMIT');
      setSuppressSave(false);
      startedTx = false;
      if (autoSave) {
        saveDatabase();
      }
    }
    return result;
  } catch (err) {
    if (startedTx && db) {
      try {
        db.run('ROLLBACK');
      } catch (rbErr: any) {
        console.error('[database] SQLite rollback failed:', rbErr?.message || rbErr);
      }
      setSuppressSave(false);
    }
    throw err;
  } finally {
    releaseGate();
  }
}

/** Resolve the data directory.  On Windows → %APPDATA%/ccms (isolated temp dir during tests). */
function getDataDir(): string {
  if (process.env.CCMS_DB_DIR) {
    if (!fs.existsSync(process.env.CCMS_DB_DIR)) fs.mkdirSync(process.env.CCMS_DB_DIR, { recursive: true });
    return process.env.CCMS_DB_DIR;
  }
  if (process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') {
    const testDir = path.join(os.tmpdir(), 'ccms-vitest', `pid-${process.pid}`);
    if (!fs.existsSync(testDir)) fs.mkdirSync(testDir, { recursive: true });
    return testDir;
  }
  const base =
    process.env.APPDATA ||
    (process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Roaming')
      : path.join(os.homedir(), '.config'));
  const dir = path.join(base, 'ccms');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Full path to the SQLite file. */
export function getDbPath(): string {
  return path.join(getDataDir(), 'ccms.db');
}

/** Directory where rotating daily SQLite backups are stored. */
export function getBackupsDir(): string {
  const dir = path.join(getDataDir(), 'backups');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ─── Schema ──────────────────────────────────────────────────────────────────

const SCHEMA = `
-- tenant_config
CREATE TABLE IF NOT EXISTS tenant_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  tenant_name TEXT NOT NULL,
  owner_email TEXT NOT NULL,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  plan TEXT NOT NULL DEFAULT 'monthly_full',
  expires_at TEXT,
  trial_started_at TEXT,
  trial_ends_at TEXT,
  plan_ends_at TEXT,
  is_grandfathered INTEGER NOT NULL DEFAULT 0,
  signed_license_token TEXT,
  license_key_id TEXT,
  last_server_time_at TEXT,
  last_local_check_at TEXT,
  last_successful_sync_at TEXT,
  clock_tampered INTEGER NOT NULL DEFAULT 0,
  sync_token TEXT,
  activated_at TEXT,
  last_checked_at TEXT
);

-- users (mirrors auth.users in Supabase)
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  full_name     TEXT,
  role          TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('admin','staff','waiter','kitchen')),
  password_hash TEXT,                       -- bcrypt hash for local auth
  phone         TEXT,
  last_login_at TEXT,
  tenant_id     TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  synced        INTEGER NOT NULL DEFAULT 0,
  synced_at     TEXT
);

-- devices
CREATE TABLE IF NOT EXISTS devices (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  type            TEXT NOT NULL DEFAULT 'pc' CHECK (type IN ('pc','console','vr','table')),
  status          TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','in_use','reserved','offline')),
  specs           TEXT,
  hourly_rate     REAL NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0),
  hourly_rate_multi REAL NOT NULL DEFAULT 0 CHECK (hourly_rate_multi >= 0),
  archived        INTEGER NOT NULL DEFAULT 0,
  tenant_id       TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  synced          INTEGER NOT NULL DEFAULT 0,
  synced_at       TEXT
);

-- customers
CREATE TABLE IF NOT EXISTS customers (
  id          TEXT PRIMARY KEY,
  username    TEXT UNIQUE,
  name        TEXT NOT NULL,
  phone       TEXT,
  email       TEXT,
  tenant_id   TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

-- sessions
CREATE TABLE IF NOT EXISTS sessions (
  id                    TEXT PRIMARY KEY,
  device_id             TEXT NOT NULL REFERENCES devices(id),
  customer_id           TEXT REFERENCES customers(id),
  started_at            TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at              TEXT,
  duration_minutes      INTEGER,
  total_cost            REAL,
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  session_type          TEXT NOT NULL DEFAULT 'open' CHECK (session_type IN ('open','fixed')),
  play_mode             TEXT NOT NULL DEFAULT 'single' CHECK (play_mode IN ('single','multiplayer')),
  scheduled_end         TEXT,
  hourly_rate_override  REAL,
  grace_period_minutes  INTEGER NOT NULL DEFAULT 0,
  is_overtime           INTEGER NOT NULL DEFAULT 0,
  overtime_minutes      INTEGER,
  edited_start_at       INTEGER NOT NULL DEFAULT 0,
  is_paused             INTEGER NOT NULL DEFAULT 0,
  total_paused_minutes  INTEGER NOT NULL DEFAULT 0,
  created_by            TEXT REFERENCES users(id),
  tenant_id             TEXT,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  synced                INTEGER NOT NULL DEFAULT 0,
  synced_at             TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_device   ON sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_sessions_customer ON sessions(customer_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status   ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_tenant_status_started ON sessions(tenant_id, status, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_one_active_per_device ON sessions(device_id) WHERE status = 'active';

-- invoices
CREATE TABLE IF NOT EXISTS invoices (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  amount          REAL NOT NULL CHECK (amount >= 0),
  subtotal        REAL DEFAULT 0,
  discount_amount REAL DEFAULT 0,
  discount_type   TEXT DEFAULT 'none' CHECK (discount_type IN ('none','percentage','fixed')),
  discount_value  REAL DEFAULT 0,
  service_fee     REAL DEFAULT 0,
  service_rate    REAL DEFAULT 0,
  rounding_delta    REAL DEFAULT 0,
  final_play_mode   TEXT CHECK (final_play_mode IS NULL OR final_play_mode IN ('single','multiplayer')),
  final_hourly_rate REAL,
  notes             TEXT,
  paid            INTEGER NOT NULL DEFAULT 0,
  payment_method  TEXT DEFAULT 'cash' CHECK (payment_method IN ('cash','card','transfer','wallet')),
  shift_id        TEXT REFERENCES shifts(id),
  created_by      TEXT REFERENCES users(id),
  issued_at       TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at         TEXT,
  tenant_id       TEXT,
  synced          INTEGER NOT NULL DEFAULT 0,
  synced_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_invoices_session ON invoices(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_session_unique ON invoices(session_id);
CREATE INDEX IF NOT EXISTS idx_invoices_paid    ON invoices(paid);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_paid_at   ON invoices(tenant_id, paid, paid_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_issued_at ON invoices(tenant_id, issued_at DESC);

-- session_transfers (tracks device transfers during an active session)
CREATE TABLE IF NOT EXISTS session_transfers (
  id                TEXT PRIMARY KEY,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  from_device_id    TEXT NOT NULL REFERENCES devices(id),
  to_device_id      TEXT NOT NULL REFERENCES devices(id),
  started_at        TEXT NOT NULL,
  transferred_at    TEXT NOT NULL DEFAULT (datetime('now')),
  duration_minutes  INTEGER NOT NULL,
  hourly_rate       REAL NOT NULL,
  play_mode         TEXT NOT NULL DEFAULT 'single' CHECK (play_mode IN ('single', 'multiplayer')),
  cost              REAL NOT NULL DEFAULT 0,
  transferred_by    TEXT REFERENCES users(id),
  tenant_id         TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  synced            INTEGER NOT NULL DEFAULT 0,
  synced_at         TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_transfers_session ON session_transfers(session_id);
CREATE INDEX IF NOT EXISTS idx_session_transfers_tenant ON session_transfers(tenant_id);

-- reservations
CREATE TABLE IF NOT EXISTS reservations (
  id              TEXT PRIMARY KEY,
  device_id       TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  customer_id     TEXT REFERENCES customers(id),
  reserved_from   TEXT NOT NULL,
  reserved_until  TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','cancelled','completed')),
  notes           TEXT,
  created_by      TEXT REFERENCES users(id),
  tenant_id       TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  synced          INTEGER NOT NULL DEFAULT 0,
  synced_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_reservations_device ON reservations(device_id);
CREATE INDEX IF NOT EXISTS idx_reservations_status ON reservations(status);

-- product_categories (admin-managed café menu categories)
CREATE TABLE IF NOT EXISTS product_categories (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  icon        TEXT NOT NULL DEFAULT 'restaurant',
  color       TEXT DEFAULT '#00C2FF',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_product_categories_tenant ON product_categories(tenant_id, sort_order);

-- products (café menu items)
CREATE TABLE IF NOT EXISTS products (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  price        REAL NOT NULL DEFAULT 0,
  cost_price   REAL,
  stock        INTEGER NOT NULL DEFAULT 0,
  category_id  TEXT REFERENCES product_categories(id) ON DELETE SET NULL,
  is_available INTEGER NOT NULL DEFAULT 1,
  tenant_id    TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  synced       INTEGER NOT NULL DEFAULT 0,
  synced_at    TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_tenant_name ON products(tenant_id, name);
CREATE INDEX IF NOT EXISTS idx_products_tenant_category ON products(tenant_id, category_id);

-- kitchen_orders (Waiter -> Kitchen order headers)
CREATE TABLE IF NOT EXISTS kitchen_orders (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  order_number      INTEGER NOT NULL,
  business_date     TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','preparing','ready','delivered','cancelled')),
  location_label    TEXT,
  notes             TEXT,
  total_amount      REAL NOT NULL DEFAULT 0,
  client_request_id TEXT,
  created_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  preparing_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  ready_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
  delivered_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  cancelled_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason     TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  preparing_at      TEXT,
  ready_at          TEXT,
  delivered_at      TEXT,
  cancelled_at      TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  synced            INTEGER NOT NULL DEFAULT 0,
  synced_at         TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_number ON kitchen_orders(tenant_id, business_date, order_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_client_req ON kitchen_orders(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kitchen_orders_active ON kitchen_orders(tenant_id, status) WHERE status IN ('pending','preparing','ready');
CREATE INDEX IF NOT EXISTS idx_kitchen_orders_session ON kitchen_orders(session_id);

-- kitchen_order_items (Waiter -> Kitchen line snapshots)
CREATE TABLE IF NOT EXISTS kitchen_order_items (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES kitchen_orders(id) ON DELETE CASCADE,
  tenant_id     TEXT NOT NULL,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  product_name  TEXT NOT NULL,
  category_id   TEXT,
  category_name TEXT,
  quantity      INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 99),
  unit_price    REAL NOT NULL CHECK (unit_price >= 0),
  total_price   REAL NOT NULL CHECK (total_price >= 0),
  notes         TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  synced        INTEGER NOT NULL DEFAULT 0,
  synced_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_order ON kitchen_order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_tenant ON kitchen_order_items(tenant_id);

-- session_orders
CREATE TABLE IF NOT EXISTS session_orders (
  id                    TEXT PRIMARY KEY,
  session_id            TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  product_id            TEXT NOT NULL REFERENCES products(id),
  quantity              INTEGER NOT NULL DEFAULT 1,
  unit_price            REAL NOT NULL,
  total_price           REAL NOT NULL,
  kitchen_order_item_id TEXT REFERENCES kitchen_order_items(id) ON DELETE SET NULL,
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  synced                INTEGER NOT NULL DEFAULT 0,
  synced_at             TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_orders_session ON session_orders(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_session_orders_kitchen_item ON session_orders(kitchen_order_item_id) WHERE kitchen_order_item_id IS NOT NULL;

-- product_stock_logs
CREATE TABLE IF NOT EXISTS product_stock_logs (
  id            TEXT PRIMARY KEY,
  product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  tenant_id     TEXT,
  actor_id      TEXT REFERENCES users(id),
  change_type   TEXT NOT NULL CHECK (change_type IN ('restock', 'sale', 'standalone_sale', 'void_order', 'manual_adjustment', 'shrinkage')),
  delta         INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  reason        TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  synced        INTEGER NOT NULL DEFAULT 0,
  synced_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_stock_logs_product ON product_stock_logs(product_id);
CREATE INDEX IF NOT EXISTS idx_stock_logs_tenant  ON product_stock_logs(tenant_id);

-- standalone_orders
CREATE TABLE IF NOT EXISTS standalone_orders (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT,
  product_id     TEXT NOT NULL REFERENCES products(id),
  quantity       INTEGER NOT NULL DEFAULT 1,
  unit_price     REAL NOT NULL,
  cost_price     REAL,
  total_price    REAL NOT NULL,
  payment_method TEXT DEFAULT 'cash' CHECK (payment_method IN ('cash','card','transfer','wallet')),
  shift_id       TEXT REFERENCES shifts(id),
  created_by     TEXT REFERENCES users(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  synced         INTEGER NOT NULL DEFAULT 0,
  synced_at      TEXT
);

CREATE INDEX IF NOT EXISTS idx_standalone_orders_tenant  ON standalone_orders(tenant_id);
CREATE INDEX IF NOT EXISTS idx_standalone_orders_product ON standalone_orders(product_id);
CREATE INDEX IF NOT EXISTS idx_standalone_orders_tenant_created ON standalone_orders(tenant_id, created_at DESC);

-- session_pauses
CREATE TABLE IF NOT EXISTS session_pauses (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  tenant_id   TEXT,
  paused_at   TEXT NOT NULL DEFAULT (datetime('now')),
  resumed_at  TEXT,
  paused_by   TEXT REFERENCES users(id),
  resumed_by  TEXT REFERENCES users(id),
  reason      TEXT,
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_session_pauses_session ON session_pauses(session_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_session_pauses_one_open_per_session
  ON session_pauses(session_id) WHERE resumed_at IS NULL;

-- session_audit_log
CREATE TABLE IF NOT EXISTS session_audit_log (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  edited_by     TEXT REFERENCES users(id),
  field_changed TEXT NOT NULL,
  old_value     TEXT,
  new_value     TEXT,
  edited_at     TEXT NOT NULL DEFAULT (datetime('now')),
  synced        INTEGER NOT NULL DEFAULT 0,
  synced_at     TEXT
);

-- rooms (gaming lounges / private rooms)
CREATE TABLE IF NOT EXISTS rooms (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  icon        TEXT NOT NULL DEFAULT 'sports_esports',
  device_id   TEXT REFERENCES devices(id) ON DELETE SET NULL,
  tenant_id   TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_rooms_tenant ON rooms(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_device ON rooms(device_id) WHERE device_id IS NOT NULL;

-- cafe_tables (dedicated café tables)
CREATE TABLE IF NOT EXISTS cafe_tables (
  id           TEXT PRIMARY KEY,
  table_number TEXT NOT NULL,
  name         TEXT NOT NULL,
  capacity     INTEGER NOT NULL DEFAULT 4,
  device_id    TEXT REFERENCES devices(id) ON DELETE SET NULL,
  tenant_id    TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  synced       INTEGER NOT NULL DEFAULT 0,
  synced_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_cafe_tables_tenant ON cafe_tables(tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_tables_tenant_number ON cafe_tables(tenant_id, table_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_tables_device ON cafe_tables(device_id) WHERE device_id IS NOT NULL;

-- shifts
CREATE TABLE IF NOT EXISTS shifts (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  tenant_id       TEXT,
  started_at      TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at        TEXT,
  opening_cash    REAL NOT NULL DEFAULT 0,
  closing_cash    REAL,
  total_revenue   REAL NOT NULL DEFAULT 0,
  total_expenses  REAL NOT NULL DEFAULT 0,
  notes           TEXT,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  synced          INTEGER NOT NULL DEFAULT 0,
  synced_at       TEXT
);

CREATE INDEX IF NOT EXISTS idx_shifts_user ON shifts(user_id);
CREATE INDEX IF NOT EXISTS idx_shifts_tenant ON shifts(tenant_id);
CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_active_per_user ON shifts(user_id) WHERE status = 'active';

-- shift_expenses
CREATE TABLE IF NOT EXISTS shift_expenses (
  id          TEXT PRIMARY KEY,
  shift_id    TEXT REFERENCES shifts(id) ON DELETE CASCADE,
  tenant_id   TEXT,
  amount      REAL NOT NULL CHECK (amount > 0),
  category    TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL,
  created_by  TEXT REFERENCES users(id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_shift_expenses_shift ON shift_expenses(shift_id);
CREATE INDEX IF NOT EXISTS idx_shift_expenses_tenant ON shift_expenses(tenant_id);

-- monthly_closings
CREATE TABLE IF NOT EXISTS monthly_closings (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT,
  year              INTEGER NOT NULL CHECK (year >= 2020 AND year <= 2100),
  month             INTEGER NOT NULL CHECK (month >= 1 AND month <= 12),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  total_revenue     REAL NOT NULL DEFAULT 0,
  device_revenue    REAL NOT NULL DEFAULT 0,
  cafe_revenue      REAL NOT NULL DEFAULT 0,
  total_expenses    REAL NOT NULL DEFAULT 0,
  net_profit        REAL NOT NULL DEFAULT 0,
  shifts_count      INTEGER NOT NULL DEFAULT 0,
  cash_discrepancy  REAL NOT NULL DEFAULT 0,
  opening_balance   REAL NOT NULL DEFAULT 0,
  closing_balance   REAL NOT NULL DEFAULT 0,
  closing_notes     TEXT,
  closed_by         TEXT REFERENCES users(id),
  closed_at         TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  synced            INTEGER NOT NULL DEFAULT 0,
  synced_at         TEXT,
  UNIQUE(tenant_id, year, month)
);

CREATE INDEX IF NOT EXISTS idx_monthly_closings_tenant ON monthly_closings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_monthly_closings_status ON monthly_closings(status);

-- sync_queue for tracking what needs to be pushed to Supabase
CREATE TABLE IF NOT EXISTS sync_queue (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name  TEXT NOT NULL,
  record_id   TEXT NOT NULL,
  operation   TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  payload     TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  error       TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_queue_synced_id ON sync_queue(synced, id);
CREATE INDEX IF NOT EXISTS idx_sync_queue_lookup    ON sync_queue(table_name, record_id, synced);

-- sync_state for tracking incremental sync timestamps per table and tenant
CREATE TABLE IF NOT EXISTS sync_state (
  table_name     TEXT NOT NULL,
  tenant_id      TEXT NOT NULL,
  last_synced_at TEXT NOT NULL,
  PRIMARY KEY (table_name, tenant_id)
);

-- activity_logs (local mirror synced upstream to Supabase activity_logs)
CREATE TABLE IF NOT EXISTS activity_logs (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT,
  user_id     TEXT,
  event_type  TEXT NOT NULL,
  metadata    TEXT NOT NULL DEFAULT '{}',
  ip          TEXT,
  app_version TEXT,
  device_info TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  synced      INTEGER NOT NULL DEFAULT 0,
  synced_at   TEXT
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_time ON activity_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_event_type  ON activity_logs(event_type);

-- app_settings_cache (local cache of system_settings commercial/licensing config for offline UI)
CREATE TABLE IF NOT EXISTS app_settings_cache (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- tenant_settings (per-tenant operational policies synced between desktop & cloud)
CREATE TABLE IF NOT EXISTS tenant_settings (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL UNIQUE,
  staff_can_adjust_invoice INTEGER NOT NULL DEFAULT 1,
  staff_can_round_invoice  INTEGER NOT NULL DEFAULT 1,
  updated_by               TEXT REFERENCES users(id),
  created_at               TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at               TEXT NOT NULL DEFAULT (datetime('now')),
  synced                   INTEGER NOT NULL DEFAULT 0,
  synced_at                TEXT
);

CREATE INDEX IF NOT EXISTS idx_tenant_settings_tenant ON tenant_settings(tenant_id);
`;

/**
 * Safely executes a schema script statement-by-statement.
 * If an individual UNIQUE index or constraint fails due to existing historical data conflicts
 * (common in large, long-lived client databases), it logs a warning, falls back to a non-unique
 * index where applicable, and ensures the server continues booting up successfully.
 */
function executeSchemaSafe(db: SqlJsDatabase, schemaSql: string): void {
  const cleanSql = schemaSql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--.*$/gm, '');

  const statements = cleanSql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const stmt of statements) {
    try {
      db.run(stmt);
    } catch (err: any) {
      const isUniqueIndex = /CREATE\s+UNIQUE\s+INDEX/i.test(stmt);
      if (isUniqueIndex) {
        console.warn(`[database] Unique index skipped due to historical data conflict (${err?.message || err}): ${stmt.slice(0, 80)}`);
        try {
          const fallbackStmt = stmt.replace(/CREATE\s+UNIQUE\s+INDEX/i, 'CREATE INDEX');
          db.run(fallbackStmt);
        } catch (fbErr: any) {
          console.warn(`[database] Fallback index also skipped (${fbErr?.message || fbErr}): ${stmt.slice(0, 80)}`);
        }
      } else {
        console.warn(`[database] Schema statement skipped (${err?.message || err}): ${stmt.slice(0, 80)}`);
      }
    }
  }
}

// ─── Schema Version & Clean Shutdown Marker ──────────────────────────────────
const CURRENT_SCHEMA_VERSION = 24;

function getLockPath(dbPath: string): string {
  return `${dbPath}.lock`;
}

function getUserVersion(db: SqlJsDatabase): number {
  try {
    const res = db.exec('PRAGMA user_version;');
    return Number(res[0]?.values[0]?.[0] || 0);
  } catch {
    return 0;
  }
}

/**
 * Verifies if an in-memory SqlJsDatabase instance is structurally sound and uncorrupted.
 * Catches 'database disk image is malformed' before attempting schema mutations.
 * On large DBs (>2MB) after a clean shutdown, runs a fast structural probe instead of a
 * full B-tree scan; always runs full PRAGMA quick_check(1) after an unclean shutdown.
 */
function isDatabaseHealthy(db: SqlJsDatabase, fullCheck = true): boolean {
  try {
    db.exec('PRAGMA schema_version;');
    db.exec('SELECT COUNT(*) FROM sqlite_master;');
    if (fullCheck) {
      const checkRes = db.exec('PRAGMA quick_check(1);');
      const result = checkRes[0]?.values[0]?.[0];
      return result === 'ok';
    }
    // Lightweight probe on clean-shutdown large DBs: verify core table readability
    db.exec('SELECT COUNT(*) FROM tenant_config;');
    return true;
  } catch {
    return false;
  }
}

/**
 * Emergency data salvager for SQLite databases damaged by sudden power cuts ('database disk image is malformed').
 * It opens the damaged database buffer, bypasses corrupted b-tree index nodes via sequential table scans,
 * and recovers intact data from every readable table into a clean, newly initialized SQLite database.
 */
function salvageMalformedDatabase(SQL: any, malformedBuf: Buffer): SqlJsDatabase | null {
  try {
    console.log('[database] Starting emergency data salvage from malformed database...');
    const rawDb = new SQL.Database(malformedBuf);
    const salvagedDb = new SQL.Database();

    // Create fresh, pristine schema in the new database
    executeSchemaSafe(salvagedDb, SCHEMA);

    const tablesToSalvage = [
      'tenant_config',
      'users',
      'devices',
      'customers',
      'rooms',
      'cafe_tables',
      'shifts',
      'shift_expenses',
      'product_categories',
      'products',
      'product_stock_logs',
      'sessions',
      'kitchen_orders',
      'kitchen_order_items',
      'invoices',
      'session_orders',
      'standalone_orders',
      'session_transfers',
      'session_pauses',
      'session_audit_log',
      'reservations',
      'monthly_closings',
      'activity_logs',
      'app_settings_cache',
      'tenant_settings',
      'sync_state'
    ];

    let totalRecovered = 0;
    for (const table of tablesToSalvage) {
      try {
        const res = rawDb.exec(`SELECT * FROM ${table};`);
        if (res && res[0] && res[0].values && res[0].values.length > 0) {
          const cols = res[0].columns;
          const rows = res[0].values;
          const placeholders = cols.map(() => '?').join(', ');
          const sql = `INSERT OR IGNORE INTO ${table} (${cols.map((c: string) => `"${c}"`).join(', ')}) VALUES (${placeholders});`;

          let tableCount = 0;
          for (const row of rows) {
            try {
              salvagedDb.run(sql, row);
              tableCount++;
            } catch {
              // Ignore single corrupted or constraint-violating row
            }
          }
          totalRecovered += tableCount;
          console.log(`[database] Salvaged ${tableCount}/${rows.length} records from table '${table}'.`);
        }
      } catch (tblErr: any) {
        console.warn(`[database] Table '${table}' corrupted or skipped (${tblErr?.message || tblErr}).`);
      }
    }

    if (totalRecovered > 0) {
      console.log(`✓ Data salvage successful! Recovered ${totalRecovered} total records from malformed database.`);
      return salvagedDb;
    }
    return null;
  } catch (salvageErr: any) {
    console.error('[database] Emergency data salvage failed:', salvageErr?.message || salvageErr);
    return null;
  }
}

// ─── Init ────────────────────────────────────────────────────────────────────

// ─── Integrity & DST Self-Healing Migration ──────────────────────────────────

function runIntegrityAndDstSelfHealing(db: SqlJsDatabase): boolean {
  let healed = false;
  try {
    // 1. Repair ended sessions with NULL total_cost or duration_minutes (e.g. from DST crash or aborted transactions)
    const brokenSessions = db.exec(`
      SELECT s.id, s.device_id, s.started_at, s.ended_at, s.session_type, s.scheduled_end, s.tenant_id,
             d.hourly_rate, d.hourly_rate_multi, s.play_mode,
             inv.id AS inv_id, inv.amount AS inv_amount
      FROM sessions s
      LEFT JOIN devices d ON d.id = s.device_id
      LEFT JOIN invoices inv ON inv.session_id = s.id
      WHERE s.status = 'ended' AND (s.duration_minutes IS NULL OR s.total_cost IS NULL)
    `);

    if (brokenSessions.length > 0 && brokenSessions[0].values.length > 0) {
      healed = true;
      console.log(`[database:heal] Detected ${brokenSessions[0].values.length} ended session(s) with null duration/cost. Healing...`);
      for (const row of brokenSessions[0].values) {
        const id = row[0] as string;
        const startedAt = row[2] as string;
        const endedAt = (row[3] as string) || new Date().toISOString();
        const tenantId = row[6] as string;
        const rate = (row[9] === 'multiplayer' ? Number(row[8]) : Number(row[7])) || 30;
        const invId = row[10] as string | null;
        const invAmount = row[11] !== null && row[11] !== undefined ? Number(row[11]) : null;

        const startMs = new Date(startedAt).getTime();
        const endMs = new Date(endedAt).getTime();
        const rawMins = Math.max(1, Math.round((endMs - startMs) / 60000));
        const durationMinutes = Math.min(1440, isNaN(rawMins) ? 60 : rawMins);

        const totalCost = invAmount !== null ? invAmount : Math.round((durationMinutes / 60) * rate * 100) / 100;

        db.run(`
          UPDATE sessions
          SET duration_minutes = ?, total_cost = ?, ended_at = ?, synced = 0
          WHERE id = ?
        `, [durationMinutes, totalCost, endedAt, id]);
        db.run(
          `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('sessions', ?, 'UPDATE', ?)`,
          [id, JSON.stringify({ duration_minutes: durationMinutes, total_cost: totalCost, ended_at: endedAt })]
        );

        if (!invId) {
          const invNewId = crypto.randomUUID();
          db.run(`
            INSERT OR IGNORE INTO invoices (id, session_id, amount, subtotal, paid, payment_method, paid_at, issued_at, tenant_id, synced)
            VALUES (?, ?, ?, ?, 1, 'cash', ?, ?, ?, 0)
          `, [invNewId, id, totalCost, totalCost, endedAt, endedAt, tenantId]);
          const invMod = typeof (db as any).getRowsModified === 'function' ? (db as any).getRowsModified() : 1;
          if (invMod > 0) {
            db.run(
              `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('invoices', ?, 'INSERT', ?)`,
              [invNewId, JSON.stringify({ session_id: id, amount: totalCost })]
            );
          }
        }
      }
      console.log('[database:heal] Successfully healed broken ended sessions.');
    }

    // 2. Heal runaway fixed sessions (e.g. left unended for days and accrued absurd overtime)
    const runawaySessions = db.exec(`
      SELECT s.id, s.scheduled_end, s.started_at, s.total_cost, s.duration_minutes, inv.amount
      FROM sessions s
      LEFT JOIN invoices inv ON inv.session_id = s.id
      WHERE s.session_type = 'fixed' AND s.duration_minutes > 1440
    `);

    if (runawaySessions.length > 0 && runawaySessions[0].values.length > 0) {
      healed = true;
      console.log(`[database:heal] Detected ${runawaySessions[0].values.length} runaway fixed session(s). Capping...`);
      for (const row of runawaySessions[0].values) {
        const id = row[0] as string;
        const scheduledEnd = row[1] as string;
        const startedAt = row[2] as string;
        const invAmount = row[5] !== null && row[5] !== undefined ? Number(row[5]) : null;

        let scheduledMins = 60;
        if (scheduledEnd && startedAt) {
          const diff = Math.round((new Date(scheduledEnd).getTime() - new Date(startedAt).getTime()) / 60000);
          if (diff > 0 && diff <= 1440) scheduledMins = diff;
        }

        const cappedCost = invAmount !== null && invAmount < 1000 ? invAmount : 30;
        db.run(`
          UPDATE sessions
          SET duration_minutes = ?, total_cost = ?, synced = 0
          WHERE id = ?
        `, [scheduledMins, cappedCost, id]);
        db.run(
          `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('sessions', ?, 'UPDATE', ?)`,
          [id, JSON.stringify({ duration_minutes: scheduledMins, total_cost: cappedCost })]
        );
      }
      console.log('[database:heal] Runaway fixed sessions healed.');
    }

    // 3. Heal stranded devices (marked in_use but with no active session running)
    const strandedRes = db.exec(`
      SELECT id, name FROM devices
      WHERE status = 'in_use' AND id NOT IN (
        SELECT device_id FROM sessions WHERE status = 'active' AND device_id IS NOT NULL
      )
    `);
    if (strandedRes.length > 0 && strandedRes[0].values.length > 0) {
      healed = true;
      const strandedIds = strandedRes[0].values.map((row: any[]) => String(row[0])).filter(Boolean);
      console.log(`[database:heal] Detected ${strandedIds.length} stranded in_use device(s). Releasing to available...`);
      db.run(`
        UPDATE devices
        SET status = 'available', synced = 0
        WHERE status = 'in_use' AND id NOT IN (
          SELECT device_id FROM sessions WHERE status = 'active' AND device_id IS NOT NULL
        )
      `);
      for (const devId of strandedIds) {
        db.run(
          `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('devices', ?, 'UPDATE', ?)`,
          [devId, JSON.stringify({ status: 'available' })]
        );
      }
      console.log('[database:heal] Stranded devices released successfully.');
    }
  } catch (healErr: any) {
    console.warn('[database:heal] Self-healing routine encountered error:', healErr?.message || healErr);
  }
  return healed;
}

/**
 * Merges duplicate product_categories sharing the same (tenant_id, lower(trim(name))).
 * Keeps the cloud-authoritative row (synced = 1) first, then highest product count, then earliest created_at.
 * Reassigns any linked products and kitchen_order_items to the surviving ID and cleans stale sync_queue entries.
 */
export function deduplicateProductCategories(db: SqlJsDatabase): number {
  try {
    const res = db.exec(`
      SELECT pc.id, pc.tenant_id, pc.name, pc.synced, pc.created_at,
             (SELECT COUNT(*) FROM products p WHERE p.category_id = pc.id) AS prod_count
      FROM product_categories pc
    `);
    if (!res || !res[0] || !res[0].values || res[0].values.length === 0) return 0;

    type CatRow = { id: string; tenant_id: string; name: string; synced: number; created_at: string; prod_count: number };
    const groups = new Map<string, CatRow[]>();
    for (const v of res[0].values) {
      const row: CatRow = {
        id: String(v[0]),
        tenant_id: String(v[1] || ''),
        name: String(v[2] || ''),
        synced: Number(v[3] || 0),
        created_at: String(v[4] || ''),
        prod_count: Number(v[5] || 0),
      };
      const key = `${row.tenant_id}::${row.name.trim().toLowerCase()}`;
      const list = groups.get(key) ?? [];
      list.push(row);
      groups.set(key, list);
    }

    let removed = 0;
    for (const [, list] of groups) {
      if (list.length <= 1) continue;
      list.sort((a, b) => {
        if (b.synced !== a.synced) return b.synced - a.synced;
        if (b.prod_count !== a.prod_count) return b.prod_count - a.prod_count;
        return a.created_at.localeCompare(b.created_at);
      });
      const winner = list[0];
      for (let i = 1; i < list.length; i++) {
        const loser = list[i];
        try {
          db.run('UPDATE products SET category_id = ? WHERE category_id = ?', [winner.id, loser.id]);
        } catch { }
        try {
          db.run('UPDATE kitchen_order_items SET category_id = ? WHERE category_id = ?', [winner.id, loser.id]);
        } catch { }
        try {
          db.run("DELETE FROM sync_queue WHERE table_name = 'product_categories' AND record_id = ? AND synced != 1", [loser.id]);
        } catch { }
        db.run('DELETE FROM product_categories WHERE id = ?', [loser.id]);
        removed++;
      }
    }

    if (removed > 0) {
      console.log(`[database] Deduplicated ${removed} duplicate product_categories row(s).`);
    }
    return removed;
  } catch (err: any) {
    console.warn('[database] deduplicateProductCategories skipped:', err?.message || err);
    return 0;
  }
}

/** Test-only helper: closes the cached SQLite instance so initDatabase() reloads from CCMS_DB_DIR. */
export function resetDatabaseForTest(): void {
  if (_saveDebounceTimer) {
    clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = null;
  }
  if (_db) {
    try { _db.close(); } catch { }
    _db = null;
  }
  _isDirty = false;
  _dirtyVersion = 0;
  _suppressSaveDepth = 0;
  _consecutiveSaveFailures = 0;
}

export async function initDatabase(): Promise<SqlJsDatabase> {
  if (_db) return _db;

  // Load wasmBinary explicitly so WebAssembly works reliably inside Electron app.asar
  let wasmBinary: Buffer | undefined;
  try {
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    if (fs.existsSync(wasmPath)) {
      wasmBinary = fs.readFileSync(wasmPath);
    }
  } catch {
    const candidatePaths = [
      path.join(__dirname, '../node_modules/sql.js/dist/sql-wasm.wasm'),
      path.join(__dirname, '../../node_modules/sql.js/dist/sql-wasm.wasm'),
      path.join(__dirname, '../../../node_modules/sql.js/dist/sql-wasm.wasm'),
      path.join((process as any).resourcesPath || '', 'app.asar.unpacked/electron/server/node_modules/sql.js/dist/sql-wasm.wasm'),
    ];
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        wasmBinary = fs.readFileSync(p);
        break;
      }
    }
  }

  const SQL = await initSqlJs(wasmBinary ? ({ wasmBinary: new Uint8Array(wasmBinary).buffer } as any) : undefined);
  const dbPath = getDbPath();
  const backupPath = `${dbPath}.bak`;
  const lockPath = getLockPath(dbPath);
  const wasUncleanShutdown = fs.existsSync(lockPath);
  let loaded = false;
  let existedOnDisk = false;
  let corruptedBufCandidate: Buffer | null = null;

  // 1. Try to load existing ccms.db and verify it is healthy
  if (fs.existsSync(dbPath)) {
    existedOnDisk = true;
    try {
      const stats = fs.statSync(dbPath);
      if (stats.size > 0) {
        const buf = fs.readFileSync(dbPath);
        const candidateDb = new SQL.Database(buf);
        // Full quick_check on small DBs (<2MB) or after unclean shutdown; fast structural probe on large clean DBs
        const needsFullCheck = wasUncleanShutdown || stats.size < 2 * 1024 * 1024;
        if (isDatabaseHealthy(candidateDb, needsFullCheck)) {
          _db = candidateDb;
          loaded = true;
          console.log(`[database] Successfully loaded and verified healthy ccms.db (${stats.size} bytes).`);
        } else {
          console.warn(`[database] ccms.db disk image is malformed (power cut damage). Initiating auto-recovery pipeline...`);
          corruptedBufCandidate = buf;
        }
      } else {
        console.warn('[database] ccms.db is 0 bytes (truncated during power cut). Initiating auto-recovery...');
      }
    } catch (dbErr: any) {
      console.error('[database] ccms.db is unreadable:', dbErr?.message || dbErr);
    }
  }

  // 2. If ccms.db was malformed or 0 bytes, execute recovery pipeline:
  if (!loaded) {
    // 2a. Attempt recovery from backup (ccms.db.bak)
    if (fs.existsSync(backupPath)) {
      try {
        console.log('[database] Checking backup: ccms.db.bak...');
        const buf = fs.readFileSync(backupPath);
        if (buf.length > 0) {
          const bakDb = new SQL.Database(buf);
          if (isDatabaseHealthy(bakDb)) {
            _db = bakDb;
            fs.copyFileSync(backupPath, dbPath);
            loaded = true;
            console.log('✓ Successfully recovered database from healthy ccms.db.bak!');
          } else {
            console.warn('[database] ccms.db.bak is also malformed.');
          }
        }
      } catch (bakErr: any) {
        console.warn('[database] Recovery from ccms.db.bak failed:', bakErr?.message || bakErr);
      }
    }

    // 2b. Attempt recovery from recent temporary snapshots (.tmp)
    if (!loaded) {
      try {
        const dataDir = path.dirname(dbPath);
        const tmpFiles = fs.readdirSync(dataDir)
          .filter(f => f.startsWith('ccms.db.tmp'))
          .map(f => path.join(dataDir, f))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

        for (const tmpFile of tmpFiles) {
          try {
            console.log(`[database] Testing tmp candidate: ${path.basename(tmpFile)}...`);
            const buf = fs.readFileSync(tmpFile);
            if (buf.length > 0) {
              const testDb = new SQL.Database(buf);
              if (isDatabaseHealthy(testDb)) {
                _db = testDb;
                fs.copyFileSync(tmpFile, dbPath);
                loaded = true;
                console.log(`✓ Successfully recovered database from healthy candidate ${path.basename(tmpFile)}!`);
                break;
              }
            }
          } catch {
            // continue testing next candidate
          }
        }
      } catch (scanErr: any) {
        console.warn('[database] Scan for recovery candidates failed:', scanErr?.message || scanErr);
      }
    }

    // 2c. Emergency salvage of intact records from the malformed database buffer
    if (!loaded && corruptedBufCandidate) {
      const salvagedDb = salvageMalformedDatabase(SQL, corruptedBufCandidate);
      if (salvagedDb) {
        _db = salvagedDb;
        loaded = true;
        // Quarantine the malformed original for absolute safety
        const quarantinePath = `${dbPath}.corrupt.${Date.now()}`;
        try {
          fs.copyFileSync(dbPath, quarantinePath);
          console.log(`[database] Preserved original malformed database at: ${quarantinePath}`);
        } catch { }
        // Write the clean salvaged database to disk immediately
        saveDatabaseSync();
        console.log('✓ Successfully saved salvaged database to disk!');
      }
    }

    // 2d. If all recovery and salvage failed, quarantine and create fresh
    if (!loaded) {
      if (fs.existsSync(dbPath)) {
        const quarantinePath = `${dbPath}.corrupt.${Date.now()}`;
        try {
          fs.renameSync(dbPath, quarantinePath);
          console.warn(`[database] Unrecoverable database quarantined to: ${quarantinePath}`);
        } catch { }
      }
      console.log('[database] Initializing fresh SQLite database...');
      _db = new SQL.Database();
    }
  }

  if (!_db) {
    _db = new SQL.Database();
  }

  // Write clean-shutdown lock marker so unexpected power cuts trigger full quick_check on next boot
  try {
    fs.writeFileSync(lockPath, String(process.pid));
  } catch { }

  // Fast-boot path: if DB already matches CURRENT_SCHEMA_VERSION, skip DDL + 21 historical migrations + 16 full-table scans!
  const existingVersion = loaded ? getUserVersion(_db) : 0;
  let schemaModified = !existedOnDisk || !loaded || existingVersion < CURRENT_SCHEMA_VERSION;

  if (schemaModified) {
  // Turn foreign keys OFF during schema setup and migrations
  try {
    _db.run('PRAGMA foreign_keys = OFF;');
  } catch { }

  // Create all tables safely statement-by-statement
  executeSchemaSafe(_db, SCHEMA);

  // Auto-migration helper for existing databases
  try {
    const usersInfo = _db.exec("PRAGMA table_info(users)");
    const columns = usersInfo[0]?.values.map(v => v[1] as string) || [];

    if (!columns.includes('tenant_id')) {
      console.log('[database] Running database migration: adding tenant_id columns...');
      _db.run('ALTER TABLE users ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE devices ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE customers ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE sessions ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE invoices ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE reservations ADD COLUMN tenant_id TEXT;');
      _db.run('ALTER TABLE products ADD COLUMN tenant_id TEXT;');
      console.log('[database] Migration completed successfully.');
    }

    // Auto-migration for tenant_config plan and expires_at
    try {
      const tcInfo = _db.exec("PRAGMA table_info(tenant_config)");
      const tcCols = tcInfo[0]?.values.map(v => v[1] as string) || [];
      if (!tcCols.includes('plan')) {
        _db.run("ALTER TABLE tenant_config ADD COLUMN plan TEXT NOT NULL DEFAULT 'monthly_full';");
      }
      if (!tcCols.includes('expires_at')) {
        _db.run("ALTER TABLE tenant_config ADD COLUMN expires_at TEXT;");
      }
      if (!tcCols.includes('sync_token')) {
        _db.run("ALTER TABLE tenant_config ADD COLUMN sync_token TEXT;");
      }
    } catch (e: any) {
      console.warn('[database] tenant_config column migration check:', e.message);
    }

    // Deduplicate and sanitize tenant_config if multiple rows exist from legacy bugs
    try {
      const checkRes = _db.exec('SELECT COUNT(*) FROM tenant_config');
      const count = (checkRes[0]?.values[0]?.[0] as number) || 0;
      if (count > 1) {
        console.log(`[database] Detected ${count} rows in tenant_config. Resolving authoritative active tenant...`);
        const authoritative = getActiveTenantConfig(_db);
        if (authoritative) {
          _db.run('DELETE FROM tenant_config WHERE tenant_id != ?', [authoritative.tenant_id]);
          console.log(`[database] Sanitized tenant_config: active tenant retained (${authoritative.tenant_id}).`);
        }
      }
    } catch (cleanupErr: any) {
      console.error('[database] tenant_config cleanup check failed:', cleanupErr.message);
    }

    // Auto-assign any records with NULL tenant_id to the authoritative active tenant_id
    const activeTenantId = getActiveTenantId(_db);
    if (activeTenantId) {
      const tenantTables = [
        'users', 'devices', 'customers', 'sessions', 'invoices',
        'reservations', 'products', 'rooms', 'shifts', 'shift_expenses',
        'standalone_orders', 'session_transfers', 'session_pauses',
        'product_stock_logs', 'cafe_tables'
      ];
      for (const t of tenantTables) {
        try {
          _db.run(`UPDATE ${t} SET tenant_id = ? WHERE tenant_id IS NULL;`, [activeTenantId]);
        } catch (tblErr: any) {
          console.warn(`[database] Auto-assign tenant_id skipped for ${t}:`, tblErr?.message || tblErr);
        }
      }
    }
  } catch (err: any) {
    console.error('[database] Auto-migration check failed:', err.message);
  }

  // Auto-migration helper for products stock and cost_price columns
  try {
    const prodInfo = _db.exec("PRAGMA table_info(products)");
    const prodCols = prodInfo[0]?.values.map(v => v[1] as string) || [];
    if (!prodCols.includes('stock')) {
      console.log('[database] Running database migration: adding stock column to products...');
      _db.run('ALTER TABLE products ADD COLUMN stock INTEGER NOT NULL DEFAULT 0;');
      console.log('[database] Products stock migration completed successfully.');
    }
    if (!prodCols.includes('cost_price')) {
      console.log('[database] Running database migration: adding cost_price column to products...');
      _db.run('ALTER TABLE products ADD COLUMN cost_price REAL;');
      console.log('[database] Products cost_price migration completed successfully.');
    }
  } catch (pErr: any) {
    console.error('[database] Products auto-migration failed:', pErr.message);
  }

  // Auto-migration for sessions pause columns (added in migration 010)
  try {
    const sessionsInfo = _db.exec("PRAGMA table_info(sessions)");
    const sessionCols = sessionsInfo[0]?.values.map(v => v[1] as string) || [];
    if (!sessionCols.includes('is_paused')) {
      console.log('[database] Running database migration: adding pause/resume columns to sessions...');
      _db.run('ALTER TABLE sessions ADD COLUMN is_paused INTEGER NOT NULL DEFAULT 0;');
      _db.run('ALTER TABLE sessions ADD COLUMN total_paused_minutes INTEGER NOT NULL DEFAULT 0;');
      console.log('[database] Sessions pause columns migration completed.');
    }
  } catch (err: any) {
    console.error('[database] Sessions pause columns migration failed:', err.message);
  }

  // FIX: Migration for devices.type to include 'table'
  // Checks if the CURRENT CHECK constraint already supports 'table' type.
  // Uses a reliable column-level check via PRAGMA instead of parsing DDL.
  try {
    // Try inserting a temp row with type='table' to test if constraint allows it.
    // If it fails (SQLITE_CONSTRAINT), we need to migrate.
    const devicesInfo = _db.exec("PRAGMA table_info(devices)");
    const devCols = devicesInfo[0]?.values.map(v => v[1] as string) || [];

    if (devCols.length > 0) {
      // Check by reading existing sqlite_master DDL for the 'table' type keyword
      const devicesTableInfo = _db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='devices'");
      const createSql = (devicesTableInfo[0]?.values[0]?.[0] as string) || '';

      // If the CHECK constraint does NOT include 'table' as a valid type, migrate.
      // We look for the pattern: 'table' surrounded by quotes in the type check list.
      const hasTableType = /CHECK\s*\([^)]*'table'[^)]*\)/i.test(createSql);

      if (createSql && !hasTableType) {
        console.log('[database] Running database migration: updating devices.type CHECK constraint to include table...');
        _db.run('PRAGMA foreign_keys = OFF;');
        _db.run(`
          CREATE TABLE devices_new (
            id              TEXT PRIMARY KEY,
            name            TEXT NOT NULL,
            type            TEXT NOT NULL DEFAULT 'pc' CHECK (type IN ('pc','console','vr','table')),
            status          TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available','in_use','reserved','offline')),
            specs           TEXT,
            hourly_rate     REAL NOT NULL DEFAULT 0 CHECK (hourly_rate >= 0),
            hourly_rate_multi REAL NOT NULL DEFAULT 0 CHECK (hourly_rate_multi >= 0),
            archived        INTEGER NOT NULL DEFAULT 0,
            tenant_id       TEXT,
            created_at      TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
            synced          INTEGER NOT NULL DEFAULT 0,
            synced_at       TEXT
          );
        `);
        _db.run('INSERT INTO devices_new SELECT * FROM devices;');
        _db.run('DROP TABLE devices;');
        _db.run('ALTER TABLE devices_new RENAME TO devices;');
        _db.run('PRAGMA foreign_keys = ON;');
        console.log('[database] Devices table migration completed successfully.');
      }
    }
  } catch (err: any) {
    console.error('[database] Devices table migration failed:', err.message);
  }

  // Auto-migration helper for rooms table
  try {
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS rooms (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        icon        TEXT NOT NULL DEFAULT 'sports_esports',
        device_id   TEXT REFERENCES devices(id) ON DELETE SET NULL,
        tenant_id   TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        synced      INTEGER NOT NULL DEFAULT 0,
        synced_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_rooms_tenant ON rooms(tenant_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_device ON rooms(device_id) WHERE device_id IS NOT NULL;
    `);
  } catch (rErr: any) {
    console.error('[database] Rooms table creation/migration failed:', rErr.message);
  }

  // Auto-migration helper for cafe_tables table
  try {
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS cafe_tables (
        id           TEXT PRIMARY KEY,
        table_number TEXT NOT NULL,
        name         TEXT NOT NULL,
        capacity     INTEGER NOT NULL DEFAULT 4,
        device_id    TEXT REFERENCES devices(id) ON DELETE SET NULL,
        tenant_id    TEXT,
        created_at   TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
        synced       INTEGER NOT NULL DEFAULT 0,
        synced_at    TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_cafe_tables_tenant ON cafe_tables(tenant_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_tables_tenant_number ON cafe_tables(tenant_id, table_number);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cafe_tables_device ON cafe_tables(device_id) WHERE device_id IS NOT NULL;
    `);

    // Auto-sync table name and backing device name to table_number safely
    try {
      _db.run(`UPDATE cafe_tables SET name = table_number WHERE table_number IS NOT NULL AND name != table_number;`);
    } catch { }
    try {
      _db.run(`UPDATE devices SET name = (SELECT ct.table_number FROM cafe_tables ct WHERE ct.device_id = devices.id)
        WHERE type = 'table' AND id IN (SELECT device_id FROM cafe_tables WHERE device_id IS NOT NULL);`);
    } catch { }
  } catch (tErr: any) {
    console.error('[database] Cafe tables table creation/migration failed:', tErr.message);
  }

  // Auto-migration helper for shifts and shift_expenses
  try {
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS shifts (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES users(id),
        tenant_id       TEXT,
        started_at      TEXT NOT NULL DEFAULT (datetime('now')),
        ended_at        TEXT,
        opening_cash    REAL NOT NULL DEFAULT 0,
        closing_cash    REAL,
        total_revenue   REAL NOT NULL DEFAULT 0,
        total_expenses  REAL NOT NULL DEFAULT 0,
        notes           TEXT,
        status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
        created_at      TEXT NOT NULL DEFAULT (datetime('now')),
        synced          INTEGER NOT NULL DEFAULT 0,
        synced_at       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_shifts_user ON shifts(user_id);
      CREATE INDEX IF NOT EXISTS idx_shifts_tenant ON shifts(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_shifts_one_active_per_user ON shifts(user_id) WHERE status = 'active';

      CREATE TABLE IF NOT EXISTS shift_expenses (
        id          TEXT PRIMARY KEY,
        shift_id    TEXT REFERENCES shifts(id) ON DELETE CASCADE,
        tenant_id   TEXT,
        amount      REAL NOT NULL CHECK (amount > 0),
        category    TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL,
        created_by  TEXT REFERENCES users(id),
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        synced      INTEGER NOT NULL DEFAULT 0,
        synced_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_shift_expenses_shift ON shift_expenses(shift_id);
      CREATE INDEX IF NOT EXISTS idx_shift_expenses_tenant ON shift_expenses(tenant_id);

-- monthly_closings
CREATE TABLE IF NOT EXISTS monthly_closings (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT,
  year              INTEGER NOT NULL CHECK (year >= 2020 AND year <= 2100),
  month             INTEGER NOT NULL CHECK (month >= 1 AND month <= 12),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  total_revenue     REAL NOT NULL DEFAULT 0,
  device_revenue    REAL NOT NULL DEFAULT 0,
  cafe_revenue      REAL NOT NULL DEFAULT 0,
  total_expenses    REAL NOT NULL DEFAULT 0,
  net_profit        REAL NOT NULL DEFAULT 0,
  shifts_count      INTEGER NOT NULL DEFAULT 0,
  cash_discrepancy  REAL NOT NULL DEFAULT 0,
  opening_balance   REAL NOT NULL DEFAULT 0,
  closing_balance   REAL NOT NULL DEFAULT 0,
  closing_notes     TEXT,
  closed_by         TEXT REFERENCES users(id),
  closed_at         TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  synced            INTEGER NOT NULL DEFAULT 0,
  synced_at         TEXT,
  UNIQUE(tenant_id, year, month)
);

CREATE INDEX IF NOT EXISTS idx_monthly_closings_tenant ON monthly_closings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_monthly_closings_status ON monthly_closings(status);
    `);

    // Add shift_id and created_by to invoices if missing
    const invoicesInfo = _db.exec("PRAGMA table_info(invoices)");
    const invoiceCols = invoicesInfo[0]?.values.map(v => v[1] as string) || [];
    if (!invoiceCols.includes('shift_id')) {
      _db.run('ALTER TABLE invoices ADD COLUMN shift_id TEXT REFERENCES shifts(id);');
      _db.run('CREATE INDEX IF NOT EXISTS idx_invoices_shift ON invoices(shift_id);');
    }
    if (!invoiceCols.includes('created_by')) {
      _db.run('ALTER TABLE invoices ADD COLUMN created_by TEXT REFERENCES users(id);');
      _db.run('CREATE INDEX IF NOT EXISTS idx_invoices_created_by ON invoices(created_by);');
    }

    // Auto-migration for invoice discounts, service fee, and rounding columns
    if (!invoiceCols.includes('subtotal')) {
      _db.run('ALTER TABLE invoices ADD COLUMN subtotal REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('discount_amount')) {
      _db.run('ALTER TABLE invoices ADD COLUMN discount_amount REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('discount_type')) {
      _db.run("ALTER TABLE invoices ADD COLUMN discount_type TEXT DEFAULT 'none';");
    }
    if (!invoiceCols.includes('discount_value')) {
      _db.run('ALTER TABLE invoices ADD COLUMN discount_value REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('service_fee')) {
      _db.run('ALTER TABLE invoices ADD COLUMN service_fee REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('service_rate')) {
      _db.run('ALTER TABLE invoices ADD COLUMN service_rate REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('rounding_delta')) {
      _db.run('ALTER TABLE invoices ADD COLUMN rounding_delta REAL DEFAULT 0;');
    }
    if (!invoiceCols.includes('notes')) {
      _db.run('ALTER TABLE invoices ADD COLUMN notes TEXT;');
    }

    // Auto-migration for session_transfers table
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS session_transfers (
        id                TEXT PRIMARY KEY,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        from_device_id    TEXT NOT NULL REFERENCES devices(id),
        to_device_id      TEXT NOT NULL REFERENCES devices(id),
        started_at        TEXT NOT NULL,
        transferred_at    TEXT NOT NULL DEFAULT (datetime('now')),
        duration_minutes  INTEGER NOT NULL,
        hourly_rate       REAL NOT NULL,
        play_mode         TEXT NOT NULL DEFAULT 'single' CHECK (play_mode IN ('single', 'multiplayer')),
        cost              REAL NOT NULL DEFAULT 0,
        transferred_by    TEXT REFERENCES users(id),
        tenant_id         TEXT,
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        synced            INTEGER NOT NULL DEFAULT 0,
        synced_at         TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_session_transfers_session ON session_transfers(session_id);
      CREATE INDEX IF NOT EXISTS idx_session_transfers_tenant ON session_transfers(tenant_id);
    `);

    // Auto-migration for standalone_orders shift_id column
    const soTableInfo = _db.exec("PRAGMA table_info(standalone_orders)");
    const soCols = soTableInfo[0]?.values.map(v => v[1] as string) || [];
    if (!soCols.includes('shift_id')) {
      console.log('[database] Running migration: adding shift_id column to standalone_orders...');
      _db.run('ALTER TABLE standalone_orders ADD COLUMN shift_id TEXT;');
      console.log('[database] standalone_orders shift_id migration completed successfully.');
    }
    try {
      _db.run('CREATE INDEX IF NOT EXISTS idx_standalone_orders_shift ON standalone_orders(shift_id);');
    } catch { }

    // Auto-migration for sync_state table
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS sync_state (
        table_name     TEXT NOT NULL,
        tenant_id      TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        PRIMARY KEY (table_name, tenant_id)
      );
    `);
  } catch (sErr: any) {
    console.error('[database] Shifts/expenses/transfers migration failed:', sErr.message);
  }

  // Auto-migration 020: waiter/kitchen roles, dynamic product categories, kitchen_orders & linkage
  try {
    // 1. Rebuild users table if CHECK constraint doesn't allow waiter/kitchen
    const usersTableInfo = _db.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'");
    const usersSql = (usersTableInfo[0]?.values[0]?.[0] as string) || '';
    const hasWaiterRole = /CHECK\s*\([^)]*'waiter'[^)]*'kitchen'[^)]*\)/i.test(usersSql);
    if (usersSql && !hasWaiterRole) {
      console.log('[database] Running migration 020: updating users.role CHECK constraint to include waiter & kitchen...');
      const uInfo = _db.exec("PRAGMA table_info(users)");
      const uCols = new Set(uInfo[0]?.values.map(v => v[1] as string) || []);
      _db.run('BEGIN;');
      try {
        _db.run(`
          CREATE TABLE users_new (
            id            TEXT PRIMARY KEY,
            email         TEXT NOT NULL UNIQUE,
            full_name     TEXT,
            role          TEXT NOT NULL DEFAULT 'staff' CHECK (role IN ('admin','staff','waiter','kitchen')),
            password_hash TEXT,
            tenant_id     TEXT,
            created_at    TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
            synced        INTEGER NOT NULL DEFAULT 0,
            synced_at     TEXT
          );
        `);
        const sel = (col: string, fallback: string) => (uCols.has(col) ? col : fallback);
        _db.run(`
          INSERT INTO users_new (id, email, full_name, role, password_hash, tenant_id, created_at, updated_at, synced, synced_at)
          SELECT
            id,
            email,
            ${sel('full_name', 'NULL')},
            ${sel('role', "'staff'")},
            ${sel('password_hash', 'NULL')},
            ${sel('tenant_id', 'NULL')},
            ${sel('created_at', "datetime('now')")},
            ${sel('updated_at', "datetime('now')")},
            ${sel('synced', '0')},
            ${sel('synced_at', 'NULL')}
          FROM users;
        `);
        _db.run('DROP TABLE users;');
        _db.run('ALTER TABLE users_new RENAME TO users;');
        _db.run('COMMIT;');
        console.log('[database] Users role constraint migration completed successfully.');
      } catch (uRebuildErr) {
        try { _db.run('ROLLBACK;'); } catch { }
        throw uRebuildErr;
      }
    }

    // 2. Ensure product_categories table exists
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS product_categories (
        id          TEXT PRIMARY KEY,
        tenant_id   TEXT NOT NULL,
        name        TEXT NOT NULL,
        icon        TEXT NOT NULL DEFAULT 'restaurant',
        color       TEXT DEFAULT '#00C2FF',
        sort_order  INTEGER NOT NULL DEFAULT 0,
        is_active   INTEGER NOT NULL DEFAULT 1,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        synced      INTEGER NOT NULL DEFAULT 0,
        synced_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_product_categories_tenant ON product_categories(tenant_id, sort_order);
    `);

    // 2b. Deduplicate any same-name categories (e.g. local offline seed vs cloud migration 020)
    //     and enforce a case/whitespace-insensitive unique index matching PostgreSQL.
    deduplicateProductCategories(_db);
    try {
      const idxList = _db.exec("PRAGMA index_list('product_categories')");
      const existingUq = idxList[0]?.values.find((v) => v[1] === 'uq_product_categories_tenant_name');
      if (existingUq && Number(existingUq[2]) !== 1) {
        _db.run('DROP INDEX IF EXISTS uq_product_categories_tenant_name;');
      }
      _db.run('CREATE UNIQUE INDEX IF NOT EXISTS uq_product_categories_tenant_name ON product_categories(tenant_id, lower(trim(name)));');
    } catch (uqErr: any) {
      console.warn('[database] Could not create uq_product_categories_tenant_name:', uqErr?.message || uqErr);
    }

    // 3. Add category_id & is_available to products
    const prodInfo2 = _db.exec("PRAGMA table_info(products)");
    const prodCols2 = prodInfo2[0]?.values.map(v => v[1] as string) || [];
    if (!prodCols2.includes('category_id')) {
      _db.run('ALTER TABLE products ADD COLUMN category_id TEXT;');
    }
    if (!prodCols2.includes('is_available')) {
      _db.run('ALTER TABLE products ADD COLUMN is_available INTEGER NOT NULL DEFAULT 1;');
    }
    try {
      _db.run('CREATE INDEX IF NOT EXISTS idx_products_tenant_category ON products(tenant_id, category_id);');
    } catch { }

    // 4. Ensure kitchen_orders & kitchen_order_items tables exist
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS kitchen_orders (
        id                TEXT PRIMARY KEY,
        tenant_id         TEXT NOT NULL,
        session_id        TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        order_number      INTEGER NOT NULL,
        business_date     TEXT NOT NULL,
        status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','preparing','ready','delivered','cancelled')),
        location_label    TEXT,
        notes             TEXT,
        total_amount      REAL NOT NULL DEFAULT 0,
        client_request_id TEXT,
        created_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
        preparing_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
        ready_by          TEXT REFERENCES users(id) ON DELETE SET NULL,
        delivered_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
        cancelled_by      TEXT REFERENCES users(id) ON DELETE SET NULL,
        cancel_reason     TEXT,
        created_at        TEXT NOT NULL DEFAULT (datetime('now')),
        preparing_at      TEXT,
        ready_at          TEXT,
        delivered_at      TEXT,
        cancelled_at      TEXT,
        updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
        synced            INTEGER NOT NULL DEFAULT 0,
        synced_at         TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_number ON kitchen_orders(tenant_id, business_date, order_number);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_client_req ON kitchen_orders(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_kitchen_orders_active ON kitchen_orders(tenant_id, status) WHERE status IN ('pending','preparing','ready');
      CREATE INDEX IF NOT EXISTS idx_kitchen_orders_session ON kitchen_orders(session_id);

      CREATE TABLE IF NOT EXISTS kitchen_order_items (
        id            TEXT PRIMARY KEY,
        order_id      TEXT NOT NULL REFERENCES kitchen_orders(id) ON DELETE CASCADE,
        tenant_id     TEXT NOT NULL,
        product_id    TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
        product_name  TEXT NOT NULL,
        category_id   TEXT,
        category_name TEXT,
        quantity      INTEGER NOT NULL CHECK (quantity > 0 AND quantity <= 99),
        unit_price    REAL NOT NULL CHECK (unit_price >= 0),
        total_price   REAL NOT NULL CHECK (total_price >= 0),
        notes         TEXT,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        synced        INTEGER NOT NULL DEFAULT 0,
        synced_at     TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_order ON kitchen_order_items(order_id);
      CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_tenant ON kitchen_order_items(tenant_id);
    `);

    // 5. Add kitchen_order_item_id to session_orders
    const sOrdInfo = _db.exec("PRAGMA table_info(session_orders)");
    const sOrdCols = sOrdInfo[0]?.values.map(v => v[1] as string) || [];
    if (!sOrdCols.includes('kitchen_order_item_id')) {
      _db.run('ALTER TABLE session_orders ADD COLUMN kitchen_order_item_id TEXT;');
    }
    try {
      _db.run('CREATE UNIQUE INDEX IF NOT EXISTS uq_session_orders_kitchen_item ON session_orders(kitchen_order_item_id) WHERE kitchen_order_item_id IS NOT NULL;');
    } catch { }
  } catch (m20Err: any) {
    console.error('[database] Migration 020 (waiter/kitchen) failed:', m20Err.message);
  }

  // Auto-migration 021: self-service signup, signed license token, clock watermark, activity_logs, settings cache
  try {
    const tc21Info = _db.exec("PRAGMA table_info(tenant_config)");
    const tc21Cols = tc21Info[0]?.values.map(v => v[1] as string) || [];
    const tc21Additions: Array<[string, string]> = [
      ['phone', 'TEXT'],
      ['trial_started_at', 'TEXT'],
      ['trial_ends_at', 'TEXT'],
      ['plan_ends_at', 'TEXT'],
      ['is_grandfathered', 'INTEGER NOT NULL DEFAULT 0'],
      ['signed_license_token', 'TEXT'],
      ['license_key_id', 'TEXT'],
      ['last_server_time_at', 'TEXT'],
      ['last_local_check_at', 'TEXT'],
      ['last_successful_sync_at', 'TEXT'],
      ['clock_tampered', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [colName, colDef] of tc21Additions) {
      if (!tc21Cols.includes(colName)) {
        _db.run(`ALTER TABLE tenant_config ADD COLUMN ${colName} ${colDef};`);
      }
    }

    const u21Info = _db.exec("PRAGMA table_info(users)");
    const u21Cols = u21Info[0]?.values.map(v => v[1] as string) || [];
    if (!u21Cols.includes('phone')) {
      _db.run('ALTER TABLE users ADD COLUMN phone TEXT;');
    }
    if (!u21Cols.includes('last_login_at')) {
      _db.run('ALTER TABLE users ADD COLUMN last_login_at TEXT;');
    }

    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS activity_logs (
        id          TEXT PRIMARY KEY,
        tenant_id   TEXT,
        user_id     TEXT,
        event_type  TEXT NOT NULL,
        metadata    TEXT NOT NULL DEFAULT '{}',
        ip          TEXT,
        app_version TEXT,
        device_info TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        synced      INTEGER NOT NULL DEFAULT 0,
        synced_at   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_time ON activity_logs(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_activity_logs_event_type  ON activity_logs(event_type);

      CREATE TABLE IF NOT EXISTS app_settings_cache (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  } catch (m21Err: any) {
    console.error('[database] Migration 021 (licensing/activity_logs) failed:', m21Err.message);
  }

  // Migration 022: Performance composite indexes for high-frequency queries & sync_queue lookups
  try {
    executeSchemaSafe(_db, `
      CREATE INDEX IF NOT EXISTS idx_session_orders_session ON session_orders(session_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_tenant_status_started ON sessions(tenant_id, status, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_invoices_tenant_paid_at ON invoices(tenant_id, paid, paid_at DESC);
      CREATE INDEX IF NOT EXISTS idx_invoices_tenant_issued_at ON invoices(tenant_id, issued_at DESC);
      CREATE INDEX IF NOT EXISTS idx_standalone_orders_tenant_created ON standalone_orders(tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sync_queue_synced_id ON sync_queue(synced, id);
      CREATE INDEX IF NOT EXISTS idx_sync_queue_lookup ON sync_queue(table_name, record_id, synced);
    `);
  } catch (m22Err: any) {
    console.error('[database] Migration 022 (performance indexes) failed:', m22Err.message);
  }

  // Migration 023: Per-tenant staff invoice permission settings + final segment snapshot columns on invoices
  try {
    executeSchemaSafe(_db, `
      CREATE TABLE IF NOT EXISTS tenant_settings (
        id                       TEXT PRIMARY KEY,
        tenant_id                TEXT NOT NULL UNIQUE,
        staff_can_adjust_invoice INTEGER NOT NULL DEFAULT 1,
        staff_can_round_invoice  INTEGER NOT NULL DEFAULT 1,
        updated_by               TEXT REFERENCES users(id),
        created_at               TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at               TEXT NOT NULL DEFAULT (datetime('now')),
        synced                   INTEGER NOT NULL DEFAULT 0,
        synced_at                TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_settings_tenant ON tenant_settings(tenant_id);
    `);

    const inv23Info = _db.exec("PRAGMA table_info(invoices)");
    const inv23Cols = inv23Info[0]?.values.map(v => v[1] as string) || [];
    if (!inv23Cols.includes('final_play_mode')) {
      _db.run('ALTER TABLE invoices ADD COLUMN final_play_mode TEXT;');
    }
    if (!inv23Cols.includes('final_hourly_rate')) {
      _db.run('ALTER TABLE invoices ADD COLUMN final_hourly_rate REAL;');
    }
  } catch (m23Err: any) {
    console.error('[database] Migration 023 (tenant_settings & invoice snapshot) failed:', m23Err.message);
  }

  // Migration 024:
  // 1. Align shift_expenses.shift_id with Postgres migration 018 (nullable for general store expenses)
  // 2. Self-heal orphaned synced=0 flags on users/devices/products seeded by legacy activateTenant/login
  //    that have ZERO entries in sync_queue (preventing permanent pull-skip lockouts on upgraded DBs).
  try {
    const seInfo = _db.exec("PRAGMA table_info(shift_expenses)");
    const shiftIdCol = seInfo[0]?.values.find((v) => v[1] === 'shift_id');
    const isShiftIdNotNull = shiftIdCol && Number(shiftIdCol[3]) === 1;
    if (isShiftIdNotNull) {
      console.log('[database] Running migration 024: making shift_expenses.shift_id nullable...');
      _db.run('BEGIN;');
      try {
        _db.run(`
          CREATE TABLE shift_expenses_new (
            id          TEXT PRIMARY KEY,
            shift_id    TEXT REFERENCES shifts(id) ON DELETE CASCADE,
            tenant_id   TEXT,
            amount      REAL NOT NULL CHECK (amount > 0),
            category    TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL,
            created_by  TEXT REFERENCES users(id),
            created_at  TEXT NOT NULL DEFAULT (datetime('now')),
            synced      INTEGER NOT NULL DEFAULT 0,
            synced_at   TEXT
          );
        `);
        _db.run(`
          INSERT INTO shift_expenses_new (id, shift_id, tenant_id, amount, category, description, created_by, created_at, synced, synced_at)
          SELECT id, shift_id, tenant_id, amount, category, description, created_by, created_at, synced, synced_at
          FROM shift_expenses;
        `);
        _db.run('DROP TABLE shift_expenses;');
        _db.run('ALTER TABLE shift_expenses_new RENAME TO shift_expenses;');
        _db.run('CREATE INDEX IF NOT EXISTS idx_shift_expenses_shift ON shift_expenses(shift_id);');
        _db.run('CREATE INDEX IF NOT EXISTS idx_shift_expenses_tenant ON shift_expenses(tenant_id);');
        _db.run('COMMIT;');
        console.log('[database] Migration 024: shift_expenses.shift_id is now nullable.');
      } catch (seRebuildErr) {
        try { _db.run('ROLLBACK;'); } catch { }
        throw seRebuildErr;
      }
    }

    // Heal orphaned synced=0 rows seeded by legacy activation/login (never queued in sync_queue)
    for (const tbl of ['users', 'devices', 'products'] as const) {
      try {
        _db.run(
          `UPDATE "${tbl}"
           SET synced = 1, synced_at = COALESCE(synced_at, datetime('now'))
           WHERE synced = 0 AND synced_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM sync_queue WHERE table_name = ? AND record_id = "${tbl}".id
             )`,
          [tbl]
        );
      } catch { }
    }
  } catch (m24Err: any) {
    console.error('[database] Migration 024 (shift_expenses nullable & orphan synced heal) failed:', m24Err.message);
  }

  try {
    _db.run(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};`);
  } catch { }
  } // end if (schemaModified)

  // Always enforce foreign keys on EVERY boot (including fast boot) for parity with migrated boot
  try {
    _db.run('PRAGMA foreign_keys = ON;');
  } catch (fkErr: any) {
    console.warn('[database] Failed to enable foreign keys:', fkErr?.message || fkErr);
  }

  // Register process exit listeners for safe shutdown
  registerLifecycleHandlers();

  // Clean up stale ccms.db.tmp* files older than 24h once the main database loaded cleanly
  if (loaded && !process.env.VITEST && process.env.NODE_ENV !== 'test') {
    try {
      const dataDir = path.dirname(dbPath);
      const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
      let cleanedTmp = 0;
      for (const f of fs.readdirSync(dataDir)) {
        if (!f.startsWith('ccms.db.tmp')) continue;
        const fullPath = path.join(dataDir, f);
        try {
          const st = fs.statSync(fullPath);
          if (st.mtimeMs < cutoffMs) {
            fs.unlinkSync(fullPath);
            cleanedTmp++;
          }
        } catch { }
      }
      if (cleanedTmp > 0) {
        console.log(`[database] Cleaned up ${cleanedTmp} stale temporary DB snapshot file(s).`);
      }
    } catch { }
  }

  // Run self-healing routine for DST clock jumps, broken sessions and runaway overtime
  const healed = runIntegrityAndDstSelfHealing(_db);

  // Prune stale completed sync_queue rows if table grew large (keeps SQLite RAM & export fast)
  const prunedSyncRows = pruneSyncedQueue(_db, 100);

  // Save to disk on startup ONLY if schema migrated, DB was newly created/recovered, or rows changed
  if (schemaModified || healed || prunedSyncRows > 0) {
    saveDatabaseSync();
  }

  // Create rotating daily local backup (keeps last 7 days safely on disk)
  createDailyBackupIfNeeded();

  console.log(`[database] SQLite initialized → ${dbPath}${schemaModified ? ' (migrated)' : ' (fast boot)'}`);
  return _db;
}

/** Get the database instance (must call initDatabase first). */
export function getDb(): SqlJsDatabase {
  if (!_db) throw new Error('Database not initialized. Call initDatabase() first.');
  return _db;
}

// ─── Persistence & Auto-Save ──────────────────────────────────────────────────

let _isDirty = false;
let _dirtyVersion = 0;
let _isSaving = false;
let _consecutiveSaveFailures = 0;
let _saveDebounceTimer: NodeJS.Timeout | null = null;
let _lifecycleRegistered = false;

function isWindowsLockError(err: any): boolean {
  const code = String(err?.code || '');
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

async function replaceFileAtomicallyAsync(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [50, 150, 350];
  let lastErr: any = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await fs.promises.rename(tmpPath, targetPath);
      return;
    } catch (err: any) {
      lastErr = err;
      if (!isWindowsLockError(err) || attempt === delays.length) {
        break;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
  // Fallback when Windows Defender / indexer temporarily blocks rename over targetPath
  if (isWindowsLockError(lastErr)) {
    await fs.promises.copyFile(tmpPath, targetPath);
    await fs.promises.unlink(tmpPath).catch(() => {});
    return;
  }
  throw lastErr;
}

function registerLifecycleHandlers(): void {
  if (_lifecycleRegistered) return;
  _lifecycleRegistered = true;

  const onExit = () => {
    try {
      if (_isDirty && _db && !isSaveSuppressed()) {
        saveDatabaseSync();
      }
      const lp = getLockPath(getDbPath());
      if (fs.existsSync(lp)) {
        fs.unlinkSync(lp);
      }
    } catch {
      // Ignore during exit
    }
  };

  process.on('beforeExit', onExit);
  process.on('exit', onExit);
  process.on('SIGINT', () => {
    onExit();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    onExit();
    process.exit(0);
  });
}

/** Synchronously persist the in-memory database to disk with atomic rename. */
export function saveDatabaseSync(): void {
  if (isSaveSuppressed() || !_db) return;
  if (_saveDebounceTimer) {
    clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = null;
  }
  const dbPath = getDbPath();
  const tmpPath = `${dbPath}.tmp`;
  try {
    const data = _db.export();
    const buffer = Buffer.from(data);
    fs.writeFileSync(tmpPath, buffer);
    try {
      fs.renameSync(tmpPath, dbPath);
    } catch (renameErr: any) {
      if (isWindowsLockError(renameErr)) {
        fs.copyFileSync(tmpPath, dbPath);
        try { fs.unlinkSync(tmpPath); } catch { }
      } else {
        throw renameErr;
      }
    }
    _isDirty = false;
    _consecutiveSaveFailures = 0;
  } catch (err: any) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { }
    console.error('[database] Synchronous save failed:', err?.message || err);
  }
}

/** Flush any pending changes to disk immediately. */
export function flushDatabaseSync(): void {
  if (_isDirty) {
    saveDatabaseSync();
  }
}

/**
 * Persist the in-memory database to disk.
 * Non-blocking: debounces writes by default to prevent freezing the Node.js event loop.
 * Uses bounded exponential backoff if Windows AV/indexer temporarily locks ccms.db.
 * If immediate is true, performs a synchronous write.
 */
export function saveDatabase(immediate = false): void {
  if (isSaveSuppressed() || !_db) return;
  _isDirty = true;
  _dirtyVersion++;

  if (immediate) {
    saveDatabaseSync();
    return;
  }

  if (_saveDebounceTimer) return;

  const delayMs = _consecutiveSaveFailures > 0
    ? Math.min(30_000, 600 * Math.pow(2, _consecutiveSaveFailures))
    : 600;

  _saveDebounceTimer = setTimeout(async () => {
    _saveDebounceTimer = null;
    if (!_isDirty || isSaveSuppressed() || !_db || _isSaving) return;

    _isSaving = true;
    const versionAtStart = _dirtyVersion;
    const dbPath = getDbPath();
    const tmpPath = `${dbPath}.tmp.${Date.now()}`;
    let savedOk = false;
    try {
      const data = _db.export();
      const buffer = Buffer.from(data);
      await fs.promises.writeFile(tmpPath, buffer);
      await replaceFileAtomicallyAsync(tmpPath, dbPath);
      if (_dirtyVersion === versionAtStart) {
        _isDirty = false;
      }
      _consecutiveSaveFailures = 0;
      savedOk = true;
    } catch (err: any) {
      _consecutiveSaveFailures = Math.min(_consecutiveSaveFailures + 1, 6);
      await fs.promises.unlink(tmpPath).catch(() => {});
      console.error('[database] Asynchronous debounced save failed:', err?.message || err);
    } finally {
      _isSaving = false;
      if (_isDirty && (savedOk || _consecutiveSaveFailures < 6)) {
        saveDatabase();
      }
    }
  }, delayMs);
}

/**
 * Auto-save interval — ensures dirty data is persisted periodically.
 */
let _saveInterval: ReturnType<typeof setInterval> | null = null;
let _backupInterval: ReturnType<typeof setInterval> | null = null;

export function startAutoSave(intervalMs = 5000): void {
  if (_saveInterval) return;
  _saveInterval = setInterval(() => {
    if (_isDirty) {
      saveDatabase();
    }
  }, intervalMs);
  if (!_backupInterval) {
    // Check once every 6 hours so long-running café PCs still get fresh daily backups
    _backupInterval = setInterval(() => {
      createDailyBackupIfNeeded();
    }, 6 * 60 * 60 * 1000);
    _backupInterval.unref?.();
  }
}

export function stopAutoSave(): void {
  if (_saveInterval) {
    clearInterval(_saveInterval);
    _saveInterval = null;
  }
  if (_backupInterval) {
    clearInterval(_backupInterval);
    _backupInterval = null;
  }
  flushDatabaseSync();
}

// ─── Local Backup & Restore Utilities ─────────────────────────────────────────

const MAX_DAILY_BACKUPS = 7;
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';

/** Creates a daily backup `ccms-YYYY-MM-DD.db` if today's backup does not exist, pruning old ones. */
export function createDailyBackupIfNeeded(): string | null {
  if (!_db || process.env.VITEST === 'true' || process.env.NODE_ENV === 'test') return null;
  try {
    const backupsDir = getBackupsDir();
    const today = new Date().toISOString().slice(0, 10);
    const targetPath = path.join(backupsDir, `ccms-${today}.db`);

    if (!fs.existsSync(targetPath)) {
      const data = _db.export();
      const tmpPath = `${targetPath}.tmp`;
      fs.writeFileSync(tmpPath, Buffer.from(data));
      fs.renameSync(tmpPath, targetPath);
      console.log(`[database] Daily backup saved → ${targetPath}`);
    }

    // Rotate old daily backups beyond MAX_DAILY_BACKUPS
    const files = fs
      .readdirSync(backupsDir)
      .filter((f) => /^ccms-\d{4}-\d{2}-\d{2}\.db$/.test(f))
      .sort()
      .reverse();

    for (const stale of files.slice(MAX_DAILY_BACKUPS)) {
      try {
        fs.unlinkSync(path.join(backupsDir, stale));
      } catch {
        // ignore
      }
    }

    return targetPath;
  } catch (err: any) {
    console.warn('[database] Daily backup skipped:', err?.message || err);
    return null;
  }
}

/** Lists existing local backups sorted newest-first. */
export function listLocalBackups(): Array<{ filename: string; sizeBytes: number; modifiedAt: string }> {
  try {
    const backupsDir = getBackupsDir();
    return fs
      .readdirSync(backupsDir)
      .filter((f) => f.endsWith('.db'))
      .map((filename) => {
        const st = fs.statSync(path.join(backupsDir, filename));
        return {
          filename,
          sizeBytes: st.size,
          modifiedAt: st.mtime.toISOString(),
        };
      })
      .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch {
    return [];
  }
}

/** Exports the current live SQLite database into a consistent binary Buffer. */
export function exportDatabaseBuffer(): Buffer {
  if (!_db) throw new Error('Database not initialized.');
  flushDatabaseSync();
  return Buffer.from(_db.export());
}

/**
 * Safely restores a SQLite database from a binary buffer (after validating magic bytes
 * and backing up the current database to `pre-restore-*.db`).
 */
export async function restoreDatabaseFromBuffer(buffer: Buffer): Promise<void> {
  if (!buffer || buffer.length < 100) {
    throw new Error('ملف النسخة الاحتياطية غير صالح أو فارغ.');
  }
  const magic = buffer.subarray(0, 16).toString('utf8');
  if (magic !== SQLITE_HEADER_MAGIC) {
    throw new Error('الملف المحدد ليس قاعدة بيانات SQLite صالحة.');
  }

  // Validate that sql.js can actually open and query the incoming database before swapping
  const SQL = await initSqlJs();
  const candidateDb = new SQL.Database(new Uint8Array(buffer));
  try {
    const check = candidateDb.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='users'");
    if (!check.length || !check[0].values.length) {
      candidateDb.close();
      throw new Error('قاعدة البيانات المختارة لا تحتوي على جداول نظام CCMS.');
    }
  } catch (err) {
    try { candidateDb.close(); } catch {}
    throw err;
  }

  // Save a safety pre-restore snapshot of current DB
  try {
    if (_db) {
      const backupsDir = getBackupsDir();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.writeFileSync(path.join(backupsDir, `pre-restore-${stamp}.db`), Buffer.from(_db.export()));
    }
  } catch {
    // non-fatal
  }

  // Atomically replace on-disk DB file and swap live in-memory instance
  const dbPath = getDbPath();
  const tmpPath = `${dbPath}.restore.tmp`;
  fs.writeFileSync(tmpPath, buffer);
  fs.renameSync(tmpPath, dbPath);

  if (_db) {
    try { _db.close(); } catch {}
  }
  _db = candidateDb;
  _isDirty = false;
  console.log(`[database] Database restored safely → ${dbPath}`);
}

// ─── Authoritative Tenant Configuration Helpers ──────────────────────────────

export interface TenantConfig {
  id: number;
  tenant_id: string;
  tenant_name: string;
  owner_email: string;
  phone?: string | null;
  status: string;
  plan?: string;
  expires_at?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  plan_ends_at?: string | null;
  is_grandfathered?: number;
  signed_license_token?: string | null;
  license_key_id?: string | null;
  last_server_time_at?: string | null;
  last_local_check_at?: string | null;
  last_successful_sync_at?: string | null;
  clock_tampered?: number;
  sync_token?: string | null;
  activated_at: string | null;
  last_checked_at: string | null;
}

export interface TenantConfigInput {
  tenant_id: string;
  tenant_name: string;
  owner_email: string;
  phone?: string | null;
  status?: string;
  plan?: string;
  expires_at?: string | null;
  trial_started_at?: string | null;
  trial_ends_at?: string | null;
  plan_ends_at?: string | null;
  is_grandfathered?: boolean;
  signed_license_token?: string | null;
  license_key_id?: string | null;
  last_server_time_at?: string | null;
  last_successful_sync_at?: string | null;
  sync_token?: string | null;
}

/**
 * Removes old completed (`synced = 1`) rows from `sync_queue` when the table grows
 * beyond `keepLatest + 100` rows, keeping SQLite memory footprint and `_db.export()` fast.
 * Returns the number of rows deleted.
 */
export function pruneSyncedQueue(database?: SqlJsDatabase, keepLatest = 100): number {
  let db: SqlJsDatabase;
  try {
    db = database || getDb();
  } catch {
    return 0;
  }
  try {
    const countRes = db.exec('SELECT COUNT(*) FROM sync_queue WHERE synced = 1');
    const syncedCount = Number(countRes[0]?.values[0]?.[0] || 0);
    if (syncedCount <= keepLatest + 100) {
      return 0;
    }
    const cutoffStmt = db.prepare(
      'SELECT id FROM sync_queue WHERE synced = 1 ORDER BY id DESC LIMIT 1 OFFSET ?'
    );
    cutoffStmt.bind([keepLatest]);
    let cutoffId: number | null = null;
    if (cutoffStmt.step()) {
      cutoffId = Number(cutoffStmt.getAsObject().id);
    }
    cutoffStmt.free();
    if (cutoffId !== null && !Number.isNaN(cutoffId)) {
      db.run('DELETE FROM sync_queue WHERE synced = 1 AND id <= ?', [cutoffId]);
      const deleted = syncedCount - keepLatest;
      if (deleted > 0) {
        console.log(`[database] Pruned ~${deleted} completed sync_queue row(s) to keep DB lean.`);
      }
      return deleted;
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * Gets the authoritative active tenant configuration for this local installation.
 * Resolves the single active tenant row. If multiple rows exist (from legacy versions),
 * it resolves the tenant matching the local active admin user or the latest updated row.
 */
export function getActiveTenantConfig(database?: SqlJsDatabase): TenantConfig | null {
  let db: SqlJsDatabase;
  try {
    db = database || getDb();
  } catch {
    return null;
  }

  try {
    const rowsRes = db.exec('SELECT * FROM tenant_config');
    if (!rowsRes || !rowsRes[0] || !rowsRes[0].values || rowsRes[0].values.length === 0) {
      return null;
    }

    const cols = rowsRes[0].columns;
    const rows = rowsRes[0].values.map((v: any[]) => {
      const obj: any = {};
      cols.forEach((col: string, i: number) => {
        obj[col] = v[i];
      });
      return obj as TenantConfig;
    });

    if (rows.length === 1) {
      return rows[0];
    }

    // If multiple rows exist from legacy bugs, find the authoritative tenant
    // 1. Look for matching local admin in `users` table
    try {
      const adminRes = db.exec("SELECT tenant_id FROM users WHERE role = 'admin' AND tenant_id IS NOT NULL ORDER BY updated_at DESC, created_at DESC LIMIT 1");
      if (adminRes && adminRes[0] && adminRes[0].values && adminRes[0].values[0]) {
        const adminTenantId = adminRes[0].values[0][0] as string;
        const matchingRow = rows.find(r => r.tenant_id === adminTenantId);
        if (matchingRow) {
          return matchingRow;
        }
      }
    } catch {
      // ignore
    }

    // 2. Fallback to latest checked/activated row
    const sorted = [...rows].sort((a, b) => {
      const timeA = a.last_checked_at || a.activated_at || '';
      const timeB = b.last_checked_at || b.activated_at || '';
      return timeB.localeCompare(timeA);
    });

    return sorted[0] || null;
  } catch (err: any) {
    console.error('[database] Failed to getActiveTenantConfig:', err?.message || err);
    return null;
  }
}

/**
 * Gets the authoritative active tenant ID for this local installation.
 */
export function getActiveTenantId(database?: SqlJsDatabase): string | null {
  const config = getActiveTenantConfig(database);
  return config ? config.tenant_id : null;
}

/**
 * Sets or replaces the single active tenant configuration for this local installation.
 * Ensures that tenant_config holds only one authoritative record.
 */
export function setActiveTenantConfig(config: TenantConfigInput, database?: SqlJsDatabase): void {
  const db = database || getDb();
  const status = config.status || 'active';
  const plan = config.plan || 'monthly_full';
  const expiresAt = config.expires_at ?? null;
  const existing = getActiveTenantConfig(db);
  const sameTenant = existing?.tenant_id === config.tenant_id;

  const syncToken = config.sync_token !== undefined
    ? config.sync_token
    : (sameTenant ? (existing?.sync_token || null) : null);
  const phone = config.phone !== undefined
    ? config.phone
    : (sameTenant ? (existing?.phone || null) : null);
  const trialStartedAt = config.trial_started_at !== undefined
    ? config.trial_started_at
    : (sameTenant ? (existing?.trial_started_at || null) : null);
  const trialEndsAt = config.trial_ends_at !== undefined
    ? config.trial_ends_at
    : (sameTenant ? (existing?.trial_ends_at || null) : null);
  const planEndsAt = config.plan_ends_at !== undefined
    ? config.plan_ends_at
    : (sameTenant ? (existing?.plan_ends_at || null) : null);
  const isGrandfathered = config.is_grandfathered !== undefined
    ? (config.is_grandfathered ? 1 : 0)
    : (sameTenant ? (existing?.is_grandfathered ? 1 : 0) : 0);
  const signedToken = config.signed_license_token !== undefined
    ? config.signed_license_token
    : (sameTenant ? (existing?.signed_license_token || null) : null);
  const keyId = config.license_key_id !== undefined
    ? config.license_key_id
    : (sameTenant ? (existing?.license_key_id || null) : null);
  const serverTime = config.last_server_time_at !== undefined
    ? config.last_server_time_at
    : (sameTenant ? (existing?.last_server_time_at || null) : null);
  const lastSync = config.last_successful_sync_at !== undefined
    ? config.last_successful_sync_at
    : (sameTenant ? (existing?.last_successful_sync_at || null) : null);
  const nowIso = new Date().toISOString();

  db.run('DELETE FROM tenant_config');
  db.run(
    `INSERT INTO tenant_config (
       tenant_id, tenant_name, owner_email, phone, status, plan, expires_at,
       trial_started_at, trial_ends_at, plan_ends_at, is_grandfathered,
       signed_license_token, license_key_id, last_server_time_at,
       last_local_check_at, last_successful_sync_at, clock_tampered,
       sync_token, activated_at, last_checked_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, datetime('now'), datetime('now'))`,
    [
      config.tenant_id, config.tenant_name, config.owner_email, phone, status, plan, expiresAt,
      trialStartedAt, trialEndsAt, planEndsAt, isGrandfathered,
      signedToken, keyId, serverTime, nowIso, lastSync, syncToken,
    ]
  );
  saveDatabase();
}

/**
 * Updates status, plan, and last_checked_at timestamp for the active tenant.
 */
export function updateActiveTenantStatus(status: string, database?: SqlJsDatabase, plan?: string, expiresAt?: string | null): void {
  const db = database || getDb();
  const activeTenantId = getActiveTenantId(db);
  if (!activeTenantId) return;

  if (plan && expiresAt !== undefined) {
    db.run(
      `UPDATE tenant_config SET status = ?, plan = ?, expires_at = ?, last_checked_at = datetime('now') WHERE tenant_id = ?`,
      [status, plan, expiresAt, activeTenantId]
    );
  } else if (plan) {
    db.run(
      `UPDATE tenant_config SET status = ?, plan = ?, last_checked_at = datetime('now') WHERE tenant_id = ?`,
      [status, plan, activeTenantId]
    );
  } else {
    db.run(
      `UPDATE tenant_config SET status = ?, last_checked_at = datetime('now') WHERE tenant_id = ?`,
      [status, activeTenantId]
    );
  }
  saveDatabase();
}

/**
 * Persists a freshly verified signed license token and authoritative cloud server
 * time into SQLite tenant_config, clearing any prior clock_tampered flag.
 */
export function updateLocalSignedLicense(
  params: {
    status: string;
    plan?: string;
    expires_at?: string | null;
    trial_started_at?: string | null;
    trial_ends_at?: string | null;
    plan_ends_at?: string | null;
    is_grandfathered?: boolean;
    signed_license_token?: string | null;
    license_key_id?: string | null;
    server_time_iso?: string;
  },
  database?: SqlJsDatabase
): void {
  const db = database || getDb();
  const activeTenantId = getActiveTenantId(db);
  if (!activeTenantId) return;

  const nowIso = params.server_time_iso || new Date().toISOString();
  db.run(
    `UPDATE tenant_config
     SET status = ?,
         plan = COALESCE(?, plan),
         expires_at = ?,
         trial_started_at = ?,
         trial_ends_at = ?,
         plan_ends_at = ?,
         is_grandfathered = ?,
         signed_license_token = COALESCE(?, signed_license_token),
         license_key_id = COALESCE(?, license_key_id),
         last_server_time_at = ?,
         last_local_check_at = ?,
         last_successful_sync_at = ?,
         clock_tampered = 0,
         last_checked_at = datetime('now')
     WHERE tenant_id = ?`,
    [
      params.status,
      params.plan ?? null,
      params.expires_at ?? null,
      params.trial_started_at ?? null,
      params.trial_ends_at ?? null,
      params.plan_ends_at ?? null,
      params.is_grandfathered ? 1 : 0,
      params.signed_license_token ?? null,
      params.license_key_id ?? null,
      nowIso,
      nowIso,
      nowIso,
      activeTenantId,
    ]
  );
  saveDatabase();
}

/** Updates monotonic local clock check watermark and optional tamper state. */
export function updateLocalClockCheck(
  opts: { lastLocalCheckAt?: string; clockTampered?: boolean },
  database?: SqlJsDatabase
): void {
  const db = database || getDb();
  const activeTenantId = getActiveTenantId(db);
  if (!activeTenantId) return;

  if (opts.clockTampered !== undefined && opts.lastLocalCheckAt) {
    db.run(
      `UPDATE tenant_config SET last_local_check_at = ?, clock_tampered = ? WHERE tenant_id = ?`,
      [opts.lastLocalCheckAt, opts.clockTampered ? 1 : 0, activeTenantId]
    );
  } else if (opts.clockTampered !== undefined) {
    db.run(
      `UPDATE tenant_config SET clock_tampered = ? WHERE tenant_id = ?`,
      [opts.clockTampered ? 1 : 0, activeTenantId]
    );
  } else if (opts.lastLocalCheckAt) {
    db.run(
      `UPDATE tenant_config SET last_local_check_at = ? WHERE tenant_id = ?`,
      [opts.lastLocalCheckAt, activeTenantId]
    );
  }
  saveDatabase();
}

/** Reads a cached JSON setting from SQLite app_settings_cache (used offline). */
export function getCachedSetting<T = unknown>(key: string, database?: SqlJsDatabase): T | null {
  try {
    const db = database || getDb();
    const stmt = db.prepare('SELECT value FROM app_settings_cache WHERE key = ?');
    stmt.bind([key]);
    let raw: string | null = null;
    if (stmt.step()) {
      const row = stmt.getAsObject();
      raw = typeof row.value === 'string' ? row.value : null;
    }
    stmt.free();
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Stores a JSON setting into SQLite app_settings_cache for offline access. */
export function setCachedSetting(key: string, value: unknown, database?: SqlJsDatabase): void {
  try {
    const db = database || getDb();
    db.run(
      `INSERT INTO app_settings_cache (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      [key, JSON.stringify(value)]
    );
    saveDatabase();
  } catch (err: any) {
    console.warn('[database] Failed to cache setting:', key, err?.message || err);
  }
}
