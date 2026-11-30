import { Request, Response, NextFunction } from 'express';
import { supabase, localDb } from '../lib/supabase';
import { cloudSupabase } from '../lib/cloud-supabase';
import { unauthorized, forbidden, ApiError } from '../lib/errors';
import type { Role } from '../lib/types';
import { verifyToken } from '../lib/local-auth';
import { isSubscriptionExpired, isAllowedDuringExpiredReadOnly } from './license';
import { isLicenseEnforcementV2Enabled } from '../lib/env';
import { fetchTenantLicense, type ResolvedLicense } from '../lib/license-service';
import { logActivity, touchTenantUserActivity } from '../lib/activity-log';

interface CachedTenantStatus {
  status: string | null;
  expires_at: string | null;
  resolvedLicense?: ResolvedLicense | null;
  checkedAt: number;
}

const TENANT_STATUS_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes (legacy V1)
const TENANT_LICENSE_V2_CACHE_TTL_MS = 60 * 1000; // 1 minute (V2 for prompt admin activation pickup)
const tenantStatusCache = new Map<string, CachedTenantStatus>();
const lastSeenTouchMap = new Map<string, number>();
const lastLicenseFailLogMap = new Map<string, number>();

export function invalidateTenantStatusCache(tenantId?: string) {
  if (tenantId) tenantStatusCache.delete(tenantId);
  else tenantStatusCache.clear();
}

async function checkCloudTenantSubscription(tenantId: string, req: Request): Promise<void> {
  if (process.env.OFFLINE_MODE === 'true' || !cloudSupabase || !tenantId) return;

  // ─── V2 ENFORCEMENT PATH (behind LICENSE_ENFORCEMENT_V2=true) ────────────
  if (isLicenseEnforcementV2Enabled()) {
    const cached = tenantStatusCache.get(tenantId);
    let license: ResolvedLicense | null = null;

    if (cached?.resolvedLicense && Date.now() - cached.checkedAt < TENANT_LICENSE_V2_CACHE_TTL_MS) {
      license = cached.resolvedLicense;
    } else {
      try {
        license = await fetchTenantLicense(tenantId);
        if (license) {
          tenantStatusCache.set(tenantId, {
            status: license.effective_status,
            expires_at: license.effective_ends_at,
            resolvedLicense: license,
            checkedAt: Date.now(),
          });
        }
      } catch (err) {
        console.warn('[auth] Cloud V2 license check skipped due to error:', err);
        return;
      }
    }

    // Throttled last_seen_at / app_version update (every 5 minutes)
    const lastTouch = lastSeenTouchMap.get(tenantId) || 0;
    if (Date.now() - lastTouch > 5 * 60 * 1000) {
      lastSeenTouchMap.set(tenantId, Date.now());
      void touchTenantUserActivity(tenantId, null, { req });
    }

    if (!license) return;

    const targetPath = req.originalUrl || req.path;

    if (license.effective_status === 'blocked') {
      throw new ApiError(
        403,
        'Your account has been blocked. Please contact support.',
        'ACCOUNT_BLOCKED'
      );
    }

    if (license.effective_status === 'expired') {
      if (isAllowedDuringExpiredReadOnly(req.method, targetPath)) {
        return;
      }

      const logKey = `${tenantId}:expired`;
      if (Date.now() - (lastLicenseFailLogMap.get(logKey) || 0) > 5 * 60 * 1000) {
        lastLicenseFailLogMap.set(logKey, Date.now());
        void logActivity({
          tenantId,
          eventType: 'license_check_failed',
          metadata: { code: 'LICENSE_EXPIRED', method: req.method, path: targetPath.split('?')[0] },
          req,
        });
      }

      throw new ApiError(
        402,
        'Your trial or subscription has expired. Existing data stays read-only until you subscribe.',
        'LICENSE_EXPIRED'
      );
    }

    return;
  }

  // ─── LEGACY V1 PATH (LICENSE_ENFORCEMENT_V2 OFF — default) ───────────────
  const cached = tenantStatusCache.get(tenantId);
  let status: string | null = null;
  let expiresAt: string | null = null;

  if (cached && Date.now() - cached.checkedAt < TENANT_STATUS_CACHE_TTL_MS) {
    status = cached.status;
    expiresAt = cached.expires_at;
  } else {
    try {
      const { data: tenant } = await cloudSupabase
        .from('tenants')
        .select('status, expires_at')
        .eq('id', tenantId)
        .maybeSingle();

      if (tenant) {
        status = tenant.status;
        expiresAt = tenant.expires_at ?? null;
        tenantStatusCache.set(tenantId, { status, expires_at: expiresAt, checkedAt: Date.now() });
      }
    } catch (err) {
      console.warn('[auth] Cloud tenant status check skipped due to error:', err);
      return;
    }
  }

  if (status && status !== 'active' && status !== 'trial') {
    throw new ApiError(402, `Subscription ${status}. Please renew your license to continue.`, 'LICENSE_SUSPENDED');
  }
  if (isSubscriptionExpired(expiresAt)) {
    throw new ApiError(402, 'Your subscription has expired. Please renew your license to continue.', 'LICENSE_EXPIRED');
  }
}

