import { Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { constantTimeEqual } from '../lib/local-auth';
import { unauthorized } from '../lib/errors';

/** Strict rate limiter protecting Super Admin endpoints from passcode brute-forcing. */
export const superAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15,
  skipSuccessfulRequests: true,
  message: {
    error: {
      message: 'Too many failed Super Admin authentication attempts. Please try again later.',
      code: 'SUPER_ADMIN_RATE_LIMITED',
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Verifies the `x-super-admin-key` header in constant time against
 * `process.env.SUPER_ADMIN_KEY`. Fails closed when unconfigured.
 */
export function requireSuperAdmin(req: Request, _res: Response, next: NextFunction) {
  const expectedKey = process.env.SUPER_ADMIN_KEY;
  if (!expectedKey) {
    return next(new Error('SUPER_ADMIN_KEY is not configured. Super Admin endpoints are disabled.'));
  }

  const provided =
    (typeof req.headers['x-super-admin-key'] === 'string' ? req.headers['x-super-admin-key'] : null) ||
    (typeof (req.body as any)?.secretKey === 'string' ? (req.body as any).secretKey : null);

  if (!provided || !constantTimeEqual(provided, expectedKey)) {
    return next(unauthorized('Invalid Super Admin Secret Key passcode'));
  }

  next();
}
