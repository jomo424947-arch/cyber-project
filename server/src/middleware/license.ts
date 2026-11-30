import { Request, Response, NextFunction } from 'express';
import { getActiveTenantConfig } from '../lib/database';

/** Returns true if an ISO expiration timestamp is in the past. */
export function isSubscriptionExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const ts = new Date(expiresAt).getTime();
  return !Number.isNaN(ts) && ts < Date.now();
}

/**
 * Middleware that restricts API access until the application is activated
 * and while the subscription is valid (not suspended and not expired).
 *
 * Safe paths (health check, auth routes) are exempt.
 * Returns 402 Payment Required with custom error codes if license is missing, suspended, or expired.
 */
export function licenseCheck(req: Request, res: Response, next: NextFunction) {
  // Allow all static frontend assets (non-API paths) to be served
  if (!req.path.startsWith('/api')) {
    return next();
  }

  // Allow all authentication, tenant, and super-admin routes to be accessed even if unactivated
  if (req.path.startsWith('/api/auth') || req.path.startsWith('/api/super-admin')) {
    return next();
  }

  const exemptPaths = ['/health'];

  if (exemptPaths.includes(req.path) || exemptPaths.includes(req.originalUrl)) {
    return next();
  }

  // On Cloud / Multi-Tenant mode (Railway), per-tenant subscription is enforced inside verifyJWT
  if (process.env.OFFLINE_MODE !== 'true') {
    return next();
  }

  try {
    const config = getActiveTenantConfig();
    const status = config?.status || 'unactivated';

    if (status === 'unactivated') {
      return res.status(402).json({
        error: {
          message: 'Application not activated. Please activate your license to continue.',
          code: 'LICENSE_REQUIRED',
        },
      });
    }

    if (status === 'suspended') {
      return res.status(402).json({
        error: {
          message: 'Your subscription is suspended. Please contact support to renew.',
          code: 'LICENSE_SUSPENDED',
        },
      });
    }

    if (isSubscriptionExpired(config?.expires_at)) {
      return res.status(402).json({
        error: {
          message: 'Your subscription has expired. Please renew your license to continue.',
          code: 'LICENSE_EXPIRED',
        },
      });
    }
  } catch {
    // If the database isn't fully ready or table doesn't exist, we consider it unactivated
    return res.status(402).json({
      error: {
        message: 'Application not activated. Please activate your license to continue.',
        code: 'LICENSE_REQUIRED',
      },
    });
  }

  next();
}
