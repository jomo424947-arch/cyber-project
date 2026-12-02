import { Router } from 'express';
import asyncHandler from 'express-async-handler';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import {
  login,
  signup,
  verifySignupOtp,
  resendSignupOtp,
  getPublicConfig,
  getMyLicense,
  logout,
  refresh,
  me,
  forgotPassword,
  resetPassword,
  verifyEmail,
  googleLogin,
  googleCallback,
  getActivationStatus,
  getMachineIdInfo,
  activateTenant,
  activateOfflineLicense,
  upgradeOfflineLicense,
  registerTenant,
  getTenants,
  updateTenantStatus,
  triggerSync,
  cloudActivate,
  cloudSyncPush,
  cloudSyncPull,
} from '../controllers/auth.controller';
import {
  loginSchema,
  signupSchema,
  verifySignupOtpSchema,
  resendSignupOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from '../controllers/schemas';
import { validate } from '../middleware/validate';
import { verifyJWT, requireRole } from '../middleware/auth';
import { listEmployeesPublic } from '../controllers/employees.controller';
import { isLicenseEnforcementV2Enabled } from '../lib/env';

const router = Router();

/**
 * Stricter rate limiter for auth endpoints.
 * When LICENSE_ENFORCEMENT_V2=false (default): preserves exact v1.5.0 IP limiter (10 failed/15m).
 * When LICENSE_ENFORCEMENT_V2=true: keys by IP + email with generous allowance (25 failed/15m)
 * so multiple staff sharing one café router IP never lock each other out.
 */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: () => (isLicenseEnforcementV2Enabled() ? 25 : 10),
  skipSuccessfulRequests: true, // Only count failed attempts
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(req.ip || 'unknown');
    if (!isLicenseEnforcementV2Enabled()) return ip;
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return email ? `${ip}:${email}` : ip;
  },
  message: {
    error: {
      message: 'Too many attempts. Please wait 15 minutes before trying again.',
      code: 'AUTH_RATE_LIMITED',
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Dedicated rate limiter for OTP signup & verification endpoints (new routes only).
 * Keyed by IP + normalized email so multiple staff behind one café NAT IP are unaffected.
 */
const otpActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 25,
  keyGenerator: (req) => {
    const ip = ipKeyGenerator(req.ip || 'unknown');
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    return `${ip}:${email}`;
  },
  message: {
    error: {
      message: 'Too many signup verification attempts. Please try again later.',
      code: 'OTP_RATE_LIMITED',
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// ─── Public routes (no authentication required) ────────────────────────────

router.get('/status', asyncHandler(getActivationStatus));
router.get('/machine-id', asyncHandler(getMachineIdInfo));
router.get('/public-config', asyncHandler(getPublicConfig));
router.get('/employees-public', asyncHandler(listEmployeesPublic));
router.post('/activate', authLimiter, asyncHandler(activateTenant));
router.post('/offline-activate', authLimiter, asyncHandler(activateOfflineLicense));
router.post('/cloud-activate', authLimiter, asyncHandler(cloudActivate));
router.post('/login', authLimiter, validate(loginSchema), asyncHandler(login));
router.post('/signup', otpActionLimiter, validate(signupSchema), asyncHandler(signup));
router.post('/signup/verify-otp', otpActionLimiter, validate(verifySignupOtpSchema), asyncHandler(verifySignupOtp));
router.post('/signup/resend-otp', otpActionLimiter, validate(resendSignupOtpSchema), asyncHandler(resendSignupOtp));
router.post('/refresh', authLimiter, asyncHandler(refresh));
router.post('/forgot-password', authLimiter, validate(forgotPasswordSchema), asyncHandler(forgotPassword));
router.post('/reset-password', authLimiter, validate(resetPasswordSchema), asyncHandler(resetPassword));
router.post('/verify-email', authLimiter, validate(verifyEmailSchema), asyncHandler(verifyEmail));

// Google OAuth — GET endpoints are CSRF-exempt (no state mutation)
router.get('/oauth/google', asyncHandler(googleLogin));
router.get('/callback/google', asyncHandler(googleCallback));

// ─── Super Admin routes (protected by SUPER_ADMIN_KEY + rate limiter) ──────

router.post('/register-tenant', authLimiter, asyncHandler(registerTenant));
router.get('/tenants', authLimiter, asyncHandler(getTenants));
router.patch('/tenants/:id/status', authLimiter, asyncHandler(updateTenantStatus));

// ─── Protected routes (JWT required) ──────────────────────────────────────

router.get('/me', verifyJWT, asyncHandler(me));
router.get('/license', verifyJWT, asyncHandler(getMyLicense));
router.post('/offline-upgrade', verifyJWT, requireRole('admin'), asyncHandler(upgradeOfflineLicense));
router.post('/logout', verifyJWT, asyncHandler(logout));
router.post('/sync', verifyJWT, requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(triggerSync));
router.post('/cloud-sync/push', verifyJWT, requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(cloudSyncPush));
router.get('/cloud-sync/pull', verifyJWT, requireRole('admin', 'staff', 'waiter', 'kitchen'), asyncHandler(cloudSyncPull));

export default router;
