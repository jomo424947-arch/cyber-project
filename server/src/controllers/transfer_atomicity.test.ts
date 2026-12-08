import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { Request, Response } from 'express';
import { initDatabase, getDb, isSaveSuppressed } from '../lib/database';
import { transferSession, endSession } from './sessions.controller';
import { supabase } from '../lib/supabase';

describe('Session Transfer Atomicity & Self-Healing Suite', () => {
  const testTenantId = '031ab84d-c063-4490-8576-a461e7a89de2';
  const testUserId = 'user-admin-test';

  let req: Partial<Request>;
  let res: Partial<Response>;
  let resJsonData: any = null;

  beforeAll(async () => {
    process.env.OFFLINE_MODE = 'true';
    await initDatabase();
  });

  beforeEach(() => {
    const db = getDb();
    db.run('DELETE FROM invoices');
    db.run('DELETE FROM session_orders');
    db.run('DELETE FROM session_audit_log');
    db.run('DELETE FROM session_transfers');
    db.run('DELETE FROM sessions');
    db.run('DELETE FROM devices');
    db.run('DELETE FROM sync_queue');
    db.run(
      `INSERT OR IGNORE INTO users (id, email, full_name, role, tenant_id, synced)
       VALUES (?, 'admin@ccms.com', 'Admin Test', 'admin', ?, 1)`,
      [testUserId, testTenantId]
    );

    resJsonData = null;
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockImplementation((data) => {
        resJsonData = data;
        return res;
      }),
    };

    req = {
      user: { id: testUserId, email: 'admin@ccms.com', role: 'admin', tenant_id: testTenantId },
      params: {},
      body: {},
    };
  });

  it('successfully transfers session atomically between devices (Device 3 -> Device 1)', async () => {
    const db = getDb();

    // 1. Setup Device 3 (currently in_use) and Device 1 (available)
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-3', 'Device 3', 'pc', 'in_use', 20, 30, '${testTenantId}')`);
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-1', 'Device 1', 'pc', 'available', 20, 30, '${testTenantId}')`);

    // 2. Setup active session on Device 3
    const sessionId = 'sess-transfer-1';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
            VALUES ('${sessionId}', 'dev-3', datetime('now', '-30 minutes'), 'active', 'single', 'open', '${testTenantId}')`);

    req.params = { id: sessionId };
    req.body = { target_device_id: 'dev-1' };

    // 3. Execute transfer
    await transferSession(req as Request, res as Response);

    expect(resJsonData).not.toBeNull();
    expect(resJsonData.data.device_id).toBe('dev-1');
    expect(resJsonData.transfer.from_device_id).toBe('dev-3');
    expect(resJsonData.transfer.to_device_id).toBe('dev-1');

    // Verify DB state
    const dev3Res = db.exec("SELECT status FROM devices WHERE id = 'dev-3'");
    expect(dev3Res[0].values[0][0]).toBe('available');

    const dev1Res = db.exec("SELECT status FROM devices WHERE id = 'dev-1'");
    expect(dev1Res[0].values[0][0]).toBe('in_use');

    const sessRes = db.exec(`SELECT device_id, status FROM sessions WHERE id = '${sessionId}'`);
    expect(sessRes[0].values[0][0]).toBe('dev-1');
    expect(sessRes[0].values[0][1]).toBe('active');

    const trRes = db.exec(`SELECT from_device_id, to_device_id FROM session_transfers WHERE session_id = '${sessionId}'`);
    expect(trRes[0].values.length).toBe(1);
    expect(trRes[0].values[0][0]).toBe('dev-3');
    expect(trRes[0].values[0][1]).toBe('dev-1');
  });

  it('self-heals when target device was stranded in in_use status without an active session', async () => {
    const db = getDb();

    // Device 3 is in_use with active session
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-3', 'Device 3', 'pc', 'in_use', 20, 30, '${testTenantId}')`);
    
    // Device 1 was stranded with status = 'in_use' due to previous failure, but has NO active session
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-1', 'Device 1', 'pc', 'in_use', 20, 30, '${testTenantId}')`);

    const sessionId = 'sess-transfer-stale';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
            VALUES ('${sessionId}', 'dev-3', datetime('now', '-15 minutes'), 'active', 'single', 'open', '${testTenantId}')`);

    req.params = { id: sessionId };
    req.body = { target_device_id: 'dev-1' };

    // Should NOT throw DEVICE_BUSY, should self-heal and succeed
    await transferSession(req as Request, res as Response);

    expect(resJsonData).not.toBeNull();
    expect(resJsonData.data.device_id).toBe('dev-1');

    const dev3Res = db.exec("SELECT status FROM devices WHERE id = 'dev-3'");
    expect(dev3Res[0].values[0][0]).toBe('available');

    const dev1Res = db.exec("SELECT status FROM devices WHERE id = 'dev-1'");
    expect(dev1Res[0].values[0][0]).toBe('in_use');
  });

  it('correctly blocks transfer if target device has a GENUINE active session', async () => {
    const db = getDb();

    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-3', 'Device 3', 'pc', 'in_use', 20, 30, '${testTenantId}')`);
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-1', 'Device 1', 'pc', 'in_use', 20, 30, '${testTenantId}')`);

    // Device 3 session
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
            VALUES ('sess-3', 'dev-3', datetime('now', '-15 minutes'), 'active', 'single', 'open', '${testTenantId}')`);

    // Device 1 has an actual active session
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
            VALUES ('sess-1', 'dev-1', datetime('now', '-10 minutes'), 'active', 'single', 'open', '${testTenantId}')`);

    req.params = { id: 'sess-3' };
    req.body = { target_device_id: 'dev-1' };

    await expect(transferSession(req as Request, res as Response)).rejects.toThrow('الجهاز الهدف لديه جلسة نشطة بالفعل');

    // Devices remain unchanged
    const dev3Res = db.exec("SELECT status FROM devices WHERE id = 'dev-3'");
    expect(dev3Res[0].values[0][0]).toBe('in_use');

    const dev1Res = db.exec("SELECT status FROM devices WHERE id = 'dev-1'");
    expect(dev1Res[0].values[0][0]).toBe('in_use');
  });

  it('rolls back completely if an error occurs mid-transaction (leaving DB 100% clean)', async () => {
    const db = getDb();

    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-3', 'Device 3', 'pc', 'in_use', 20, 30, '${testTenantId}')`);
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-1', 'Device 1', 'pc', 'available', 20, 30, '${testTenantId}')`);

    const sessionId = 'sess-rollback-test';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id)
            VALUES ('${sessionId}', 'dev-3', datetime('now', '-20 minutes'), 'active', 'single', 'open', '${testTenantId}')`);

    req.params = { id: sessionId };
    req.body = { target_device_id: 'dev-1' };

    // Spy on session_transfers insert to simulate an unexpected error during transfer
    const originalFrom = supabase.from.bind(supabase);
    const fromSpy = vi.spyOn(supabase, 'from').mockImplementation((...args: any[]) => {
      const table = args[0];
      if (table === 'session_transfers') {
        return {
          insert: () => ({
            select: () => ({
              maybeSingle: async () => {
                throw new Error('Simulated disk/network error during session_transfers');
              },
            }),
          }),
        } as any;
      }
      return originalFrom(table);
    });

    await expect(transferSession(req as Request, res as Response)).rejects.toThrow('Simulated disk/network error');

    fromSpy.mockRestore();

    // Verify atomic rollback:
    // Device 3 should still be in_use (NOT available!)
    const dev3 = db.exec("SELECT status FROM devices WHERE id = 'dev-3'");
    expect(dev3[0].values[0][0]).toBe('in_use');

    // Device 1 should still be available (NOT in_use!)
    const dev1 = db.exec("SELECT status FROM devices WHERE id = 'dev-1'");
    expect(dev1[0].values[0][0]).toBe('available');

    // Session should still point to Device 3
    const sess = db.exec(`SELECT device_id FROM sessions WHERE id = '${sessionId}'`);
    expect(sess[0].values[0][0]).toBe('dev-3');

    // No session_transfers record created
    const tr = db.exec(`SELECT count(*) FROM session_transfers WHERE session_id = '${sessionId}'`);
    expect(tr[0].values[0][0]).toBe(0);
    expect(isSaveSuppressed()).toBe(false);
  });

  it('serializes concurrent transferSession calls without nested-transaction errors or duplicate transfer segments', async () => {
    const db = getDb();

    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-3', 'Device 3', 'pc', 'in_use', 20, 30, '${testTenantId}')`);
    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-1', 'Device 1', 'pc', 'available', 20, 30, '${testTenantId}')`);

    const sessionId = 'sess-concurrent-transfer';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id, synced)
            VALUES ('${sessionId}', 'dev-3', datetime('now', '-25 minutes'), 'active', 'single', 'open', '${testTenantId}', 1)`);

    const makeReqRes = () => {
      let jsonData: any = null;
      const r: Partial<Response> = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockImplementation((d) => { jsonData = d; return r; }),
      };
      const q: Partial<Request> = {
        user: { id: testUserId, email: 'admin@ccms.com', role: 'admin', tenant_id: testTenantId },
        params: { id: sessionId },
        body: { target_device_id: 'dev-1', play_mode: 'multiplayer' },
      };
      return { q, r, getData: () => jsonData };
    };

    const call1 = makeReqRes();
    const call2 = makeReqRes();

    const results = await Promise.allSettled([
      transferSession(call1.q as Request, call1.r as Response),
      transferSession(call2.q as Request, call2.r as Response),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.code).toBe('SESSION_CONFLICT');

    // Exactly 1 transfer record, session moved cleanly, synced reset to 0, save suppression released
    const tr = db.exec(`SELECT count(*) FROM session_transfers WHERE session_id = '${sessionId}'`);
    expect(tr[0].values[0][0]).toBe(1);

    const sess = db.exec(`SELECT device_id, play_mode, synced FROM sessions WHERE id = '${sessionId}'`);
    expect(sess[0].values[0][0]).toBe('dev-1');
    expect(sess[0].values[0][1]).toBe('multiplayer');
    expect(sess[0].values[0][2]).toBe(0);
    expect(isSaveSuppressed()).toBe(false);
  });

  it('serializes concurrent endSession calls cleanly (1 succeeds, 1 returns SESSION_ENDED, exactly 1 invoice)', async () => {
    const db = getDb();

    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-end-1', 'PS5 1', 'console', 'in_use', 40, 60, '${testTenantId}')`);

    const sessionId = 'sess-concurrent-end';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id, synced)
            VALUES ('${sessionId}', 'dev-end-1', datetime('now', '-30 minutes'), 'active', 'single', 'open', '${testTenantId}', 1)`);

    const makeReqRes = () => {
      let jsonData: any = null;
      const r: Partial<Response> = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockImplementation((d) => { jsonData = d; return r; }),
      };
      const q: Partial<Request> = {
        user: { id: testUserId, email: 'admin@ccms.com', role: 'admin', tenant_id: testTenantId },
        params: { id: sessionId },
        body: { payment_method: 'cash', discount_amount: 0, discount_percent: 0 },
      };
      return { q, r, getData: () => jsonData };
    };

    const call1 = makeReqRes();
    const call2 = makeReqRes();

    const results = await Promise.allSettled([
      endSession(call1.q as Request, call1.r as Response),
      endSession(call2.q as Request, call2.r as Response),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason?.code).toBe('SESSION_ENDED');

    // Exactly 1 invoice created, device freed, session ended & marked unsynced
    const invCount = db.exec(`SELECT count(*) FROM invoices WHERE session_id = '${sessionId}'`);
    expect(invCount[0].values[0][0]).toBe(1);

    const devStatus = db.exec(`SELECT status FROM devices WHERE id = 'dev-end-1'`);
    expect(devStatus[0].values[0][0]).toBe('available');

    const sess = db.exec(`SELECT status, synced FROM sessions WHERE id = '${sessionId}'`);
    expect(sess[0].values[0][0]).toBe('ended');
    expect(sess[0].values[0][1]).toBe(0);
    expect(isSaveSuppressed()).toBe(false);
  });

  it('switches single <-> multiplayer on the same device and marks session unsynced', async () => {
    const db = getDb();

    db.run(`INSERT INTO devices (id, name, type, status, hourly_rate, hourly_rate_multi, tenant_id)
            VALUES ('dev-ps-1', 'PS5 Room 1', 'console', 'in_use', 40, 60, '${testTenantId}')`);

    const sessionId = 'sess-mode-switch';
    db.run(`INSERT INTO sessions (id, device_id, started_at, status, play_mode, session_type, tenant_id, synced)
            VALUES ('${sessionId}', 'dev-ps-1', datetime('now', '-20 minutes'), 'active', 'single', 'open', '${testTenantId}', 1)`);

    req.params = { id: sessionId };
    req.body = { play_mode: 'multiplayer' };

    await transferSession(req as Request, res as Response);

    expect(resJsonData?.data?.play_mode).toBe('multiplayer');
    expect(resJsonData?.transfer?.from_device_id).toBe('dev-ps-1');
    expect(resJsonData?.transfer?.to_device_id).toBe('dev-ps-1');

    const sess = db.exec(`SELECT play_mode, synced FROM sessions WHERE id = '${sessionId}'`);
    expect(sess[0].values[0][0]).toBe('multiplayer');
    expect(sess[0].values[0][1]).toBe(0);
  });
});

