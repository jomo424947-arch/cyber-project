import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { csrfProtection } from '../middleware/csrf';
import { registerTenant, getTenants } from './auth.controller';
import { createDevice, deleteDevice } from './devices.controller';
import { createEmployee, updateEmployee, deleteEmployee } from './employees.controller';
import { endSessionSchema } from './schemas';
import { signToken, verifyToken, signRefreshToken, verifyRefreshToken, constantTimeEqual } from '../lib/local-auth';
import { redactSensitiveBody } from '../middleware/validate';
import { isSubscriptionExpired } from '../middleware/license';
import { getMonthBoundaries, assertPeriodNotClosed } from './monthly-closings.controller';
import { closeShift } from './shifts.controller';
import { endSession, getSessionSummary } from './sessions.controller';
import { updateTenantSettings } from './tenant-settings.controller';
import { revenueReport } from './reports.controller';
import { supabase } from '../lib/supabase';
import { Request, Response } from 'express';

describe('CSRF Protection Middleware', () => {
  let req: Partial<Request>;
  let res: Partial<Response>;
  let next: Mock;

  beforeEach(() => {
    req = {
      method: 'POST',
      path: '/api/sessions/start',
      headers: {},
      cookies: { 'csrf-token': 'valid-csrf-token-123' },
    };
    res = {
      cookie: vi.fn(),
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
    next = vi.fn();
  });

  it('rejects POST requests missing X-CSRF-Token header even if User-Agent is Electron', () => {
    req.headers = { 'user-agent': 'Mozilla/5.0 Electron/31.2.0' };
    csrfProtection(req as Request, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'CSRF_ERROR',
        }),
      })
    );
    expect(next).not.toHaveBeenCalled();
  });

  it('allows POST requests with matching X-CSRF-Token header', () => {
    req.headers = { 'x-csrf-token': 'valid-csrf-token-123' };
    csrfProtection(req as Request, res as Response, next);

    expect(next).toHaveBeenCalled();
  });

  it('allows cross-domain POST requests with X-CSRF-Token header when cookies are omitted', () => {
    req.cookies = {};
    req.headers = { 'x-csrf-token': 'token-from-storage' };
    csrfProtection(req as Request, res as Response, next);

    expect(next).toHaveBeenCalled();
  });
});

