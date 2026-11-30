import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import type { Request, Response } from 'express';

// Ensure offline SQLite mode for deterministic end-to-end DB + RPC testing
process.env.OFFLINE_MODE = 'true';

import { initDatabase, getDb, deduplicateProductCategories } from '../lib/database';
import { upsertCloudCategoryReconcilingDuplicate } from '../lib/sync-engine';
import { requireRole } from '../middleware/auth';
import { createEmployeeSchema, createKitchenOrderSchema } from './schemas';
import {
  listProductCategories,
  createProductCategory,
  updateProductCategory,
  deleteProductCategory,
} from './product-categories.controller';
import {
  listWaiterActiveSessions,
  getWaiterMenu,
  createKitchenOrder,
  listKitchenOrders,
  startKitchenOrder,
  markKitchenOrderReady,
  deliverKitchenOrder,
  cancelKitchenOrder,
} from './kitchen-orders.controller';
import { endSession } from './sessions.controller';
import { subscribeTenantEvents } from '../lib/realtime';
import type { Role } from '../lib/types';

function mockRes() {
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    status: vi.fn((code: number) => {
      statusCode = code;
      return res;
    }),
    json: vi.fn((payload: any) => {
      body = payload;
      return res;
    }),
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  };
  return res as Response & { statusCode: number; body: any };
}

function makeReq(overrides: Partial<Request> & { user?: { id: string; email: string; role: Role; tenant_id: string } }): Request {
  return {
    params: {},
    query: {},
    body: {},
    headers: {},
    ...overrides,
  } as unknown as Request;
}

