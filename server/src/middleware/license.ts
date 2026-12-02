import { Request, Response, NextFunction } from 'express';
import {
  getActiveTenantConfig,
  getCachedSetting,
  updateLocalClockCheck,
} from '../lib/database';
import { isLicenseEnforcementV2Enabled } from '../lib/env';
import {
  evaluateLocalOfflineLicense,
  verifyOfflineHardwareBinding,
  type LocalLicenseEvaluation,
} from '../lib/license-service';
import { DEFAULT_LICENSING_CONFIG, type LicensingConfig } from '../lib/settings-service';
import { logActivity } from '../lib/activity-log';

/** Returns true if an ISO expiration timestamp is in the past. */
export function isSubscriptionExpired(expiresAt?: string | null): boolean {
  if (!expiresAt) return false;
  const ts = new Date(expiresAt).getTime();
  return !Number.isNaN(ts) && ts < Date.now();
}

const END_SESSION_RE = /^\/api\/sessions\/[^/]+\/end\/?$/i;
const PAY_INVOICE_RE = /^\/api\/invoices\/[^/]+\/pay\/?$/i;
const CLOSE_SHIFT_RE = /^\/api\/shifts\/[^/]+\/close\/?$/i;

/**
 * Determines whether a request is allowed while a tenant is in expired
 * read-only mode (when `LICENSE_ENFORCEMENT_V2=true`).
 *
 * Allowed:
 *  - All read methods (`GET`, `HEAD`, `OPTIONS`) so existing data stays visible
 *  - Auth, license refresh, sync, health, and super-admin routes
 *  - Graceful wrap-up of already-running operations:
 *      - Ending an in-progress session (and creating its invoice): POST /api/sessions/:id/end
 *      - Paying an invoice: PATCH /api/invoices/:id/pay
 *      - Closing an open shift: POST /api/shifts/:id/close
 *
 * Blocked:
 *  - Starting new sessions, new orders (session/waiter/kitchen/standalone),
 *    starting new shifts, creating/editing devices/products/employees/etc.
 */
export function isAllowedDuringExpiredReadOnly(method: string, urlPath: string): boolean {
  const upperMethod = (method || 'GET').toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    return true;
  }

  const cleanPath = (urlPath || '').split('?')[0];
  if (
    cleanPath === '/health' ||
    cleanPath.startsWith('/api/auth') ||
    cleanPath.startsWith('/api/super-admin')
  ) {
    return true;
  }

  if (upperMethod === 'POST' && END_SESSION_RE.test(cleanPath)) {
    return true;
  }
  if (upperMethod === 'PATCH' && PAY_INVOICE_RE.test(cleanPath)) {
    return true;
  }
  if (upperMethod === 'POST' && CLOSE_SHIFT_RE.test(cleanPath)) {
    return true;
  }

  return false;
}

// Throttle watermark saves & license_check_failed audit entries in offline mode
let _lastWatermarkSaveMs = 0;
const _lastFailedLogByKey = new Map<string, number>();

function logLicenseCheckFailureThrottled(
  tenantId: string | null | undefined,
  code: string,
  reason: string,
  req: Request
): void {
  const key = `${tenantId || 'none'}:${code}`;
  const now = Date.now();
  const prev = _lastFailedLogByKey.get(key) || 0;
  if (now - prev < 5 * 60 * 1000) return;
  _lastFailedLogByKey.set(key, now);

  void logActivity({
    tenantId: tenantId ?? null,
    userId: req.user?.id ?? null,
    eventType: 'license_check_failed',
    metadata: { code, reason, method: req.method, path: (req.originalUrl || req.path).split('?')[0] },
    req,
  });
}

let _cachedLocalLicCfg: LicensingConfig | null = null;
let _cachedLocalLicCfgAt = 0;

function getLocalLicensingConfigSync(): LicensingConfig {
  const now = Date.now();
  if (_cachedLocalLicCfg && now - _cachedLocalLicCfgAt < 60_000) {
    return _cachedLocalLicCfg;
  }
  const cached = getCachedSetting<Partial<LicensingConfig>>('licensing_config');
  const resolved = cached && typeof cached === 'object'
    ? { ...DEFAULT_LICENSING_CONFIG, ...cached }
    : DEFAULT_LICENSING_CONFIG;
  _cachedLocalLicCfg = resolved;
  _cachedLocalLicCfgAt = now;
  return resolved;
}