describe('Super Admin Auth Key Protection (C1)', () => {
  let req: Partial<Request>;
  let res: Partial<Response>;

  beforeEach(() => {
    req = {
      body: { secretKey: 'some-key' },
      headers: { 'x-super-admin-key': 'some-key' },
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
  });

  it('fails closed when SUPER_ADMIN_KEY is not set in environment', async () => {
    delete process.env.SUPER_ADMIN_KEY;
    await expect(registerTenant(req as Request, res as Response)).rejects.toThrow(
      'SUPER_ADMIN_KEY is not configured'
    );
    await expect(getTenants(req as Request, res as Response)).rejects.toThrow(
      'SUPER_ADMIN_KEY is not configured'
    );
  });

  it('rejects wrong secret key when SUPER_ADMIN_KEY is configured', async () => {
    process.env.SUPER_ADMIN_KEY = 'configured-secret-key';
    req.body = { secretKey: 'wrong-key' };
    req.headers = { 'x-super-admin-key': 'wrong-key' };

    await expect(registerTenant(req as Request, res as Response)).rejects.toThrow(
      'Invalid Super Admin Secret Key passcode'
    );
    await expect(getTenants(req as Request, res as Response)).rejects.toThrow(
      'Invalid Super Admin Secret Key passcode'
    );
  });
});

describe('JWT Secret Guard (C3)', () => {
  it('throws in all environments if JWT_SECRET is unset', () => {
    const prevSecret = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;

    expect(() => {
      signToken({ id: '1', email: 'test@example.com', role: 'admin' });
    }).toThrow('FATAL: JWT_SECRET environment variable is not set');

    if (prevSecret) {
      process.env.JWT_SECRET = prevSecret;
    }
  });
});

describe('Device Controller Role Checks (H2)', () => {
  let res: Partial<Response>;

  beforeEach(() => {
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
  });

  it('rejects createDevice for non-admin user', async () => {
    const req = {
      user: { id: 'u1', email: 'staff@cafe.com', role: 'staff', tenant_id: 't1' },
      body: { name: 'PC 1', type: 'pc', hourly_rate: 10 },
    } as unknown as Request;

    await expect(createDevice(req, res as Response)).rejects.toThrow(
      'Only admins can create devices'
    );
  });

  it('rejects deleteDevice for non-admin user', async () => {
    const req = {
      user: { id: 'u1', email: 'staff@cafe.com', role: 'staff', tenant_id: 't1' },
      params: { id: 'dev-1' },
    } as unknown as Request;

    await expect(deleteDevice(req, res as Response)).rejects.toThrow(
      'Only admins can delete devices'
    );
  });
});

describe('Employee Controller Tenant Isolation (H4)', () => {
  let res: Partial<Response>;

  beforeEach(() => {
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
    };
  });

  it('rejects createEmployee when req.user has no tenant_id', async () => {
    const req = {
      user: { id: 'u1', email: 'admin@cafe.com', role: 'admin', tenant_id: null as any },
      body: { email: 'new@cafe.com', password: 'pass', role: 'staff' },
    } as unknown as Request;

    await expect(createEmployee(req, res as Response)).rejects.toThrow(
      'Cannot create employee: your account has no tenant association'
    );
  });

  it('rejects updateEmployee and deleteEmployee when req.user has no tenant_id', async () => {
    const req = {
      user: { id: 'u1', email: 'admin@cafe.com', role: 'admin', tenant_id: null as any },
      params: { id: 'emp-other' },
      body: { full_name: 'Hacked' },
    } as unknown as Request;

    await expect(updateEmployee(req, res as Response)).rejects.toThrow(
      'Cannot update employee: your account has no tenant association'
    );
    await expect(deleteEmployee(req, res as Response)).rejects.toThrow(
      'Cannot delete employee: your account has no tenant association'
    );
  });
});

describe('Phase 1 Anti-Fraud Schema Bounds', () => {
  it('rejects unbounded negative rounding_delta in endSessionSchema', () => {
    const badNeg = endSessionSchema.safeParse({ rounding_delta: -500 });
    expect(badNeg.success).toBe(false);

    const badPos = endSessionSchema.safeParse({ rounding_delta: 50 });
    expect(badPos.success).toBe(false);

    const valid = endSessionSchema.safeParse({ rounding_delta: -2.5 });
    expect(valid.success).toBe(true);
  });
});

describe('Phase 3 Auth, Logging & Licensing Security Hardening', () => {
  it('prevents token type confusion between access and refresh tokens', () => {
    const prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'phase3-test-secret-0123456789abcdef';

    const access = signToken({ id: 'u1', email: 'a@b.com', role: 'admin', tenant_id: 't1' });
    const refresh = signRefreshToken({ id: 'u1' });

    expect(verifyToken(access).id).toBe('u1');
    expect(verifyRefreshToken(refresh).id).toBe('u1');
    expect(() => verifyToken(refresh)).toThrow('refresh token cannot be used as access token');
    expect(() => verifyRefreshToken(access)).toThrow('expected refresh token');

    if (prevSecret) process.env.JWT_SECRET = prevSecret;
    else delete process.env.JWT_SECRET;
  });

  it('compares secrets with constantTimeEqual cleanly', () => {
    expect(constantTimeEqual('super-secret', 'super-secret')).toBe(true);
    expect(constantTimeEqual('super-secret', 'super-secreX')).toBe(false);
    expect(constantTimeEqual('short', 'much-longer-secret')).toBe(false);
  });

  it('redacts passwords and secret keys before validation error logging', () => {
    const redacted = redactSensitiveBody({
      email: 'owner@cafe.com',
      password: 'MyRealPassword123!',
      secretKey: 'SUPER_KEY',
      nested: { newPassword: 'abc', safe: 42 },
    }) as any;

    expect(redacted.email).toBe('owner@cafe.com');
    expect(redacted.password).toBe('[REDACTED]');
    expect(redacted.secretKey).toBe('[REDACTED]');
    expect(redacted.nested.newPassword).toBe('[REDACTED]');
    expect(redacted.nested.safe).toBe(42);
  });

  it('correctly detects expired vs active subscription timestamps', () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    expect(isSubscriptionExpired(past)).toBe(true);
    expect(isSubscriptionExpired(future)).toBe(false);
    expect(isSubscriptionExpired(null)).toBe(false);
  });
});

