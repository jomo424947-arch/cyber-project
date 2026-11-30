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
});