/**
 * Middleware that restricts API access according to the local tenant's license.
 *
 * FEATURE FLAG:
 * - When `LICENSE_ENFORCEMENT_V2 !== 'true'` (default OFF): runs the exact
 *   legacy v1.5.0 logic so existing customers see zero behavioral change.
 * - When `LICENSE_ENFORCEMENT_V2 === 'true'`: verifies Ed25519-signed local
 *   tokens, checks clock rollback and max offline window, allows read-only +
 *   graceful session-end/shift-close on expiry, and blocks writes with 402.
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

  const exemptPaths = ['/health', '/api/network/ping'];
  if (exemptPaths.includes(req.path) || exemptPaths.includes(req.originalUrl)) {
    return next();
  }

  // On Cloud / Multi-Tenant mode, per-tenant subscription is enforced inside verifyJWT
  if (process.env.OFFLINE_MODE !== 'true') {
    return next();
  }

  // ─── LEGACY V1 PATH (LICENSE_ENFORCEMENT_V2 OFF — default) ───────────────
  if (!isLicenseEnforcementV2Enabled()) {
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

      if (status === 'suspended' || status === 'blocked') {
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

      // Enforce Ed25519 signature & hardware Machine ID binding for offline-activated installs
      const binding = verifyOfflineHardwareBinding(config);
      if (!binding.ok) {
        return res.status(402).json({
          error: {
            message: binding.message,
            code: binding.code,
          },
        });
      }
    } catch {
      return res.status(402).json({
        error: {
          message: 'Application not activated. Please activate your license to continue.',
          code: 'LICENSE_REQUIRED',
        },
      });
    }

    return next();
  }

  // ─── V2 ENFORCEMENT PATH (LICENSE_ENFORCEMENT_V2 === 'true') ─────────────
  let evaluated: LocalLicenseEvaluation;
  let tenantId: string | null = null;
  try {
    const config = getActiveTenantConfig();
    tenantId = config?.tenant_id ?? null;
    const licensingCfg = getLocalLicensingConfigSync();
    evaluated = evaluateLocalOfflineLicense(config, licensingCfg);

    if (evaluated.shouldFlagTamper) {
      updateLocalClockCheck({ clockTampered: true });
      logLicenseCheckFailureThrottled(tenantId, 'CLOCK_TAMPERED', 'clock_rollback', req);
    } else if (evaluated.shouldAdvanceWatermark && Date.now() - _lastWatermarkSaveMs > 5 * 60_000) {
      _lastWatermarkSaveMs = Date.now();
      updateLocalClockCheck({ lastLocalCheckAt: new Date().toISOString() });
    }
  } catch {
    return res.status(402).json({
      error: {
        message: 'Application not activated. Please activate your license to continue.',
        code: 'LICENSE_REQUIRED',
      },
    });
  }

  if (evaluated.blockedAll) {
    const statusCode = evaluated.status === 'blocked' ? 403 : 402;
    logLicenseCheckFailureThrottled(tenantId, evaluated.code || 'LICENSE_REQUIRED', evaluated.status, req);
    return res.status(statusCode).json({
      error: {
        message: evaluated.message || 'License required.',
        code: evaluated.code || 'LICENSE_REQUIRED',
        licenseStatus: evaluated.status,
      },
    });
  }

  if (evaluated.readOnly) {
    const targetPath = req.originalUrl || req.path;
    if (isAllowedDuringExpiredReadOnly(req.method, targetPath)) {
      return next();
    }
    logLicenseCheckFailureThrottled(tenantId, evaluated.code || 'LICENSE_EXPIRED', evaluated.status, req);
    return res.status(402).json({
      error: {
        message: evaluated.message || 'Your subscription has expired. Existing data is read-only.',
        code: evaluated.code || 'LICENSE_EXPIRED',
        readOnly: true,
        licenseStatus: evaluated.status,
      },
    });
  }

  return next();
}