describe('Phase 5 — Accounting Timezone, Closed Period Lock & Shift Ownership', () => {
  it('computes month boundaries in Africa/Cairo timezone rather than raw UTC', () => {
    // March 2026 in Egypt is UTC+2 -> 2026-03-01 00:00 Cairo = 2026-02-28T22:00:00.000Z
    const bounds = getMonthBoundaries(2026, 3, 'Africa/Cairo');
    expect(bounds.startIso).toBe('2026-02-28T22:00:00.000Z');
    expect(bounds.endIso).toBe('2026-03-31T22:00:00.000Z');
  });

  it('assertPeriodNotClosed throws MONTH_CLOSED when target month is closed', async () => {
    const originalFrom = supabase.from;
    (supabase as any).from = vi.fn((table: string) => {
      if (table === 'monthly_closings') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: { status: 'closed' }, error: null }),
        };
      }
      return originalFrom.call(supabase, table);
    });

    await expect(assertPeriodNotClosed('tenant-1', '2026-03-15T12:00:00.000Z')).rejects.toThrow(
      'Financial period 2026-03 is closed'
    );

    (supabase as any).from = originalFrom;
  });

  it('closeShift rejects a staff member attempting to close another staff member shift in the same tenant', async () => {
    const originalFrom = supabase.from;
    (supabase as any).from = vi.fn((table: string) => {
      if (table === 'shifts') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: 'shift-other', user_id: 'staff-A', tenant_id: 'tenant-1', status: 'active' },
            error: null,
          }),
        };
      }
      return originalFrom.call(supabase, table);
    });

    const req = {
      params: { id: 'shift-other' },
      body: {},
      user: { id: 'staff-B', email: 'b@cafe.com', role: 'staff', tenant_id: 'tenant-1' },
    } as unknown as Request;
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;

    await expect(closeShift(req, res)).rejects.toThrow('You can only close your own shift');

    (supabase as any).from = originalFrom;
  });

  it('closeShift allows staff to close their own shift with decimal surplus cash above expected drawer', async () => {
    const originalFrom = supabase.from;
    let capturedPatch: any = null;
    (supabase as any).from = vi.fn((table: string) => {
      if (table === 'shifts') {
        return {
          select: vi.fn().mockReturnThis(),
          update: vi.fn((patch: any) => {
            capturedPatch = patch;
            return {
              eq: vi.fn().mockReturnThis(),
              select: vi.fn().mockReturnThis(),
              single: vi.fn().mockResolvedValue({
                data: { id: 'shift-own', user_id: 'staff-A', tenant_id: 'tenant-1', status: 'closed', ...patch },
                error: null,
              }),
            };
          }),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'shift-own',
              user_id: 'staff-A',
              tenant_id: 'tenant-1',
              status: 'active',
              opening_cash: 325,
              total_revenue: 1292.42,
              total_expenses: 415,
              notes: null,
            },
            error: null,
          }),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        then: (resolve: any) => resolve({ data: [], error: null }),
      };
    });

    const req = {
      params: { id: 'shift-own' },
      body: { closing_cash: 1252.42, notes: 'زيادة 50 جنيه في الدرج' },
      user: { id: 'staff-A', email: 'a@cafe.com', role: 'staff', tenant_id: 'tenant-1' },
    } as unknown as Request;
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;

    await closeShift(req, res);

    expect(capturedPatch).toBeTruthy();
    expect(capturedPatch.closing_cash).toBe(1252.42);
    expect(capturedPatch.status).toBe('closed');
    expect(res.json).toHaveBeenCalled();

    (supabase as any).from = originalFrom;
  });

  it('endSession enforces tenant_settings permissions for staff discounts, service fees, and rounding', async () => {
    const originalFrom = supabase.from;
    const nowIso = new Date().toISOString();
    const tenMinAgoIso = new Date(Date.now() - 10 * 60_000).toISOString();

    let mockTenantSettingsRow: { staff_can_adjust_invoice: boolean; staff_can_round_invoice: boolean } | null = null;

    (supabase as any).from = vi.fn((table: string) => {
      if (table === 'sessions') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'sess-1',
              tenant_id: 'tenant-1',
              status: 'active',
              is_paused: false,
              started_at: tenMinAgoIso,
              session_type: 'open',
              play_mode: 'single',
              hourly_rate_override: null,
              device: { id: 'dev-1', name: 'Room 1', type: 'console', hourly_rate: 60, hourly_rate_multi: 90 },
            },
            error: null,
          }),
          update: vi.fn().mockReturnThis(),
        };
      }
      if (table === 'tenant_settings') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: mockTenantSettingsRow,
            error: null,
          }),
        };
      }
      if (table === 'monthly_closings') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: { status: 'closed' }, error: null }),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        then: (resolve: any) => resolve({ data: [], error: null }),
      };
    });

    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() } as unknown as Response;

    const makeReq = (role: 'admin' | 'staff' | 'waiter', body: Record<string, any>) =>
      ({
        params: { id: 'sess-1' },
        body: { ended_at: nowIso, mark_paid: true, payment_method: 'cash', ...body },
        user: { id: `${role}-1`, email: `${role}@cafe.com`, role, tenant_id: 'tenant-1' },
      }) as unknown as Request;

    // 1. Default (no row => staff_can_adjust_invoice=true, staff_can_round_invoice=true):
    //    - Staff discount & service fee are ALLOWED by default (advance to assertPeriodNotClosed)
    await expect(endSession(makeReq('staff', { discount_type: 'fixed', discount_value: 2 }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );
    await expect(endSession(makeReq('staff', { service_fee: 10 }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );
    await expect(endSession(makeReq('staff', { service_rate: 12 }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );
    //    - Staff manual rounding_delta without rounding_mode is REJECTED
    await expect(endSession(makeReq('staff', { rounding_delta: -3 }), res)).rejects.toThrow(
      /غير مسموح بتعديل قيمة التقريب يدوياً/
    );
    //    - Staff rounding_mode ('down' / 'up') is ALLOWED by default (advances to assertPeriodNotClosed)
    await expect(endSession(makeReq('staff', { rounding_mode: 'down' }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );
    await expect(endSession(makeReq('staff', { rounding_mode: 'up' }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );
    //    - Waiter role is ALWAYS rejected even when staff permissions are enabled by default
    await expect(endSession(makeReq('waiter', { discount_type: 'fixed', discount_value: 2 }), res)).rejects.toThrow(
      'Only admins and authorized staff can apply discounts or service fees'
    );

    // 2. When admin disables staff_can_adjust_invoice=false and disables staff_can_round_invoice=false:
    mockTenantSettingsRow = { staff_can_adjust_invoice: false, staff_can_round_invoice: false };
    //    - Staff discount & service fee are now REJECTED
    await expect(endSession(makeReq('staff', { discount_type: 'fixed', discount_value: 2 }), res)).rejects.toThrow(
      /غير مسموح للموظف بإضافة خصم أو رسوم خدمة/
    );
    await expect(endSession(makeReq('staff', { service_fee: 10 }), res)).rejects.toThrow(
      /غير مسموح للموظف بإضافة خصم أو رسوم خدمة/
    );
    await expect(endSession(makeReq('staff', { service_rate: 12 }), res)).rejects.toThrow(
      /غير مسموح للموظف بإضافة خصم أو رسوم خدمة/
    );
    //    - Staff rounding_mode is now REJECTED
    await expect(endSession(makeReq('staff', { rounding_mode: 'down' }), res)).rejects.toThrow(
      /غير مسموح للموظف بتقريب الفاتورة/
    );
    //    - Admin is ALWAYS allowed to discount, add service fee, and round even when staff settings are off
    await expect(
      endSession(makeReq('admin', { discount_type: 'fixed', discount_value: 5, service_fee: 10 }), res)
    ).rejects.toThrow(/Financial period .* is closed/);
    await expect(endSession(makeReq('admin', { rounding_mode: 'up' }), res)).rejects.toThrow(
      /Financial period .* is closed/
    );

    // 3. Non-admin cannot update tenant_settings
    const staffSettingsReq = {
      body: { staff_can_adjust_invoice: true },
      user: { id: 'staff-1', email: 'staff@cafe.com', role: 'staff', tenant_id: 'tenant-1' },
    } as unknown as Request;
    await expect(updateTenantSettings(staffSettingsReq, res)).rejects.toThrow(
      /فقط المدير يمكنه تعديل صلاحيات الموظفين/
    );

    (supabase as any).from = originalFrom;
  });

  it('getSessionSummary returns accurate ordered single/multiplayer segments, mode_summary, and uses snapshotted final rate', async () => {
    const originalFrom = supabase.from;

    // Session went: Room 1 Single (60m @ 20/hr = 20) -> Room 1 Multi (30m @ 30/hr = 15) -> Room 1 Single (30m @ 20/hr = 10)
    // Device rate was later changed by admin to 50/hr, but invoice snapshotted final_hourly_rate = 20 & final_play_mode = 'single'
    (supabase as any).from = vi.fn((table: string) => {
      if (table === 'sessions') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'sess-multi',
              tenant_id: 'tenant-1',
              status: 'ended',
              is_paused: false,
              started_at: '2026-12-05T11:30:00.000Z',
              ended_at: '2026-12-05T12:00:00.000Z',
              duration_minutes: 120, // 60 + 30 + 30
              total_cost: 45,
              session_type: 'open',
              play_mode: 'single',
              hourly_rate_override: null,
              total_paused_minutes: 0,
              device: { id: 'dev-1', name: 'غرفة 1', type: 'console', hourly_rate: 50, hourly_rate_multi: 80 },
            },
            error: null,
          }),
        };
      }
      if (table === 'session_transfers') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'tr-1',
                from_device: { id: 'dev-1', name: 'غرفة 1', type: 'console' },
                play_mode: 'single',
                duration_minutes: 60,
                hourly_rate: 20,
                cost: 20,
                started_at: '2026-12-05T10:00:00.000Z',
                transferred_at: '2026-12-05T11:00:00.000Z',
              },
              {
                id: 'tr-2',
                from_device: { id: 'dev-1', name: 'غرفة 1', type: 'console' },
                play_mode: 'multiplayer',
                duration_minutes: 30,
                hourly_rate: 30,
                cost: 15,
                started_at: '2026-12-05T11:00:00.000Z',
                transferred_at: '2026-12-05T11:30:00.000Z',
              },
            ],
            error: null,
          }),
        };
      }
      if (table === 'invoices') {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: 'inv-multi',
              session_id: 'sess-multi',
              subtotal: 45,
              amount: 45,
              discount_amount: 0,
              service_fee: 0,
              rounding_delta: 0,
              final_play_mode: 'single',
              final_hourly_rate: 20,
              paid: true,
              payment_method: 'cash',
              notes: null,
            },
            error: null,
          }),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        order: vi.fn().mockResolvedValue({ data: [], error: null }),
      };
    });

    const jsonFn = vi.fn();
    await getSessionSummary(
      { params: { id: 'sess-multi' }, user: { id: 'u1', email: 'a@b.com', role: 'admin', tenant_id: 'tenant-1' } } as unknown as Request,
      { json: jsonFn } as unknown as Response
    );

    const summary = jsonFn.mock.calls[0][0].data;
    expect(summary.time.total_minutes).toBe(120);
    expect(summary.time.cost).toBe(45);
    expect(summary.time.segments).toHaveLength(3);
    expect(summary.time.segments[0]).toMatchObject({ device_name: 'غرفة 1', play_mode: 'single', minutes: 60, hourly_rate: 20, cost: 20 });
    expect(summary.time.segments[1]).toMatchObject({ device_name: 'غرفة 1', play_mode: 'multiplayer', minutes: 30, hourly_rate: 30, cost: 15 });
    // Final segment uses snapshotted final_hourly_rate (20), NOT mutated device rate (50)!
    expect(summary.time.segments[2]).toMatchObject({ device_name: 'غرفة 1', play_mode: 'single', minutes: 30, hourly_rate: 20, cost: 10 });

    // Aggregated mode summary matches totals exactly
    expect(summary.time.mode_summary.single).toEqual({ minutes: 90, cost: 30, segments_count: 2 });
    expect(summary.time.mode_summary.multiplayer).toEqual({ minutes: 30, cost: 15, segments_count: 1 });
    expect(summary.time.mode_summary.single.minutes + summary.time.mode_summary.multiplayer.minutes).toBe(summary.time.total_minutes);
    expect(summary.time.mode_summary.single.cost + summary.time.mode_summary.multiplayer.cost).toBe(summary.time.cost);

    (supabase as any).from = originalFrom;
  });

  it('revenueReport computes today/week/month/daily totals in a single O(N) pass and supports ?scope=today fast path', async () => {
    const originalFrom = supabase.from;
    const nowIso = new Date().toISOString();
    const fiveDaysAgoIso = new Date(Date.now() - 5 * 86_400_000).toISOString();

    (supabase as any).from = vi.fn((table: string) => {
      const rows =
        table === 'invoices'
          ? [
              { id: 'inv-1', session_id: 's1', amount: 100, paid: true, paid_at: nowIso, issued_at: nowIso },
              { id: 'inv-2', session_id: 's2', amount: 200, paid: true, paid_at: fiveDaysAgoIso, issued_at: fiveDaysAgoIso },
            ]
          : table === 'session_orders'
            ? [{ id: 'so-1', session_id: 's1', total_price: 30, created_at: nowIso }]
            : table === 'standalone_orders'
              ? [{ id: 'st-1', product_id: 'p1', total_price: 25, created_at: nowIso }]
              : [];

      const chain: any = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        then: (resolve: any) => resolve({ data: rows, error: null }),
      };
      return chain;
    });

    const jsonFull = vi.fn();
    await revenueReport(
      { query: {}, user: { id: 'u1', email: 'a@b.com', role: 'admin', tenant_id: 't1' } } as unknown as Request,
      { json: jsonFull } as unknown as Response
    );

    const fullData = jsonFull.mock.calls[0][0].data;
    expect(fullData.totals.today_device).toBe(70);
    expect(fullData.totals.today_cafe).toBe(55);
    expect(fullData.totals.today).toBe(125);
    expect(fullData.daily).toHaveLength(14);

    const jsonToday = vi.fn();
    await revenueReport(
      { query: { scope: 'today' }, user: { id: 'u1', email: 'a@b.com', role: 'admin', tenant_id: 't1' } } as unknown as Request,
      { json: jsonToday } as unknown as Response
    );
    const todayData = jsonToday.mock.calls[0][0].data;
    expect(todayData.totals.today_device).toBe(70);
    expect(todayData.totals.today_cafe).toBe(55);
    expect(todayData.totals.today).toBe(125);
    expect(todayData.daily).toHaveLength(0);

    (supabase as any).from = originalFrom;
  });
});
