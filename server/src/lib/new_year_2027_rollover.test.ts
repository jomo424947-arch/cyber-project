import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import { initDatabase, getDb } from './database';
import { localDb } from './local-db';
import { calculateSessionCost } from './billing';
import { getMonthBoundaries } from '../controllers/monthly-closings.controller';
import { getBusinessDate } from '../controllers/kitchen-orders.controller';
import {
  generateEd25519KeyPair,
  signCompactOfflineLicense,
  evaluateLocalOfflineLicense,
} from './license-service';
import { DEFAULT_LICENSING_CONFIG } from './settings-service';

describe('2026 -> 2027 New Year Rollover (Africa/Cairo UTC+2) Safeguards', () => {
  const tenantId = 'tenant-ny-2027';
  const productId = 'prod-ny-2027';
  const deviceId = 'dev-ny-2027';
  const sessionId = 'sess-ny-2027';

  beforeAll(async () => {
    await initDatabase();
  });

  beforeEach(() => {
    const db = getDb();
    db.run('DELETE FROM standalone_orders WHERE tenant_id = ?', [tenantId]);
    db.run('DELETE FROM kitchen_order_items WHERE tenant_id = ?', [tenantId]);
    db.run('DELETE FROM kitchen_orders WHERE tenant_id = ?', [tenantId]);
    db.run('DELETE FROM sessions WHERE tenant_id = ?', [tenantId]);
    db.run('DELETE FROM products WHERE tenant_id = ?', [tenantId]);
    db.run('DELETE FROM devices WHERE tenant_id = ?', [tenantId]);

    db.run(
      `INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
       VALUES (?, 'PC-NY', 'pc', 'in_use', 40, 60, ?)`,
      [deviceId, tenantId]
    );
    db.run(
      `INSERT INTO products (id, name, price, stock, tenant_id)
       VALUES (?, 'Coffee', 25, 100, ?)`,
      [productId, tenantId]
    );
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, tenant_id)
       VALUES (?, ?, '2026-12-31T21:30:00.000Z', 'active', ?)`,
      [sessionId, deviceId, tenantId]
    );
  });

  it('computes exact Egypt UTC+2 month boundaries across Dec 2026 -> Jan 2027', () => {
    const dec2026 = getMonthBoundaries(2026, 12, 'Africa/Cairo');
    const jan2027 = getMonthBoundaries(2027, 1, 'Africa/Cairo');

    expect(dec2026.startIso).toBe('2026-11-30T22:00:00.000Z');
    expect(dec2026.endIso).toBe('2026-12-31T22:00:00.000Z');
    expect(jan2027.startIso).toBe('2026-12-31T22:00:00.000Z');
    expect(jan2027.endIso).toBe('2027-01-31T22:00:00.000Z');
  });

  it('flips business_date from 2026-12-31 to 2027-01-01 at Egypt midnight (22:00 UTC)', () => {
    expect(getBusinessDate(new Date('2026-12-31T21:59:59.000Z'), 'Africa/Cairo')).toBe('2026-12-31');
    expect(getBusinessDate(new Date('2026-12-31T22:00:00.000Z'), 'Africa/Cairo')).toBe('2027-01-01');
    expect(getBusinessDate(new Date('2026-12-31T23:30:00.000Z'), 'Africa/Cairo')).toBe('2027-01-01');
    expect(getBusinessDate(new Date('2027-01-01T00:00:00.000Z'), 'Africa/Cairo')).toBe('2027-01-01');
  });

  it('bills a session spanning 2026-12-31 23:30 Cairo -> 2027-01-01 01:00 Cairo accurately', () => {
    const res = calculateSessionCost({
      startedAt: '2026-12-31T21:30:00.000Z', // 2026-12-31 23:30 Cairo
      endedAt: '2026-12-31T23:00:00.000Z',   // 2027-01-01 01:00 Cairo (90 mins)
      deviceHourlyRate: 40,
      sessionType: 'open',
    });
    expect(res.rawMinutes).toBe(90);
    expect(res.billedMinutes).toBe(90);
    expect(res.totalCost).toBe(60);
  });

  it('stores ISO-8601 timestamps on standalone_orders and matches both ISO and legacy space-separated rows in Jan 2027 (00:00-02:00 Cairo)', async () => {
    const db = getDb();
    const jan2027 = getMonthBoundaries(2027, 1, 'Africa/Cairo');
    const dec2026 = getMonthBoundaries(2026, 12, 'Africa/Cairo');

    // 1. Insert via localDb without explicit created_at -> must get canonical ISO-8601 with 'T' and 'Z'
    const ins = await localDb
      .from('standalone_orders')
      .insert({
        tenant_id: tenantId,
        product_id: productId,
        quantity: 1,
        unit_price: 25,
        total_price: 25,
        payment_method: 'cash',
      })
      .select('*')
      .single();

    expect(ins.error).toBeNull();
    expect(ins.data.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    // 2. Insert a legacy space-separated row at 00:30 Cairo Jan 1, 2027 (= 2026-12-31 22:30:00 UTC)
    //    and a canonical ISO row at 00:45 Cairo Jan 1, 2027 (= 2026-12-31T22:45:00.000Z)
    const legacyId = crypto.randomUUID();
    const isoId = crypto.randomUUID();
    const decLateId = crypto.randomUUID();

    db.run(
      `INSERT INTO standalone_orders (id, tenant_id, product_id, quantity, unit_price, total_price, created_at)
       VALUES (?, ?, ?, 1, 25, 25, '2026-12-31 22:30:00')`,
      [legacyId, tenantId, productId]
    );
    db.run(
      `INSERT INTO standalone_orders (id, tenant_id, product_id, quantity, unit_price, total_price, created_at)
       VALUES (?, ?, ?, 1, 30, 30, '2026-12-31T22:45:00.000Z')`,
      [isoId, tenantId, productId]
    );
    db.run(
      `INSERT INTO standalone_orders (id, tenant_id, product_id, quantity, unit_price, total_price, created_at)
       VALUES (?, ?, ?, 1, 20, 20, '2026-12-31 21:55:00')`,
      [decLateId, tenantId, productId]
    );

    const janRes = await localDb
      .from('standalone_orders')
      .select('id, total_price, created_at')
      .eq('tenant_id', tenantId)
      .gte('created_at', jan2027.startIso)
      .lt('created_at', jan2027.endIso);

    expect(janRes.error).toBeNull();
    const janIds = (janRes.data || []).map((r: any) => r.id);
    expect(janIds).toContain(legacyId);
    expect(janIds).toContain(isoId);
    expect(janIds).not.toContain(decLateId);

    const decRes = await localDb
      .from('standalone_orders')
      .select('id, total_price, created_at')
      .eq('tenant_id', tenantId)
      .gte('created_at', dec2026.startIso)
      .lt('created_at', dec2026.endIso);

    expect(decRes.error).toBeNull();
    const decIds = (decRes.data || []).map((r: any) => r.id);
    expect(decIds).toContain(decLateId);
    expect(decIds).not.toContain(legacyId);
    expect(decIds).not.toContain(isoId);
  });

  it('keeps active Dec 31 kitchen orders visible to waiters on Jan 1 via localDb .or(business_date.eq...,status.in.(...))', async () => {
    const db = getDb();
    const decActiveId = crypto.randomUUID();
    const decDeliveredId = crypto.randomUUID();
    const janNewId = crypto.randomUUID();

    db.run(
      `INSERT INTO kitchen_orders (id, tenant_id, session_id, order_number, business_date, status, total_amount)
       VALUES (?, ?, ?, 1, '2026-12-31', 'preparing', 50)`,
      [decActiveId, tenantId, sessionId]
    );
    db.run(
      `INSERT INTO kitchen_orders (id, tenant_id, session_id, order_number, business_date, status, total_amount)
       VALUES (?, ?, ?, 2, '2026-12-31', 'delivered', 40)`,
      [decDeliveredId, tenantId, sessionId]
    );
    db.run(
      `INSERT INTO kitchen_orders (id, tenant_id, session_id, order_number, business_date, status, total_amount)
       VALUES (?, ?, ?, 1, '2027-01-01', 'pending', 30)`,
      [janNewId, tenantId, sessionId]
    );

    const res = await localDb
      .from('kitchen_orders')
      .select('id, business_date, status')
      .eq('tenant_id', tenantId)
      .or('business_date.eq.2027-01-01,status.in.(pending,preparing,ready)');

    expect(res.error).toBeNull();
    const ids = (res.data || []).map((r: any) => r.id);
    expect(ids).toContain(decActiveId);
    expect(ids).toContain(janNewId);
    expect(ids).not.toContain(decDeliveredId);
  });

  it('evaluates compact offline licenses cleanly across Dec 31 2026 -> Jan 1 2027 without clock tamper false positives', () => {
    const kp = generateEd25519KeyPair('k1');
    const machineId = 'CCMS-ABCD-1234-EF56-7890';
    const signed = signCompactOfflineLicense(
      {
        machine_id: machineId,
        plan: 'yearly',
        issued_at: '2026-12-30T12:00:00.000Z',
        expires_at: '2027-12-30T12:00:00.000Z',
      },
      { kid: kp.kid, privateKeyPem: kp.privateKeyPem }
    );
    expect(signed).not.toBeNull();

    const evalRes = evaluateLocalOfflineLicense(
      {
        id: 1,
        tenant_id: signed!.tenantId,
        tenant_name: 'NY Cafe',
        owner_email: 'owner@ny.test',
        status: 'active',
        plan: 'yearly',
        expires_at: '2027-12-30T12:00:00.000Z',
        plan_ends_at: '2027-12-30T12:00:00.000Z',
        is_grandfathered: 0,
        signed_license_token: signed!.token,
        license_key_id: signed!.kid,
        last_server_time_at: '2026-12-31T21:59:00.000Z',
        last_local_check_at: '2026-12-31T21:59:55.000Z',
        last_successful_sync_at: '2026-12-31T21:59:00.000Z',
        clock_tampered: 0,
        activated_at: '2026-12-30T12:00:00.000Z',
        last_checked_at: '2026-12-31T21:59:00.000Z',
      },
      DEFAULT_LICENSING_CONFIG,
      {
        nowMs: new Date('2026-12-31T22:00:05.000Z').getTime(), // 2027-01-01 00:00:05 Cairo
        publicKeys: { k1: kp.publicKeyPem },
        currentMachineId: machineId,
      }
    );

    expect(evalRes.status).toBe('active');
    expect(evalRes.readOnly).toBe(false);
    expect(evalRes.blockedAll).toBe(false);
  });

  it('includes Dec 1 morning revenue on Dec 31 full revenueReport', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z')); // 2026-12-31 14:00 Cairo
      const db = getDb();
      const invDec1Id = crypto.randomUUID();
      const sessDec1Id = crypto.randomUUID();
      db.run('DELETE FROM invoices WHERE tenant_id = ?', [tenantId]);
      db.run(
        `INSERT INTO sessions (id, device_id, started_at, ended_at, duration_minutes, total_cost, status, tenant_id)
         VALUES (?, ?, '2026-11-30T22:10:00.000Z', '2026-11-30T23:10:00.000Z', 60, 100, 'ended', ?)`,
        [sessDec1Id, deviceId, tenantId]
      );
      db.run(
        `INSERT INTO invoices (id, session_id, amount, subtotal, paid, paid_at, issued_at, tenant_id)
         VALUES (?, ?, 100, 100, 1, '2026-11-30T23:10:00.000Z', '2026-11-30T23:10:00.000Z', ?)`,
        [invDec1Id, sessDec1Id, tenantId]
      );

      // Dynamic import after timers are set; localDb is active when OFFLINE_MODE/test
      const { revenueReport } = await import('../controllers/reports.controller');
      let jsonBody: any = null;
      const req: any = {
        query: {},
        user: { id: 'admin-1', tenant_id: tenantId, role: 'admin' },
      };
      const res: any = {
        json(payload: any) {
          jsonBody = payload;
          return this;
        },
      };

      await revenueReport(req, res);
      expect(jsonBody?.data?.totals?.month).toBe(100);
    } finally {
      vi.useRealTimers();
    }
  });
});
