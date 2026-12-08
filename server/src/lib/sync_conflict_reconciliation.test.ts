import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  initDatabase,
  getDb,
  resetDatabaseForTest,
  setActiveTenantConfig,
} from './database';
import { applyCloudSnapshotToSqlite, runSync } from './sync-engine';

describe('Sync Conflict Reconciliation & Resilience Suite', () => {
  const tenantId = '031ab84d-c063-4490-8576-a461e7a89de2';
  const userId = 'user-cashier-1';
  let tmpDir: string;
  let prevDbDir: string | undefined;
  let prevCloudApiUrl: string | undefined;
  let prevOffline: string | undefined;

  beforeEach(async () => {
    prevDbDir = process.env.CCMS_DB_DIR;
    prevCloudApiUrl = process.env.CLOUD_API_URL;
    prevOffline = process.env.OFFLINE_MODE;

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccms-syncrec-'));
    process.env.CCMS_DB_DIR = tmpDir;
    process.env.OFFLINE_MODE = 'true';
    resetDatabaseForTest();
    const db = await initDatabase();

    setActiveTenantConfig({
      tenant_id: tenantId,
      tenant_name: 'Test Cafe',
      owner_email: 'owner@test.com',
      status: 'active',
      plan: 'monthly_full',
      sync_token: 'test-sync-token',
    }, db);

    db.run(
      `INSERT INTO users (id, email, full_name, role, tenant_id, synced, synced_at)
       VALUES (?, 'cashier@test.com', 'Cashier', 'staff', ?, 1, datetime('now'))`,
      [userId, tenantId]
    );
    db.run(
      `INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id, synced, synced_at)
       VALUES ('dev-1', 'PS5 1', 'console', 'in_use', 40, 60, ?, 1, datetime('now'))`,
      [tenantId]
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDatabaseForTest();
    if (prevDbDir === undefined) delete process.env.CCMS_DB_DIR;
    else process.env.CCMS_DB_DIR = prevDbDir;
    if (prevCloudApiUrl === undefined) delete process.env.CLOUD_API_URL;
    else process.env.CLOUD_API_URL = prevCloudApiUrl;
    if (prevOffline === undefined) delete process.env.OFFLINE_MODE;
    else process.env.OFFLINE_MODE = prevOffline;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
  });

  it('reconciles Cloud-closed shift + newer Cloud-active shift ordered started_at DESC even when local shift has synced=0', async () => {
    const db = getDb();
    const oldShiftId = '8735a055-476a-4ec6-b0fd-8d02dbd16e53';
    const newShiftId = '1b7c7da3-1bfe-47d8-90fa-7b69bbedb1b8';

    // Local Desktop still has oldShiftId active with synced=0 & higher revenue (250 vs Cloud's 200)
    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced, synced_at)
       VALUES (?, ?, ?, '2026-12-08T08:00:00.000Z', 100, 250, 10, 'active', 0, '2026-12-08T08:01:00.000Z')`,
      [oldShiftId, userId, tenantId]
    );
    db.run(
      `INSERT INTO sync_queue (table_name, record_id, operation, payload, synced)
       VALUES ('shifts', ?, 'UPDATE', '{"total_revenue":250}', 0)`,
      [oldShiftId]
    );

    // Cloud returns shifts ordered started_at DESC (new active shift FIRST, old closed shift SECOND)
    await applyCloudSnapshotToSqlite(db, tenantId, {
      shifts: [
        {
          id: newShiftId,
          user_id: userId,
          tenant_id: tenantId,
          started_at: '2026-12-08T14:00:00.000Z',
          ended_at: null,
          opening_cash: 50,
          closing_cash: null,
          total_revenue: 80,
          total_expenses: 0,
          status: 'active',
          created_at: '2026-12-08T14:00:00.000Z',
        },
        {
          id: oldShiftId,
          user_id: userId,
          tenant_id: tenantId,
          started_at: '2026-12-08T08:00:00.000Z',
          ended_at: '2026-12-08T13:55:00.000Z',
          opening_cash: 100,
          closing_cash: 290,
          total_revenue: 200,
          total_expenses: 10,
          status: 'closed',
          created_at: '2026-12-08T08:00:00.000Z',
        },
      ],
    });

    // Old shift must now be closed with merged higher revenue (250) and re-queued as closed update
    const oldRes = db.exec(`SELECT status, total_revenue, synced FROM shifts WHERE id = '${oldShiftId}'`);
    expect(oldRes[0]?.values[0]).toEqual(['closed', 250, 0]);

    // New Cloud shift must now be inserted cleanly as the single active shift
    const newRes = db.exec(`SELECT status, total_revenue, synced FROM shifts WHERE id = '${newShiftId}'`);
    expect(newRes[0]?.values[0]).toEqual(['active', 80, 1]);
  });

  it('auto-reconciles stale previously-synced local active shift when incremental pull only contains newer Cloud active shift', async () => {
    const db = getDb();
    const oldShiftId = '8735a055-476a-4ec6-b0fd-8d02dbd16e53';
    const newShiftId = '1b7c7da3-1bfe-47d8-90fa-7b69bbedb1b8';

    // Old shift was synced previously (synced_at IS NOT NULL), then got stuck at synced=0 after quarantine
    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced, synced_at)
       VALUES (?, ?, ?, '2026-12-08T08:00:00.000Z', 100, 300, 0, 'active', 0, '2026-12-08T08:05:00.000Z')`,
      [oldShiftId, userId, tenantId]
    );
    db.run(
      `INSERT INTO sync_queue (table_name, record_id, operation, payload, synced, error)
       VALUES ('shifts', ?, 'UPDATE', '{}', 2, 'Skipped after 5 attempts: duplicate key')`,
      [oldShiftId]
    );

    // Incremental pull ONLY sends the new active shift (old shift closed before since watermark)
    await applyCloudSnapshotToSqlite(db, tenantId, {
      shifts: [
        {
          id: newShiftId,
          user_id: userId,
          tenant_id: tenantId,
          started_at: '2026-12-08T14:00:00.000Z',
          ended_at: null,
          opening_cash: 0,
          closing_cash: null,
          total_revenue: 120,
          total_expenses: 0,
          status: 'active',
          created_at: '2026-12-08T14:00:00.000Z',
        },
      ],
    });

    const oldRes = db.exec(`SELECT status, synced FROM shifts WHERE id = '${oldShiftId}'`);
    expect(oldRes[0]?.values[0]).toEqual(['closed', 1]);

    const newRes = db.exec(`SELECT status, synced FROM shifts WHERE id = '${newShiftId}'`);
    expect(newRes[0]?.values[0]).toEqual(['active', 1]);
  });

  it('auto-closes offline-only conflicting shift with invoices, rescues quarantined child invoices, and accepts Cloud active shift', async () => {
    const db = getDb();
    const offlineShiftId = 'shift-offline-local-1';
    const cloudShiftId = 'shift-cloud-active-1';
    const sessId = 'sess-ended-1';
    const invId = 'inv-quarantined-1';

    // Offline shift never synced to Cloud (synced_at IS NULL) with a linked quarantined invoice
    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced, synced_at)
       VALUES (?, ?, ?, '2026-12-08T10:00:00.000Z', 50, 90, 10, 'active', 0, NULL)`,
      [offlineShiftId, userId, tenantId]
    );
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, ended_at, duration_minutes, total_cost, status, tenant_id, synced, synced_at)
       VALUES (?, 'dev-1', '2026-12-08T10:10:00.000Z', '2026-12-08T11:10:00.000Z', 60, 90, 'ended', ?, 1, datetime('now'))`,
      [sessId, tenantId]
    );
    db.run(
      `INSERT INTO invoices (id, session_id, amount, subtotal, paid, payment_method, shift_id, tenant_id, synced)
       VALUES (?, ?, 90, 90, 1, 'cash', ?, ?, 0)`,
      [invId, sessId, offlineShiftId, tenantId]
    );
    db.run(
      `INSERT INTO sync_queue (table_name, record_id, operation, payload, synced, error)
       VALUES ('invoices', ?, 'INSERT', '{}', 2, 'Skipped after 5 attempts: invoices_shift_id_fkey')`,
      [invId]
    );

    await applyCloudSnapshotToSqlite(db, tenantId, {
      shifts: [
        {
          id: cloudShiftId,
          user_id: userId,
          tenant_id: tenantId,
          started_at: '2026-12-08T09:00:00.000Z',
          ended_at: null,
          opening_cash: 0,
          closing_cash: null,
          total_revenue: 40,
          total_expenses: 0,
          status: 'active',
          created_at: '2026-12-08T09:00:00.000Z',
        },
      ],
    });

    // Offline shift auto-closed (closing_cash = 50 + 90 - 10 = 130) & queued for push as closed
    const offRes = db.exec(`SELECT status, closing_cash, synced FROM shifts WHERE id = '${offlineShiftId}'`);
    expect(offRes[0]?.values[0]).toEqual(['closed', 130, 0]);

    // Quarantined invoice rescued back to synced = 0 so it pushes right after the closed shift
    const invQueue = db.exec(`SELECT synced, error FROM sync_queue WHERE table_name = 'invoices' AND record_id = '${invId}'`);
    expect(invQueue[0]?.values[0]).toEqual([0, null]);

    // Cloud active shift inserted cleanly
    const cloudRes = db.exec(`SELECT status, synced FROM shifts WHERE id = '${cloudShiftId}'`);
    expect(cloudRes[0]?.values[0]).toEqual(['active', 1]);
  });

  it('reconciles Cloud-ended session + newer Cloud-active session ordered started_at DESC without UNIQUE constraint failure', async () => {
    const db = getDb();
    const oldSessId = 'sess-old-1';
    const newSessId = 'sess-new-2';

    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id, synced, synced_at)
       VALUES (?, 'dev-1', '2026-12-08T10:00:00.000Z', 'active', 'single', 'open', ?, 0, '2026-12-08T10:01:00.000Z')`,
      [oldSessId, tenantId]
    );

    // Cloud returns sessions ordered started_at DESC (new active session FIRST, old ended session SECOND)
    await applyCloudSnapshotToSqlite(db, tenantId, {
      sessions: [
        {
          id: newSessId,
          device_id: 'dev-1',
          started_at: '2026-12-08T12:00:00.000Z',
          ended_at: null,
          duration_minutes: null,
          total_cost: null,
          status: 'active',
          session_type: 'open',
          play_mode: 'multiplayer',
          tenant_id: tenantId,
        },
        {
          id: oldSessId,
          device_id: 'dev-1',
          started_at: '2026-12-08T10:00:00.000Z',
          ended_at: '2026-12-08T11:30:00.000Z',
          duration_minutes: 90,
          total_cost: 60,
          status: 'ended',
          session_type: 'open',
          play_mode: 'single',
          tenant_id: tenantId,
        },
      ],
    });

    const oldS = db.exec(`SELECT status, total_cost, synced FROM sessions WHERE id = '${oldSessId}'`);
    expect(oldS[0]?.values[0]).toEqual(['ended', 60, 1]);

    const newS = db.exec(`SELECT status, play_mode, synced FROM sessions WHERE id = '${newSessId}'`);
    expect(newS[0]?.values[0]).toEqual(['active', 'multiplayer', 1]);
  });

  it('deduplicates repeated sync_queue updates and applies Cloud reconciled shift status in runProxySync', async () => {
    const db = getDb();
    process.env.CLOUD_API_URL = 'https://mock-cloud.test';
    const shiftId = 'shift-dedup-1';

    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced, synced_at)
       VALUES (?, ?, ?, '2026-12-08T08:00:00.000Z', 100, 400, 0, 'active', 0, '2026-12-08T08:05:00.000Z')`,
      [shiftId, userId, tenantId]
    );
    // Enqueue 4 redundant updates for the exact same shift
    for (let i = 0; i < 4; i++) {
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload, synced)
         VALUES ('shifts', ?, 'UPDATE', '{"total_revenue":400}', 0)`,
        [shiftId]
      );
    }

    let capturedPushItems: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes('/api/auth/cloud-sync/push')) {
        const body = JSON.parse(String(init?.body || '{}'));
        capturedPushItems = body.items || [];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            results: capturedPushItems.map((it: any) => ({
              queueId: it.queueId,
              success: true,
              reconciled: {
                table: 'shifts',
                id: it.record_id,
                action: 'keep_closed',
                ended_at: '2026-12-08T13:55:00.000Z',
              },
            })),
          }),
        } as any;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: {}, serverTime: new Date().toISOString() }),
      } as any;
    }));

    await runSync({ pushOnly: true });

    // 4 duplicate queue rows collapsed into 1 single network upsert!
    expect(capturedPushItems).toHaveLength(1);
    expect(capturedPushItems[0].record_id).toBe(shiftId);

    // All 4 sync_queue rows marked synced = 1
    const pendingQ = db.exec(`SELECT COUNT(*) FROM sync_queue WHERE table_name = 'shifts' AND record_id = '${shiftId}' AND synced = 0`);
    expect(pendingQ[0]?.values[0]?.[0]).toBe(0);

    // Local shift reconciled to closed & synced = 1
    const shiftRow = db.exec(`SELECT status, ended_at, synced FROM shifts WHERE id = '${shiftId}'`);
    expect(shiftRow[0]?.values[0]).toEqual(['closed', '2026-12-08T13:55:00.000Z', 1]);
  });

  it('releases stuck synced=0 lock when a permanent 23505 conflict hits quarantine attempt 5', async () => {
    const db = getDb();
    process.env.CLOUD_API_URL = 'https://mock-cloud.test';
    const shiftId = 'shift-perm-conflict';

    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced, synced_at)
       VALUES (?, ?, ?, '2026-12-08T08:00:00.000Z', 0, 100, 0, 'active', 0, '2026-12-08T08:01:00.000Z')`,
      [shiftId, userId, tenantId]
    );
    db.run(
      `INSERT INTO sync_queue (table_name, record_id, operation, payload, synced, error)
       VALUES ('shifts', ?, 'UPDATE', '{}', 0, '[attempt 4] duplicate key value violates unique constraint')`,
      [shiftId]
    );

    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        results: [{ queueId: 1, success: false, error: 'duplicate key value violates unique constraint "idx_shifts_one_active_per_user"' }],
      }),
    }) as any));

    await runSync({ pushOnly: true });

    const qRes = db.exec(`SELECT synced FROM sync_queue WHERE table_name = 'shifts' AND record_id = '${shiftId}'`);
    expect(qRes[0]?.values[0]?.[0]).toBe(2);

    // Row synced must be released to 1 so future Cloud pulls are never permanently blocked
    const sRes = db.exec(`SELECT synced FROM shifts WHERE id = '${shiftId}'`);
    expect(sRes[0]?.values[0]?.[0]).toBe(1);
  });

  it('syncs general store expenses with NULL shift_id cleanly (Postgres migration 018 parity)', async () => {
    const db = getDb();
    const generalExpId = 'exp-general-rent-1';

    await applyCloudSnapshotToSqlite(db, tenantId, {
      shift_expenses: [
        {
          id: generalExpId,
          shift_id: null,
          tenant_id: tenantId,
          amount: 2500,
          category: 'إيجار',
          description: 'إيجار شهر ديسمبر',
          created_by: userId,
          created_at: '2026-12-08T09:00:00.000Z',
        },
      ],
    });

    const expRes = db.exec(`SELECT id, shift_id, amount, synced FROM shift_expenses WHERE id = '${generalExpId}'`);
    expect(expRes[0]?.values[0]).toEqual([generalExpId, null, 2500, 1]);
  });

  it('prunes voided session_orders on active sessions and deleted expenses on active shifts while keeping unsynced local rows', async () => {
    const db = getDb();
    const sessId = 'sess-prune-1';
    const shiftId = 'shift-prune-1';
    const prodId = 'prod-cola-1';

    db.run(`INSERT INTO products (id, name, price, stock, tenant_id, synced) VALUES (?, 'Cola', 15, 20, ?, 1)`, [prodId, tenantId]);
    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status, synced)
       VALUES (?, ?, ?, '2026-12-08T08:00:00.000Z', 100, 0, 50, 'active', 1)`,
      [shiftId, userId, tenantId]
    );
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, session_type, play_mode, tenant_id, synced)
       VALUES (?, 'dev-1', '2026-12-08T10:00:00.000Z', 'active', 'open', 'single', ?, 1)`,
      [sessId, tenantId]
    );
    // Two synced session orders (one kept on Cloud, one voided on Web) + one local unsynced order
    db.run(`INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, synced) VALUES ('so-keep', ?, ?, 1, 15, 15, 1)`, [sessId, prodId]);
    db.run(`INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, synced) VALUES ('so-voided-on-web', ?, ?, 2, 15, 30, 1)`, [sessId, prodId]);
    db.run(`INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, synced) VALUES ('so-local-unsynced', ?, ?, 1, 15, 15, 0)`, [sessId, prodId]);
    db.run(`INSERT INTO sync_queue (table_name, record_id, operation, synced) VALUES ('session_orders', 'so-local-unsynced', 'INSERT', 0)`);

    // Two expenses (one deleted on Web, one kept)
    db.run(`INSERT INTO shift_expenses (id, shift_id, tenant_id, amount, category, description, synced) VALUES ('exp-keep', ?, ?, 20, 'عام', 'مياه', 1)`, [shiftId, tenantId]);
    db.run(`INSERT INTO shift_expenses (id, shift_id, tenant_id, amount, category, description, synced) VALUES ('exp-deleted-on-web', ?, ?, 30, 'عام', 'مكرر', 1)`, [shiftId, tenantId]);

    await applyCloudSnapshotToSqlite(
      db,
      tenantId,
      {
        shifts: [{ id: shiftId, user_id: userId, tenant_id: tenantId, started_at: '2026-12-08T08:00:00.000Z', opening_cash: 100, total_revenue: 0, total_expenses: 20, status: 'active' }],
        sessions: [{ id: sessId, device_id: 'dev-1', started_at: '2026-12-08T10:00:00.000Z', status: 'active', session_type: 'open', play_mode: 'single', tenant_id: tenantId }],
        session_orders: [{ id: 'so-keep', session_id: sessId, product_id: prodId, quantity: 1, unit_price: 15, total_price: 15 }],
        shift_expenses: [{ id: 'exp-keep', shift_id: shiftId, tenant_id: tenantId, amount: 20, category: 'عام', description: 'مياه' }],
      },
      {},
      { pruneActiveSessionOrders: true, pruneActiveShiftExpenses: true }
    );

    const remainingOrders = (db.exec(`SELECT id FROM session_orders WHERE session_id = '${sessId}' ORDER BY id`)[0]?.values ?? []).map((r) => r[0]);
    expect(remainingOrders).toEqual(['so-keep', 'so-local-unsynced']);

    const remainingExpenses = (db.exec(`SELECT id FROM shift_expenses WHERE shift_id = '${shiftId}' ORDER BY id`)[0]?.values ?? []).map((r) => r[0]);
    expect(remainingExpenses).toEqual(['exp-keep']);
  });

  it('reconciles split-brain kitchen_orders daily order_number collisions without dropping either order', async () => {
    const db = getDb();
    const sessId = 'sess-ko-1';
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, session_type, play_mode, tenant_id, synced)
       VALUES (?, 'dev-1', '2026-12-08T10:00:00.000Z', 'active', 'open', 'single', ?, 1)`,
      [sessId, tenantId]
    );
    // Offline Desktop created order #1 locally (unsynced)
    db.run(
      `INSERT INTO kitchen_orders (id, tenant_id, session_id, order_number, business_date, status, total_amount, synced)
       VALUES ('ko-local-offline', ?, ?, 1, '2026-12-08', 'pending', 25, 0)`,
      [tenantId, sessId]
    );
    db.run(`INSERT INTO sync_queue (table_name, record_id, operation, synced) VALUES ('kitchen_orders', 'ko-local-offline', 'INSERT', 0)`);

    // Cloud Waiter ALSO created order #1 for the same day
    await applyCloudSnapshotToSqlite(db, tenantId, {
      kitchen_orders: [
        {
          id: 'ko-cloud-waiter',
          tenant_id: tenantId,
          session_id: sessId,
          order_number: 1,
          business_date: '2026-12-08',
          status: 'pending',
          total_amount: 40,
        },
      ],
    });

    const rows = db.exec(`SELECT id, order_number, synced FROM kitchen_orders ORDER BY order_number ASC`)[0]?.values ?? [];
    expect(rows).toEqual([
      ['ko-cloud-waiter', 1, 1],
      ['ko-local-offline', 2, 0],
    ]);
  });

  it('reconciles duplicate products (same name) and duplicate customers (same username) cleanly on Cloud pull', async () => {
    const db = getDb();
    const localCustId = 'cust-local-dup';
    const cloudCustId = 'cust-cloud-auth';
    const localProdId = 'prod-local-dup';
    const cloudProdId = 'prod-cloud-auth';
    const sessId = 'sess-merge-1';

    db.run(`INSERT INTO customers (id, username, name, tenant_id, synced) VALUES (?, 'ahmed_99', 'Ahmed Local', ?, 1)`, [localCustId, tenantId]);
    db.run(`INSERT INTO products (id, name, price, stock, tenant_id, synced) VALUES (?, 'Tea', 10, 5, ?, 1)`, [localProdId, tenantId]);
    db.run(
      `INSERT INTO sessions (id, device_id, customer_id, started_at, status, tenant_id, synced)
       VALUES (?, 'dev-1', ?, '2026-12-08T10:00:00.000Z', 'active', ?, 1)`,
      [sessId, localCustId, tenantId]
    );
    db.run(`INSERT INTO session_orders (id, session_id, product_id, quantity, unit_price, total_price, synced) VALUES ('so-prod-ref', ?, ?, 1, 10, 10, 1)`, [sessId, localProdId]);

    await applyCloudSnapshotToSqlite(db, tenantId, {
      customers: [{ id: cloudCustId, username: 'ahmed_99', name: 'Ahmed Cloud', tenant_id: tenantId }],
      products: [{ id: cloudProdId, name: 'Tea', price: 12, stock: 30, tenant_id: tenantId }],
    });

    // Duplicate local rows merged into Cloud UUIDs and FKs reassigned seamlessly
    const custRows = db.exec(`SELECT id, name FROM customers WHERE username = 'ahmed_99'`)[0]?.values ?? [];
    expect(custRows).toEqual([[cloudCustId, 'Ahmed Cloud']]);
    const sessCust = db.exec(`SELECT customer_id FROM sessions WHERE id = '${sessId}'`)[0]?.values?.[0]?.[0];
    expect(sessCust).toBe(cloudCustId);

    const prodRows = db.exec(`SELECT id, price, stock FROM products WHERE name = 'Tea'`)[0]?.values ?? [];
    expect(prodRows).toEqual([[cloudProdId, 12, 30]]);
    const soProd = db.exec(`SELECT product_id FROM session_orders WHERE id = 'so-prod-ref'`)[0]?.values?.[0]?.[0];
    expect(soProd).toBe(cloudProdId);
  });

  it('queues and executes manual forceFullPull instead of dropping it while a pushOnly sync is in flight', async () => {
    const db = getDb();
    process.env.CLOUD_API_URL = 'https://mock-cloud.test';
    db.run(`INSERT INTO sync_queue (table_name, record_id, operation, payload, synced) VALUES ('devices', 'dev-1', 'UPDATE', '{}', 0)`);

    let releaseFirstPush!: () => void;
    const firstPushGate = new Promise<void>((resolve) => {
      releaseFirstPush = resolve;
    });
    let pullCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('/api/auth/cloud-sync/push')) {
        await firstPushGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, results: [{ queueId: 1, success: true }] }),
        } as any;
      }
      if (url.includes('/api/auth/cloud-sync/pull')) {
        pullCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: {}, serverTime: new Date().toISOString() }),
        } as any;
      }
      return { ok: true, status: 200, json: async () => ({}) } as any;
    }));

    const p1 = runSync({ pushOnly: true });
    // Trigger manual full sync while pushOnly is still in flight
    const p2 = runSync({ forceFullPull: true });

    // Release the first push so p1 finishes and p2 runs its full pull
    releaseFirstPush();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r2.pulled).toBe(true);
    expect(pullCalls).toBeGreaterThanOrEqual(1);
  });

  it('reports authExpired=true cleanly on HTTP 401 and retires ghost UPS queue items whose local rows were deleted', async () => {
    const db = getDb();
    process.env.CLOUD_API_URL = 'https://mock-cloud.test';

    // Ghost queue row for a deleted record + valid queue row for existing device
    db.run(`INSERT INTO sync_queue (table_name, record_id, operation, payload, synced) VALUES ('session_orders', 'deleted-ghost-order', 'INSERT', '{}', 0)`);
    db.run(`INSERT INTO sync_queue (table_name, record_id, operation, payload, synced) VALUES ('devices', 'dev-1', 'UPDATE', '{}', 0)`);

    let capturedPayload: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: any) => {
      const body = JSON.parse(String(init?.body || '{}'));
      capturedPayload = body.items || [];
      return {
        ok: false,
        status: 401,
        text: async () => 'Unauthorized',
      } as any;
    }));

    const res = await runSync();
    expect(res.ok).toBe(false);
    expect(res.authExpired).toBe(true);

    // Ghost deleted record was retired locally and NOT sent to Cloud
    expect(capturedPayload.map((it) => it.record_id)).toEqual(['dev-1']);
    const ghostSynced = db.exec(`SELECT synced FROM sync_queue WHERE record_id = 'deleted-ghost-order'`)[0]?.values?.[0]?.[0];
    expect(ghostSynced).toBe(1);
  });
});