/**
 * Verifies the `Authorization: Bearer <token>` header or `sb-access-token` cookie
 * against local JWT signing, then loads the user's role and tenant_id.
 *
 * Attaches { id, email, role, tenant_id } to req.user.
 */
export async function verifyJWT(req: Request, _res: Response, next: NextFunction) {
  try {
    const token =
      (req.headers.authorization && req.headers.authorization.toLowerCase().startsWith('bearer ')
        ? req.headers.authorization.slice(7).trim()
        : null) ||
      (req.headers['x-access-token'] as string) ||
      req.cookies?.['sb-access-token'];

    if (!token) {
      throw unauthorized('Missing session token');
    }

    let userId = '';
    let tokenTenantId: string | null = null;

    // First try decoding with local JWT secret (since auth.controller.ts signs tokens using local-auth)
    try {
      const decoded = verifyToken(token);
      userId = decoded.id;
      tokenTenantId = decoded.tenant_id ?? null;
    } catch {
      // Fallback to Supabase Cloud verification if local JWT check fails
      if (cloudSupabase) {
        const { data, error } = await cloudSupabase.auth.getUser(token);
        if (error || !data.user) {
          throw unauthorized('Invalid or expired token');
        }
        userId = data.user.id;
      } else {
        throw unauthorized('Invalid or expired token');
      }
    }

    let userRow: any = null;
    try {
      const { data } = await supabase
        .from('users')
        .select('id, email, role, tenant_id')
        .eq('id', userId)
        .maybeSingle();
      if (data) userRow = data;
    } catch (userErr) {
      console.warn('[auth] primary users lookup failed, falling back to localDb:', userErr);
    }

    if (!userRow) {
      const { data: localUserRow } = await localDb
        .from('users')
        .select('id, email, role, tenant_id')
        .eq('id', userId)
        .maybeSingle();
      userRow = localUserRow;
    }

    if (!userRow) {
      throw unauthorized('User not found');
    }

    const effectiveTenantId: string | null =
      tokenTenantId ||
      userRow.tenant_id ||
      null;

    const url = req.originalUrl || req.path || '';
    const skipLicenseCheck = isLicenseEnforcementV2Enabled()
      ? url.startsWith('/api/auth/logout') ||
        url.startsWith('/api/auth/license') ||
        url.startsWith('/api/auth/me') ||
        url.startsWith('/api/auth/cloud-sync/pull') ||
        url.startsWith('/api/auth/sync')
      : url.startsWith('/api/auth/logout') || url.startsWith('/api/auth/license');

    if (!effectiveTenantId) {
      console.warn(`[auth] User ${userId} has no tenant_id. Access will be restricted.`);
    } else if (!skipLicenseCheck) {
      await checkCloudTenantSubscription(effectiveTenantId, req);
    }

    req.user = {
      id: userRow.id,
      email: userRow.email,
      role: userRow.role as Role,
      tenant_id: effectiveTenantId as string,
    };

    next();
  } catch (err) {
    next(err);
  }
}

/** Convenience role groups */
export const STAFF_ROLES: Role[] = ['admin', 'staff'];
export const ALL_ROLES: Role[] = ['admin', 'staff', 'waiter', 'kitchen'];

/** Restricts a route to one or more roles. Must run after verifyJWT. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (!roles.includes(req.user.role)) return next(forbidden('Insufficient role'));
    next();
  };
}
