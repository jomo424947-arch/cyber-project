import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { initDatabase, getDb, setSuppressSave, isSaveSuppressed, withSqliteTransaction } from './database';
import { 
  localDb, 
  incrementShiftRevenueAtomic, 
  incrementShiftExpensesAtomic, 
  adjustProductStockAtomic, 
  decrementProductStockAtomic,
  getSyncQueueHealth,
  resetSyncQueueHealth
} from './local-db';
import { isLocalRecordPendingSync } from './sync-engine';

describe('Data Integrity & Concurrency Operations', () => {
  const testTenantId = 'tenant-test-123';
  const testUserId = 'user-test-123';

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    resetSyncQueueHealth();
    const db = getDb();
    db.run(`DELETE FROM sync_queue;`);
    db.run(`DELETE FROM shift_expenses;`);
    db.run(`DELETE FROM shifts;`);
    db.run(`DELETE FROM products;`);
    db.run(`DELETE FROM devices;`);
  });

  describe('1. Atomic Shift Financial Metrics (No Race Conditions)', () => {
    it('atomically increments shift total_revenue under concurrent updates', async () => {
      const db = getDb();
      const shiftId = 'shift-atomic-rev-1';

      // Insert base shift with 0 total_revenue
      db.run(
        `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status)
         VALUES (?, ?, ?, datetime('now'), 100, 0, 0, 'active')`,
        [shiftId, testUserId, testTenantId]
      );

      // Simulate 10 concurrent session completions each contributing 25.50
      const increments = Array.from({ length: 10 }, () => 25.50);
      await Promise.all(
        increments.map(amount =>
          localDb.rpc('increment_shift_revenue', {
            p_shift_id: shiftId,
            p_tenant_id: testTenantId,
            p_amount: amount,
          })
        )
      );

      const res = db.exec(`SELECT total_revenue FROM shifts WHERE id = '${shiftId}'`);
      const finalRev = Number(res[0]?.values[0]?.[0] || 0);

      // 10 * 25.50 = 255.00 exact without losing any update
      expect(finalRev).toBe(255.00);
    });

    it('atomically increments shift total_expenses under concurrent additions', async () => {
      const db = getDb();
      const shiftId = 'shift-atomic-exp-1';

      // Insert base shift
      db.run(
        `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status)
         VALUES (?, ?, ?, datetime('now'), 100, 0, 0, 'active')`,
        [shiftId, testUserId, testTenantId]
      );

      // Simulate 5 concurrent expense additions of 15.25
      const increments = Array.from({ length: 5 }, () => 15.25);
      await Promise.all(
        increments.map(amount =>
          localDb.rpc('increment_shift_expenses', {
            p_shift_id: shiftId,
            p_tenant_id: testTenantId,
            p_amount: amount,
          })
        )
      );

      const res = db.exec(`SELECT total_expenses FROM shifts WHERE id = '${shiftId}'`);
      const finalExpenses = Number(res[0]?.values[0]?.[0] || 0);

      // 5 * 15.25 = 76.25 exact
      expect(finalExpenses).toBe(76.25);
    });

    it('guards against negative total_revenue / total_expenses below zero', () => {
      const shiftId = 'shift-guard-neg';
      const db = getDb();
      db.run(
        `INSERT INTO shifts (id, user_id, tenant_id, started_at, opening_cash, total_revenue, total_expenses, status)
         VALUES (?, ?, ?, datetime('now'), 100, 10, 5, 'active')`,
        [shiftId, testUserId, testTenantId]
      );

      // Decrement more than current balance
      incrementShiftRevenueAtomic(shiftId, testTenantId, -50);
      incrementShiftExpensesAtomic(shiftId, testTenantId, -50);

      const res = db.exec(`SELECT total_revenue, total_expenses FROM shifts WHERE id = '${shiftId}'`);
      const rev = Number(res[0]?.values[0]?.[0] || 0);
      const exp = Number(res[0]?.values[0]?.[1] || 0);

      expect(rev).toBe(0);
      expect(exp).toBe(0);
    });
  });

  describe('2. Comprehensive sync_queue Recording on Bulk & Non-ID WHERE Updates/Deletes', () => {
    it('captures ALL affected records in sync_queue when UPDATE uses a non-id WHERE clause (e.g. status filter)', async () => {
      const db = getDb();
      // Insert 3 devices with status 'available'
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('dev-1', 'PC 1', 'pc', 'available', '${testTenantId}')`);
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('dev-2', 'PC 2', 'pc', 'available', '${testTenantId}')`);
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('dev-3', 'PC 3', 'pc', 'in_use', '${testTenantId}')`);

      db.run(`DELETE FROM sync_queue`);

      // Update with WHERE status = 'available' (no col === 'id')
      const { error } = await localDb
        .from('devices')
        .update({ status: 'offline' })
        .eq('status', 'available')
        .eq('tenant_id', testTenantId);

      expect(error).toBeNull();

      // Check sync_queue — both dev-1 and dev-2 MUST be queued!
      const qRes = db.exec(`SELECT record_id, operation FROM sync_queue WHERE table_name = 'devices'`);
      const rows = qRes[0]?.values || [];
      const queuedIds = rows.map((r: any[]) => r[0]);

      expect(queuedIds).toContain('dev-1');
      expect(queuedIds).toContain('dev-2');
      expect(queuedIds).not.toContain('dev-3');
      expect(queuedIds.length).toBe(2);
    });

    it('captures ALL affected records in sync_queue when DELETE uses a non-id WHERE clause', async () => {
      const db = getDb();
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('del-1', 'PC 1', 'pc', 'offline', '${testTenantId}')`);
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('del-2', 'PC 2', 'pc', 'offline', '${testTenantId}')`);
      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('del-3', 'PC 3', 'pc', 'available', '${testTenantId}')`);

      db.run(`DELETE FROM sync_queue`);

      const { error } = await localDb
        .from('devices')
        .delete()
        .eq('status', 'offline')
        .eq('tenant_id', testTenantId);

      expect(error).toBeNull();

      const qRes = db.exec(`SELECT record_id, operation FROM sync_queue WHERE table_name = 'devices'`);
      const rows = qRes[0]?.values || [];
      const queuedIds = rows.map((r: any[]) => r[0]);

      expect(queuedIds).toContain('del-1');
      expect(queuedIds).toContain('del-2');
      expect(queuedIds).not.toContain('del-3');
      expect(queuedIds.length).toBe(2);
    });
  });

  describe('3. Sync Queue Health Monitoring & Error Handling', () => {
    it('initial health state is healthy', () => {
      const health = getSyncQueueHealth();
      expect(health.hasUnrecordedSync).toBe(false);
      expect(health.unrecordedCount).toBe(0);
      expect(health.lastError).toBeNull();
    });

    it('resets sync queue health state properly', () => {
      resetSyncQueueHealth();
      const health = getSyncQueueHealth();
      expect(health.hasUnrecordedSync).toBe(false);
      expect(health.unrecordedCount).toBe(0);
    });
  });

  describe('4. Atomic Stock Adjustment on Void / Restock', () => {
    it('atomically restores stock on order void without race conditions', () => {
      const db = getDb();
      const productId = 'prod-stock-test-1';
      db.run(`INSERT INTO products (id, name, price, stock, tenant_id) VALUES (?, 'Snack', 15, 10, ?)`, [productId, testTenantId]);

      // Decrement 3 (sale)
      const afterSale = decrementProductStockAtomic(productId, testTenantId, 3);
      expect(afterSale?.stock).toBe(7);

      // Restore 3 (void order)
      const afterVoid = adjustProductStockAtomic(productId, testTenantId, 3);
      expect(afterVoid?.stock).toBe(10);
    });

    it('rejects decrement if stock is insufficient', () => {
      const db = getDb();
      const productId = 'prod-stock-test-2';
      db.run(`INSERT INTO products (id, name, price, stock, tenant_id) VALUES (?, 'Drink', 20, 2, ?)`, [productId, testTenantId]);

      const result = decrementProductStockAtomic(productId, testTenantId, 5);
      expect(result).toBeNull();

      const res = db.exec(`SELECT stock FROM products WHERE id = '${productId}'`);
      expect(res[0]?.values[0]?.[0]).toBe(2);
    });

    it('sets synced = 0, enqueues to sync_queue, and protects local stock from cloud overwrite on stock changes', () => {
      const db = getDb();
      const productId = 'prod-stock-sync-guard';
      // Insert product with synced = 1 (already synced)
      db.run(`INSERT INTO products (id, name, price, stock, tenant_id, synced) VALUES (?, 'Cola', 12, 20, ?, 1)`, [productId, testTenantId]);

      // Initially, it is not pending sync
      expect(isLocalRecordPendingSync('products', productId)).toBe(false);

      // Sale of 2 cans
      const updated = decrementProductStockAtomic(productId, testTenantId, 2);
      expect(updated?.stock).toBe(18);

      // 1. Must have set synced = 0 on products table
      const pRes = db.exec(`SELECT synced, stock FROM products WHERE id = '${productId}'`);
      expect(pRes[0]?.values[0]?.[0]).toBe(0);
      expect(pRes[0]?.values[0]?.[1]).toBe(18);

      // 2. Must have enqueued an UPDATE operation to sync_queue
      const qRes = db.exec(`SELECT record_id, operation, payload FROM sync_queue WHERE table_name = 'products' AND record_id = '${productId}'`);
      expect(qRes[0]?.values?.length).toBe(1);
      expect(qRes[0]?.values[0]?.[1]).toBe('UPDATE');
      const payload = JSON.parse(qRes[0]?.values[0]?.[2] as string);
      expect(payload.stock).toBe(18);

      // 3. isLocalRecordPendingSync must be true so pullFromCloud NEVER overwrites it
      expect(isLocalRecordPendingSync('products', productId)).toBe(true);
    });
  });

  describe('5. Phase 4 — Batch Joins & SQL Identifier Sanitization', () => {
    it('resolves nested joins (invoices -> session -> device & customer) via batch IN queries', async () => {
      const db = getDb();
      db.run(`DELETE FROM invoices;`);
      db.run(`DELETE FROM sessions;`);
      db.run(`DELETE FROM customers;`);

      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('bj-dev-1', 'PS5 Alpha', 'console', 'available', ?)`, [testTenantId]);
      db.run(`INSERT INTO customers (id, username, name, tenant_id) VALUES ('bj-cust-1', 'ali_gamer', 'Ali', ?)`, [testTenantId]);
      db.run(`INSERT INTO sessions (id, device_id, customer_id, status, tenant_id) VALUES ('bj-sess-1', 'bj-dev-1', 'bj-cust-1', 'ended', ?)`, [testTenantId]);
      db.run(`INSERT INTO invoices (id, session_id, amount, paid, tenant_id) VALUES ('bj-inv-1', 'bj-sess-1', 120, 1, ?)`, [testTenantId]);

      const { data, error } = await localDb
        .from('invoices')
        .select('id, amount, session:sessions(id, device:devices(id, name), customer:customers(id, name))')
        .eq('tenant_id', testTenantId);

      expect(error).toBeNull();
      expect(data).toHaveLength(1);
      expect(data[0].id).toBe('bj-inv-1');
      expect(data[0].session).toBeTruthy();
      expect(data[0].session.device).toEqual({ id: 'bj-dev-1', name: 'PS5 Alpha' });
      expect(data[0].session.customer).toEqual({ id: 'bj-cust-1', name: 'Ali' });
    });

    it('rejects malicious SQL identifiers in column filters and .or() expressions', async () => {
      const { error: badEqErr } = await localDb
        .from('devices')
        .select('*')
        .eq('name"; DROP TABLE devices; --', 'x');
      expect(badEqErr).toBeTruthy();

      const { error: badOrErr } = await localDb
        .from('devices')
        .select('*')
        .or('name"; DROP TABLE devices;--.eq.foo');
      expect(badOrErr).toBeTruthy();
    });
  });

  describe('6. Synced Flag Guard & Serialized SQLite Transactions', () => {
    it('automatically resets synced = 0 on localDb.update so cloud pulls cannot overwrite unpushed mutations', async () => {
      const db = getDb();
      db.run(`DELETE FROM sessions;`);
      db.run(`DELETE FROM sync_queue;`);

      const sessionId = 'sess-synced-guard-1';
      db.run(
        `INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id, synced)
         VALUES (?, 'dev-guard-1', datetime('now', '-10 minutes'), 'active', 'single', 'open', ?, 1)`,
        [sessionId, testTenantId]
      );

      expect(isLocalRecordPendingSync('sessions', sessionId)).toBe(false);

      const { error } = await localDb
        .from('sessions')
        .update({ play_mode: 'multiplayer' })
        .eq('id', sessionId)
        .eq('tenant_id', testTenantId);
      expect(error).toBeNull();

      // Verify synced column flipped to 0
      const res = db.exec(`SELECT play_mode, synced FROM sessions WHERE id = '${sessionId}'`);
      expect(res[0]?.values[0]?.[0]).toBe('multiplayer');
      expect(res[0]?.values[0]?.[1]).toBe(0);

      // Even if sync_queue loses or quarantines the entry, synced=0 still protects local state
      db.run(`DELETE FROM sync_queue`);
      expect(isLocalRecordPendingSync('sessions', sessionId)).toBe(true);
    });

    it('reference-counts setSuppressSave so nested suppressors never release prematurely', () => {
      expect(isSaveSuppressed()).toBe(false);
      setSuppressSave(true);
      setSuppressSave(true);
      expect(isSaveSuppressed()).toBe(true);

      setSuppressSave(false);
      expect(isSaveSuppressed()).toBe(true);

      setSuppressSave(false);
      expect(isSaveSuppressed()).toBe(false);

      // Extra release clamps cleanly at 0
      setSuppressSave(false);
      expect(isSaveSuppressed()).toBe(false);
    });

    it('serializes concurrent withSqliteTransaction calls and recovers cleanly after a rollback', async () => {
      const db = getDb();
      const trace: string[] = [];

      const tx1 = withSqliteTransaction(async () => {
        trace.push('tx1:start');
        db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('tx-dev-rollback', 'Will Rollback', 'pc', 'available', '${testTenantId}')`);
        await new Promise((r) => setTimeout(r, 25));
        trace.push('tx1:throw');
        throw new Error('forced rollback');
      });

      const tx2 = withSqliteTransaction(async () => {
        trace.push('tx2:start');
        db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('tx-dev-commit', 'Will Commit', 'pc', 'available', '${testTenantId}')`);
        await new Promise((r) => setTimeout(r, 10));
        trace.push('tx2:end');
        return 'ok';
      });

      const [r1, r2] = await Promise.allSettled([tx1, tx2]);

      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('fulfilled');
      expect(trace).toEqual(['tx1:start', 'tx1:throw', 'tx2:start', 'tx2:end']);
      expect(isSaveSuppressed()).toBe(false);

      const rolledBack = db.exec(`SELECT count(*) FROM devices WHERE id = 'tx-dev-rollback'`);
      expect(rolledBack[0].values[0][0]).toBe(0);

      const committed = db.exec(`SELECT count(*) FROM devices WHERE id = 'tx-dev-commit'`);
      expect(committed[0].values[0][0]).toBe(1);
    });

    it('serializes kitchen order RPC alongside an active withSqliteTransaction without nested-BEGIN errors', async () => {
      const db = getDb();
      db.run(`DELETE FROM kitchen_order_items;`);
      db.run(`DELETE FROM kitchen_orders;`);
      db.run(`DELETE FROM sessions;`);
      db.run(`DELETE FROM products;`);
      db.run(`DELETE FROM devices;`);

      db.run(`INSERT INTO devices (id, name, type, status, tenant_id) VALUES ('dev-ko-tx', 'PC KO', 'pc', 'in_use', ?)`, [testTenantId]);
      db.run(
        `INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
         VALUES ('sess-ko-tx', 'dev-ko-tx', datetime('now', '-5 minutes'), 'active', 'single', 'open', ?)`,
        [testTenantId]
      );
      db.run(
        `INSERT INTO products (id, name, price, stock, is_available, tenant_id)
         VALUES ('prod-ko-tx', 'Tea', 10, 5, 1, ?)`,
        [testTenantId]
      );

      // Run a slow async SQLite transaction concurrently with create_kitchen_order RPC
      const slowTx = withSqliteTransaction(async () => {
        await new Promise((r) => setTimeout(r, 25));
        db.run(`UPDATE devices SET name = 'PC KO Updated' WHERE id = 'dev-ko-tx'`);
        return 'tx-done';
      });

      const kitchenRpc = localDb.rpc('create_kitchen_order', {
        p_tenant_id: testTenantId,
        p_session_id: 'sess-ko-tx',
        p_user_id: testUserId,
        p_business_date: '2026-12-07',
        p_location_label: 'PC KO',
        p_items: [{ product_id: 'prod-ko-tx', quantity: 2 }],
      });

      const [txRes, rpcRes] = await Promise.all([slowTx, kitchenRpc]);
      expect(txRes).toBe('tx-done');
      expect(rpcRes.error).toBeNull();
      expect(rpcRes.data?.order?.id).toBeTruthy();
      expect(isSaveSuppressed()).toBe(false);

      const stockRes = db.exec(`SELECT stock FROM products WHERE id = 'prod-ko-tx'`);
      expect(stockRes[0].values[0][0]).toBe(3);
    });
  });
});