describe('Waiter & Kitchen Orders System (Migration 020)', () => {
  const tenantA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();

  const adminA = { id: crypto.randomUUID(), email: 'admin-a@cafe.test', role: 'admin' as Role, tenant_id: tenantA };
  const staffA = { id: crypto.randomUUID(), email: 'cashier-a@cafe.test', role: 'staff' as Role, tenant_id: tenantA };
  const waiterA1 = { id: crypto.randomUUID(), email: 'waiter1-a@cafe.test', role: 'waiter' as Role, tenant_id: tenantA };
  const waiterA2 = { id: crypto.randomUUID(), email: 'waiter2-a@cafe.test', role: 'waiter' as Role, tenant_id: tenantA };
  const kitchenA = { id: crypto.randomUUID(), email: 'chef-a@cafe.test', role: 'kitchen' as Role, tenant_id: tenantA };
  const waiterB = { id: crypto.randomUUID(), email: 'waiter-b@cafe.test', role: 'waiter' as Role, tenant_id: tenantB };
  const kitchenB = { id: crypto.randomUUID(), email: 'chef-b@cafe.test', role: 'kitchen' as Role, tenant_id: tenantB };

  let deviceAId: string;
  let roomAId: string;
  let sessionAId: string;
  let shiftAId: string;
  let burgerId: string;
  let pepsiId: string;
  let hiddenProdId: string;
  let foodCatId: string;

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    const db = getDb();
    // Clean test rows for clean isolation per test
    for (const tbl of [
      'session_orders',
      'kitchen_order_items',
      'kitchen_orders',
      'product_stock_logs',
      'session_audit_log',
      'invoices',
      'sessions',
      'shifts',
      'rooms',
      'devices',
      'products',
      'product_categories',
      'users',
    ]) {
      db.run(`DELETE FROM ${tbl}`);
    }

    const now = new Date().toISOString();
    // Seed users (also verifies SQLite CHECK constraint allows waiter & kitchen!)
    for (const u of [adminA, staffA, waiterA1, waiterA2, kitchenA, waiterB, kitchenB]) {
      db.run(
        `INSERT INTO users (id, email, full_name, role, tenant_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [u.id, u.email, u.email.split('@')[0], u.role, u.tenant_id, now, now]
      );
    }

    deviceAId = crypto.randomUUID();
    roomAId = crypto.randomUUID();
    sessionAId = crypto.randomUUID();
    shiftAId = crypto.randomUUID();
    foodCatId = crypto.randomUUID();
    burgerId = crypto.randomUUID();
    pepsiId = crypto.randomUUID();
    hiddenProdId = crypto.randomUUID();

    db.run(
      `INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id) VALUES (?, 'PS5-1', 'console', 'in_use', 60, 80, ?)`,
      [deviceAId, tenantA]
    );
    db.run(
      `INSERT INTO rooms (id, name, icon, device_id, tenant_id) VALUES (?, 'روم 1', 'sports_esports', ?, ?)`,
      [roomAId, deviceAId, tenantA]
    );
    db.run(
      `INSERT INTO shifts (id, user_id, tenant_id, opening_cash, total_revenue, total_expenses, status, started_at) VALUES (?, ?, ?, 100, 0, 0, 'active', ?)`,
      [shiftAId, staffA.id, tenantA, now]
    );
    // Session started 30 minutes ago
    const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, session_type, play_mode, created_by, tenant_id) VALUES (?, ?, ?, 'active', 'open', 'single', ?, ?)`,
      [sessionAId, deviceAId, thirtyMinAgo, staffA.id, tenantA]
    );

    db.run(
      `INSERT INTO product_categories (id, tenant_id, name, icon, color, sort_order, is_active) VALUES (?, ?, 'أكل', 'restaurant', '#FF7A00', 1, 1)`,
      [foodCatId, tenantA]
    );
    db.run(
      `INSERT INTO products (id, name, price, cost_price, stock, category_id, is_available, tenant_id) VALUES (?, 'برجر لحم', 80, 40, 10, ?, 1, ?)`,
      [burgerId, foodCatId, tenantA]
    );
    db.run(
      `INSERT INTO products (id, name, price, cost_price, stock, category_id, is_available, tenant_id) VALUES (?, 'بيبسي كانز', 20, 10, 2, ?, 1, ?)`,
      [pepsiId, foodCatId, tenantA]
    );
    db.run(
      `INSERT INTO products (id, name, price, cost_price, stock, category_id, is_available, tenant_id) VALUES (?, 'صنف مخفي', 50, 20, 5, ?, 0, ?)`,
      [hiddenProdId, foodCatId, tenantA]
    );
  });

  describe('1. Roles & Authorization Guards', () => {
    it('accepts admin, staff, waiter, kitchen in employee schema and rejects invalid roles', () => {
      for (const role of ['admin', 'staff', 'waiter', 'kitchen']) {
        expect(
          createEmployeeSchema.safeParse({ email: 'a@b.com', password: 'password1', role }).success
        ).toBe(true);
      }
      expect(
        createEmployeeSchema.safeParse({ email: 'a@b.com', password: 'password1', role: 'superadmin' }).success
      ).toBe(false);
    });

    it('blocks waiter and kitchen from staff/admin routes via requireRole', () => {
      const guard = requireRole('admin', 'staff');

      for (const user of [waiterA1, kitchenA]) {
        const next = vi.fn();
        guard(makeReq({ user }), mockRes(), next);
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }));
      }

      for (const user of [adminA, staffA]) {
        const next = vi.fn();
        guard(makeReq({ user }), mockRes(), next);
        expect(next).toHaveBeenCalledWith();
      }
    });

    it('validates kitchen order payload bounds', () => {
      expect(createKitchenOrderSchema.safeParse({ session_id: sessionAId, items: [] }).success).toBe(false);
      expect(
        createKitchenOrderSchema.safeParse({
          session_id: sessionAId,
          items: [{ product_id: burgerId, quantity: 100 }],
        }).success
      ).toBe(false);
      expect(
        createKitchenOrderSchema.safeParse({
          session_id: sessionAId,
          items: [{ product_id: burgerId, quantity: 2, notes: 'بدون بصل' }],
        }).success
      ).toBe(true);
    });
  });

  describe('2. Dynamic Product Categories', () => {
    it('allows admin to create, update, prevent duplicates, and delete categories without deleting products', async () => {
      const createRes = mockRes();
      await createProductCategory(
        makeReq({ user: adminA, body: { name: 'شيشة', icon: 'local_bar', color: '#8B5CF6' } }),
        createRes
      );
      expect(createRes.statusCode).toBe(201);
      const newCatId = createRes.body.data.id;

      // Duplicate name rejected (case-insensitive)
      await expect(
        createProductCategory(makeReq({ user: adminA, body: { name: 'شيشة' } }), mockRes())
      ).rejects.toMatchObject({ status: 409 });

      // Update category
      const updRes = mockRes();
      await updateProductCategory(
        makeReq({ user: adminA, params: { id: newCatId }, body: { name: 'شيشة فاخرة' } }),
        updRes
      );
      expect(updRes.body.data.name).toBe('شيشة فاخرة');

      // Delete foodCatId -> products remain with category_id = null
      const delRes = mockRes();
      await deleteProductCategory(makeReq({ user: adminA, params: { id: foodCatId } }), delRes);
      expect(delRes.body.success).toBe(true);

      const db = getDb();
      const prodCheck = db.exec(`SELECT id, category_id FROM products WHERE id = '${burgerId}'`);
      expect(prodCheck[0].values[0][0]).toBe(burgerId);
      expect(prodCheck[0].values[0][1]).toBeNull();
    });

    it('auto-seeds default categories (أكل / مشروبات / بار) for a tenant with no categories', async () => {
      const listRes = mockRes();
      await listProductCategories(makeReq({ user: waiterB }), listRes);
      const names = listRes.body.data.map((c: any) => c.name);
      expect(names).toEqual(['أكل', 'مشروبات', 'بار']);
    });
  });

  describe('3. Waiter Views & Menu Security', () => {
    it('lists active sessions with resolved room label and excludes cost_price & hidden items from waiter menu', async () => {
      const sessRes = mockRes();
      await listWaiterActiveSessions(makeReq({ user: waiterA1 }), sessRes);
      expect(sessRes.body.data).toHaveLength(1);
      expect(sessRes.body.data[0].location_label).toBe('روم 1');
      expect(sessRes.body.data[0].location_type).toBe('room');

      const menuRes = mockRes();
      await getWaiterMenu(makeReq({ user: waiterA1 }), menuRes);
      const menuProds = menuRes.body.data.products;
      expect(menuProds).toHaveLength(2); // hiddenProdId excluded
      expect(menuProds.every((p: any) => !('cost_price' in p))).toBe(true);
    });
  });

  describe('4. Atomic Order Creation, Rollback, Idempotency & Price Snapshotting', () => {
    it('creates sequential orders, decrements stock atomically, emits realtime event, and handles idempotent retry', async () => {
      const events: string[] = [];
      const unsub = subscribeTenantEvents(tenantA, (e) => events.push(e.type));

      const reqKey = crypto.randomUUID();
      const res1 = mockRes();
      await createKitchenOrder(
        makeReq({
          user: waiterA1,
          body: {
            session_id: sessionAId,
            items: [
              { product_id: burgerId, quantity: 2, notes: 'بدون بصل' },
              { product_id: pepsiId, quantity: 1 },
            ],
            notes: 'استعجال',
            client_request_id: reqKey,
          },
        }),
        res1
      );
      unsub();

      expect(res1.statusCode).toBe(201);
      expect(res1.body.data.order_number).toBe(1);
      expect(res1.body.data.total_amount).toBe(180);
      expect(res1.body.data.location_label).toBe('روم 1');
      expect(res1.body.data.items).toHaveLength(2);
      expect(events).toEqual(['order.created']);

      // Verify stock decremented
      const db = getDb();
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(8);
      expect(db.exec(`SELECT stock FROM products WHERE id = '${pepsiId}'`)[0].values[0][0]).toBe(1);

      // Idempotent duplicate request -> returns same order, NO extra stock decrement!
      const resDup = mockRes();
      await createKitchenOrder(
        makeReq({
          user: waiterA1,
          body: {
            session_id: sessionAId,
            items: [{ product_id: burgerId, quantity: 2 }],
            client_request_id: reqKey,
          },
        }),
        resDup
      );
      expect(resDup.statusCode).toBe(200);
      expect(resDup.body.data.id).toBe(res1.body.data.id);
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(8);
    });

    it('rolls back ENTIRE order if any single item has insufficient stock', async () => {
      const db = getDb();
      await expect(
        createKitchenOrder(
          makeReq({
            user: waiterA1,
            body: {
              session_id: sessionAId,
              items: [
                { product_id: burgerId, quantity: 3 }, // enough stock (10)
                { product_id: pepsiId, quantity: 5 },  // only 2 in stock -> MUST ROLLBACK BOTH!
              ],
            },
          }),
          mockRes()
        )
      ).rejects.toMatchObject({ status: 400, code: 'INSUFFICIENT_STOCK' });

      // Burger stock must still be untouched (10)!
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(10);
      expect(db.exec(`SELECT COUNT(*) FROM kitchen_orders`)[0].values[0][0]).toBe(0);
    });
  });

  describe('5. Kitchen Lifecycle, Delivery Billing, Session End Guard & Cancellation', () => {
    it('runs full flow: pending -> preparing -> ready -> delivered -> billed to invoice with snapshot price', async () => {
      const db = getDb();

      // 1. Waiter places order (2 burgers @ 80 = 160)
      const createRes = mockRes();
      await createKitchenOrder(
        makeReq({
          user: waiterA1,
          body: { session_id: sessionAId, items: [{ product_id: burgerId, quantity: 2 }] },
        }),
        createRes
      );
      const orderId = createRes.body.data.id;

      // Admin raises burger price to 120 AFTER order placed -> snapshot 80 must be preserved!
      db.run(`UPDATE products SET price = 120 WHERE id = ?`, [burgerId]);

      // 2. While order is pending, session_orders is EMPTY and endSession is BLOCKED with 409
      expect(db.exec(`SELECT COUNT(*) FROM session_orders WHERE session_id = '${sessionAId}'`)[0].values[0][0]).toBe(0);
      await expect(
        endSession(makeReq({ user: staffA, params: { id: sessionAId }, body: { mark_paid: true } }), mockRes())
      ).rejects.toMatchObject({ status: 409, code: 'KITCHEN_ORDERS_PENDING' });

      // Waiter cannot deliver before kitchen marks it ready
      await expect(
        deliverKitchenOrder(makeReq({ user: waiterA1, params: { id: orderId } }), mockRes())
      ).rejects.toMatchObject({ status: 409, code: 'INVALID_ORDER_STATE' });

      // 3. Kitchen starts preparing
      const startRes = mockRes();
      await startKitchenOrder(makeReq({ user: kitchenA, params: { id: orderId } }), startRes);
      expect(startRes.body.data.status).toBe('preparing');

      // Duplicate start attempt -> 409 conflict
      await expect(
        startKitchenOrder(makeReq({ user: kitchenA, params: { id: orderId } }), mockRes())
      ).rejects.toMatchObject({ status: 409, code: 'INVALID_ORDER_STATE' });

      // 4. Kitchen marks ready
      const readyRes = mockRes();
      await markKitchenOrderReady(makeReq({ user: kitchenA, params: { id: orderId } }), readyRes);
      expect(readyRes.body.data.status).toBe('ready');

      // 5. Waiter marks delivered -> added to session_orders WITHOUT extra stock decrement
      const deliverRes = mockRes();
      await deliverKitchenOrder(makeReq({ user: waiterA1, params: { id: orderId } }), deliverRes);
      expect(deliverRes.body.data.status).toBe('delivered');

      // Stock still 8 (not 6!)
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(8);

      // session_orders now has the line at snapshot price 80 * 2 = 160
      const soRows = db.exec(`SELECT quantity, unit_price, total_price, kitchen_order_item_id FROM session_orders WHERE session_id = '${sessionAId}'`);
      expect(soRows[0].values).toHaveLength(1);
      expect(soRows[0].values[0][0]).toBe(2);
      expect(soRows[0].values[0][1]).toBe(80);
      expect(soRows[0].values[0][2]).toBe(160);
      expect(soRows[0].values[0][3]).toBeTruthy();

      // Double delivery rejected
      await expect(
        deliverKitchenOrder(makeReq({ user: waiterA1, params: { id: orderId } }), mockRes())
      ).rejects.toMatchObject({ status: 409, code: 'INVALID_ORDER_STATE' });

      // 6. Now endSession SUCCEEDS and invoice includes cafe_cost = 160!
      const endRes = mockRes();
      await endSession(makeReq({ user: staffA, params: { id: sessionAId }, body: { mark_paid: true } }), endRes);
      expect(endRes.body.billing.cafe_cost).toBe(160);
      expect(endRes.body.invoice.amount).toBeGreaterThanOrEqual(160);
    });

    it('enforces granular cancellation permissions and restores stock atomically', async () => {
      const db = getDb();
      const createRes = mockRes();
      await createKitchenOrder(
        makeReq({
          user: waiterA1,
          body: { session_id: sessionAId, items: [{ product_id: burgerId, quantity: 3 }] },
        }),
        createRes
      );
      const orderId = createRes.body.data.id;
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(7);

      // Another waiter CANNOT cancel waiterA1's pending order
      await expect(
        cancelKitchenOrder(makeReq({ user: waiterA2, params: { id: orderId }, body: {} }), mockRes())
      ).rejects.toMatchObject({ status: 403 });

      // Kitchen CANNOT cancel without a reason
      await expect(
        cancelKitchenOrder(makeReq({ user: kitchenA, params: { id: orderId }, body: { reason: '' } }), mockRes())
      ).rejects.toMatchObject({ status: 400 });

      // Move to preparing -> waiterA1 can no longer cancel
      await startKitchenOrder(makeReq({ user: kitchenA, params: { id: orderId } }), mockRes());
      await expect(
        cancelKitchenOrder(makeReq({ user: waiterA1, params: { id: orderId }, body: {} }), mockRes())
      ).rejects.toMatchObject({ status: 403 });

      // Kitchen cancels with reason -> stock restored to 10!
      const cancelRes = mockRes();
      await cancelKitchenOrder(
        makeReq({ user: kitchenA, params: { id: orderId }, body: { reason: 'نفد اللحم' } }),
        cancelRes
      );
      expect(cancelRes.body.data.status).toBe('cancelled');
      expect(cancelRes.body.data.cancel_reason).toBe('نفد اللحم');
      expect(db.exec(`SELECT stock FROM products WHERE id = '${burgerId}'`)[0].values[0][0]).toBe(10);
    });

    it('strictly isolates kitchen orders across tenants', async () => {
      const createRes = mockRes();
      await createKitchenOrder(
        makeReq({
          user: waiterA1,
          body: { session_id: sessionAId, items: [{ product_id: burgerId, quantity: 1 }] },
        }),
        createRes
      );
      const orderId = createRes.body.data.id;

      // Tenant B kitchen sees 0 orders and cannot mutate Tenant A's order
      const listB = mockRes();
      await listKitchenOrders(makeReq({ user: kitchenB }), listB);
      expect(listB.body.data).toHaveLength(0);

      await expect(
        startKitchenOrder(makeReq({ user: kitchenB, params: { id: orderId } }), mockRes())
      ).rejects.toMatchObject({ status: 404 });

      await expect(
        cancelKitchenOrder(makeReq({ user: kitchenB, params: { id: orderId }, body: { reason: 'x' } }), mockRes())
      ).rejects.toMatchObject({ status: 404 });
    });

    it('reconciles duplicate offline/cloud product categories without losing linked products', () => {
      const db = getDb();
      const localCatId = crypto.randomUUID();
      const cloudCatId = crypto.randomUUID();
      const prodId = crypto.randomUUID();

      // Simulate offline client seeding 'حلويات' locally before cloud pull
      db.run(
        `INSERT INTO product_categories (id, tenant_id, name, icon, color, sort_order, is_active, synced)
         VALUES (?, ?, 'حلويات', 'cake', '#EC4899', 4, 1, 0)`,
        [localCatId, tenantA]
      );
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, synced) VALUES ('product_categories', ?, 'INSERT', 0)`,
        [localCatId]
      );
      db.run(
        `INSERT INTO products (id, name, price, stock, category_id, is_available, tenant_id, synced)
         VALUES (?, 'تشيز كيك', 55, 10, ?, 1, ?, 0)`,
        [prodId, localCatId, tenantA]
      );

      // Unique index must block direct duplicate insert under a second UUID
      expect(() => {
        db.run(
          `INSERT INTO product_categories (id, tenant_id, name, icon, color, sort_order, is_active, synced)
           VALUES (?, ?, ' حلويات ', 'cake', '#EC4899', 4, 1, 1)`,
          [cloudCatId, tenantA]
        );
      }).toThrow();

      // Cloud sync pull reconciles localCatId -> cloudCatId cleanly
      upsertCloudCategoryReconcilingDuplicate(db, tenantA, {
        id: cloudCatId,
        name: 'حلويات',
        icon: 'cake',
        color: '#EC4899',
        sort_order: 4,
        is_active: true,
      });

      const cats = db.exec(`SELECT id, synced FROM product_categories WHERE tenant_id = '${tenantA}' AND name = 'حلويات'`)[0]?.values ?? [];
      expect(cats).toHaveLength(1);
      expect(cats[0][0]).toBe(cloudCatId);
      expect(cats[0][1]).toBe(1);

      // Product now points to cloudCatId and stale sync_queue row is purged
      const prodCat = db.exec(`SELECT category_id FROM products WHERE id = '${prodId}'`)[0]?.values[0][0];
      expect(prodCat).toBe(cloudCatId);
      const staleQueue = db.exec(`SELECT COUNT(*) FROM sync_queue WHERE table_name = 'product_categories' AND record_id = '${localCatId}'`)[0]?.values[0][0];
      expect(staleQueue).toBe(0);

      // Running deduplicateProductCategories on an already-clean DB is a safe no-op
      expect(deduplicateProductCategories(db)).toBe(0);
    });
  });
});
