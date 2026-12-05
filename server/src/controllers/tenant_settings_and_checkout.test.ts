import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { Request, Response } from 'express';
import { initDatabase, getDb } from '../lib/database';
import { getTenantSettings, updateTenantSettings } from './tenant-settings.controller';
import { transferSession, endSession, getSessionSummary } from './sessions.controller';

describe('End-to-End SQLite Suite — Tenant Settings, Nearest-5 Rounding & Single/Multi Breakdown', () => {
  const tenantId = '11111111-2222-4333-8444-555555555555';
  const adminId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const staffId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const roomDeviceId = 'cccccccc-3333-4333-8333-333333333333';

  const createRes = () => {
    let payload: any = null;
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn((data: any) => {
        payload = data;
        return res;
      }),
    } as unknown as Response;
    return { res, getPayload: () => payload };
  };

  beforeAll(async () => {
    process.env.OFFLINE_MODE = 'true';
    await initDatabase();
  });

  beforeEach(() => {
    const db = getDb();
    db.run('DELETE FROM session_audit_log');
    db.run('DELETE FROM session_transfers');
    db.run('DELETE FROM session_orders');
    db.run('DELETE FROM invoices');
    db.run('DELETE FROM sessions');
    db.run('DELETE FROM devices');
    db.run('DELETE FROM tenant_settings');
    db.run('DELETE FROM shifts');
    db.run('DELETE FROM users');
    db.run('DELETE FROM sync_queue');

    db.run(
      `INSERT INTO users (id, email, full_name, role, tenant_id)
       VALUES (?, 'admin@test.local', 'Admin', 'admin', ?),
              (?, 'staff@test.local', 'Cashier', 'staff', ?)`,
      [adminId, tenantId, staffId, tenantId]
    );
    db.run(
      `INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
       VALUES (?, 'غرفة 1', 'console', 'in_use', 20, 30, ?)`,
      [roomDeviceId, tenantId]
    );
  });

  it('returns default tenant settings (adjust=true, round=true), persists admin updates in SQLite, and queues sync', async () => {
    const staffReq = {
      user: { id: staffId, email: 'staff@test.local', role: 'staff', tenant_id: tenantId },
    } as unknown as Request;

    // 1. Default values before any row exists
    const r1 = createRes();
    await getTenantSettings(staffReq, r1.res);
    expect(r1.getPayload().data).toMatchObject({
      staff_can_adjust_invoice: true,
      staff_can_round_invoice: true,
    });

    // 2. Admin disables adjustments and rounding (INSERT path)
    const adminPut1 = {
      user: { id: adminId, email: 'admin@test.local', role: 'admin', tenant_id: tenantId },
      body: { staff_can_adjust_invoice: false, staff_can_round_invoice: false },
    } as unknown as Request;
    const r2 = createRes();
    await updateTenantSettings(adminPut1, r2.res);
    expect(r2.getPayload().data).toMatchObject({
      staff_can_adjust_invoice: false,
      staff_can_round_invoice: false,
    });

    // 3. Staff reads back updated values (SQLite integer -> JS boolean conversion)
    const r3 = createRes();
    await getTenantSettings(staffReq, r3.res);
    expect(r3.getPayload().data).toMatchObject({
      staff_can_adjust_invoice: false,
      staff_can_round_invoice: false,
    });

    // 4. Admin toggles rounding back on (UPDATE path)
    const adminPut2 = {
      user: { id: adminId, email: 'admin@test.local', role: 'admin', tenant_id: tenantId },
      body: { staff_can_round_invoice: true },
    } as unknown as Request;
    const r4 = createRes();
    await updateTenantSettings(adminPut2, r4.res);
    expect(r4.getPayload().data).toMatchObject({
      staff_can_adjust_invoice: false,
      staff_can_round_invoice: true,
    });

    // 5. Sync queue recorded tenant_settings mutations with record_id === tenantId
    const db = getDb();
    const q = db.exec(`SELECT table_name, record_id, operation FROM sync_queue WHERE table_name = 'tenant_settings'`);
    expect(q[0]?.values?.length).toBeGreaterThanOrEqual(2);
    expect(q[0].values[0][1]).toBe(tenantId);
  });

  it('tracks Single -> Multiplayer -> Single switches, snapshots final mode/rate, and computes exact nearest-5 rounding server-side', async () => {
    const db = getDb();
    const sessionId = 'dddddddd-4444-4444-8444-444444444444';

    // Start session 63 minutes ago in 'single' mode (20 EGP/hr -> 21.00 EGP)
    const start63MinAgo = new Date(Date.now() - 63 * 60_000).toISOString();
    db.run(
      `INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
       VALUES (?, ?, ?, 'active', 'single', 'open', ?)`,
      [sessionId, roomDeviceId, start63MinAgo, tenantId]
    );

    // Switch same device from Single -> Multiplayer via transferSession
    const trRes1 = createRes();
    await transferSession(
      {
        params: { id: sessionId },
        body: { target_device_id: roomDeviceId, play_mode: 'multiplayer' },
        user: { id: staffId, email: 'staff@test.local', role: 'staff', tenant_id: tenantId },
      } as unknown as Request,
      trRes1.res
    );
    expect(trRes1.getPayload().data.play_mode).toBe('multiplayer');
    expect(trRes1.getPayload().transfer.play_mode).toBe('single');
    expect(Number(trRes1.getPayload().transfer.hourly_rate)).toBe(20);
    expect(Number(trRes1.getPayload().transfer.duration_minutes)).toBe(63);
    expect(Number(trRes1.getPayload().transfer.cost)).toBe(21);

    // Simulate 24 minutes elapsed in Multiplayer (30 EGP/hr -> 12.00 EGP). Total = 21 + 12 = 33.00 EGP!
    const multiStart24MinAgo = new Date(Date.now() - 24 * 60_000).toISOString();
    db.run(`UPDATE sessions SET started_at = ? WHERE id = ?`, [multiStart24MinAgo, sessionId]);

    // Admin disables staff invoice adjustments; staff trying to add a discount must then fail
    const disableRes = createRes();
    await updateTenantSettings(
      {
        user: { id: adminId, email: 'admin@test.local', role: 'admin', tenant_id: tenantId },
        body: { staff_can_adjust_invoice: false },
      } as unknown as Request,
      disableRes.res
    );

    const blockedRes = createRes();
    await expect(
      endSession(
        {
          params: { id: sessionId },
          body: {
            mark_paid: true,
            payment_method: 'cash',
            discount_type: 'fixed',
            discount_value: 3,
          },
          user: { id: staffId, email: 'staff@test.local', role: 'staff', tenant_id: tenantId },
        } as unknown as Request,
        blockedRes.res
      )
    ).rejects.toThrow(/غير مسموح للموظف/);

    // Staff ends session with rounding_mode='up' (33.00 -> 35.00, delta = +2.00)
    const endRes = createRes();
    await endSession(
      {
        params: { id: sessionId },
        body: {
          mark_paid: true,
          payment_method: 'cash',
          rounding_mode: 'up',
        },
        user: { id: staffId, email: 'staff@test.local', role: 'staff', tenant_id: tenantId },
      } as unknown as Request,
      endRes.res
    );

    const endData = endRes.getPayload();
    expect(endData.billing.subtotal).toBe(33);
    expect(endData.billing.rounding_delta).toBe(2);
    expect(endData.billing.total_cost).toBe(35);
    expect(endData.invoice.amount).toBe(35);
    expect(endData.invoice.rounding_delta).toBe(2);
    expect(endData.invoice.final_play_mode).toBe('multiplayer');
    expect(endData.invoice.final_hourly_rate).toBe(30);

    // Admin later changes the device's multiplayer rate from 30 -> 99 EGP/hr
    db.run(`UPDATE devices SET hourly_rate_multi = 99 WHERE id = ?`, [roomDeviceId]);

    // Verify getSessionSummary preserves exact historical rate (30, NOT 99) and exact mode_summary!
    const sumRes = createRes();
    await getSessionSummary(
      {
        params: { id: sessionId },
        user: { id: adminId, email: 'admin@test.local', role: 'admin', tenant_id: tenantId },
      } as unknown as Request,
      sumRes.res
    );

    const summary = sumRes.getPayload().data;
    expect(summary.time.total_minutes).toBe(87); // 63 + 24
    expect(summary.time.cost).toBe(33);
    expect(summary.time.segments).toHaveLength(2);
    expect(summary.time.segments[0]).toMatchObject({
      device_name: 'غرفة 1',
      play_mode: 'single',
      minutes: 63,
      hourly_rate: 20,
      cost: 21,
    });
    expect(summary.time.segments[1]).toMatchObject({
      device_name: 'غرفة 1',
      play_mode: 'multiplayer',
      minutes: 24,
      hourly_rate: 30, // Snapshotted! Unaffected by rate change to 99!
      cost: 12,
    });
    expect(summary.time.mode_summary).toEqual({
      single: { minutes: 63, cost: 21, segments_count: 1 },
      multiplayer: { minutes: 24, cost: 12, segments_count: 1 },
    });
    expect(summary.rounding_delta).toBe(2);
    expect(summary.total).toBe(35);
  });
});
