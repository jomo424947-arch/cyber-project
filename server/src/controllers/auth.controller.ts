import { Request, Response } from 'express';
import { supabase, localDb } from '../lib/supabase';
import { badRequest, unauthorized, conflict } from '../lib/errors';
import { hashPassword, verifyPassword, signToken, signSyncToken, signRefreshToken, verifyRefreshToken, constantTimeEqual } from '../lib/local-auth';
import crypto from 'crypto';
import { cloudSupabase, createCloudAuthClient } from '../lib/cloud-supabase';
import { getDb, saveDatabase, setActiveTenantConfig, getActiveTenantConfig, getActiveTenantId, updateActiveTenantStatus, setCachedSetting, createDailyBackupIfNeeded } from '../lib/database';
import { getHardwareMachineId, normalizeMachineId } from '../lib/machine-id';
import { isCloudSyncDisabled } from '../lib/sync-engine';
import { isSubscriptionExpired } from '../middleware/license';
import { invalidateTenantStatusCache } from '../middleware/auth';
import { emitTenantEvent } from '../lib/realtime';
import { isLicenseEnforcementV2Enabled } from '../lib/env';
import {
  validateAndNormalizeEgyptianPhone,
  normalizeEmailForTrial,
  isDisposableEmail,
} from '../lib/identity-normalize';
import {
  logActivity,
  extractRequestTelemetry,
  touchTenantUserActivity,
} from '../lib/activity-log';
import { sendSignupOtpEmail } from '../lib/mailer';
import {
  OTP_EXPIRY_MINUTES,
  OTP_EXPIRY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_SECONDS,
  generateOtpCode,
  hashOtpCode,
  verifyOtpCodeHash,
  isIpOtpRateLimited,
  recordIpOtpSend,
  evaluateEmailOtpThrottle,
  cleanupStaleUnverifiedSignups,
} from '../lib/signup-otp';
import { getLicensingConfig, getCommercialConfig } from '../lib/settings-service';
import {
  getPublicKeyMap,
  issueSignedLicenseForTenant,
  evaluateLocalOfflineLicense,
  verifySignedLicenseToken,
  verifyOfflineHardwareBinding,
} from '../lib/license-service';
import '../lib/types';

// ─── Cookie helpers ────────────────────────────────────────────────────────

const IS_SECURE = process.env.USE_HTTPS === 'true';

/** Duration for access token cookie — 1 hour. */
const ACCESS_COOKIE_OPTS = {
  httpOnly: true,
  secure: IS_SECURE,
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 60 * 60 * 1000, // 1 hour
};

/** Default refresh token cookie (session-only unless "remember me"). */
const REFRESH_COOKIE_OPTS = {
  httpOnly: true,
  secure: IS_SECURE,
  sameSite: 'lax' as const,
  path: '/',
  maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
};

/** Extended refresh cookie for "Remember Me". */
const REFRESH_REMEMBER_OPTS = {
  ...REFRESH_COOKIE_OPTS,
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

function setAuthCookies(res: Response, accessToken: string, refreshToken: string, remember = false) {
  res.cookie('sb-access-token', accessToken, ACCESS_COOKIE_OPTS);
  res.cookie('sb-refresh-token', refreshToken, remember ? REFRESH_REMEMBER_OPTS : REFRESH_COOKIE_OPTS);
  if (typeof res.setHeader === 'function') {
    res.setHeader('X-Access-Token', accessToken);
    res.setHeader('X-Refresh-Token', refreshToken);
    res.setHeader('Access-Control-Expose-Headers', 'X-CSRF-Token, X-Access-Token, X-Refresh-Token');
  }
}

function clearAuthCookies(res: Response) {
  res.clearCookie('sb-access-token', { path: '/' });
  res.clearCookie('sb-refresh-token', { path: '/' });
}

/** Load the full user profile row from users table (including tenant_id). */
async function loadUserProfile(userId: string) {
  try {
    const { data } = await supabase
      .from('users')
      .select('id, email, full_name, role, tenant_id')
      .eq('id', userId)
      .maybeSingle();
    if (data) return data;
  } catch (err) {
    console.warn('[auth] Failed to load user profile from primary client:', err);
  }

  // Fallback to local SQLite DB (only if initialized in offline mode)
  try {
    const { data: localData } = await localDb
      .from('users')
      .select('id, email, full_name, role, tenant_id')
      .eq('id', userId)
      .maybeSingle();
    return localData;
  } catch {
    return null;
  }
}

// ─── POST /api/auth/login ─────────────────────────────────────────────────

/** Authenticate with email + password. Handles both offline and online modes. */
export async function login(req: Request, res: Response) {
  const { email, password, rememberMe = false } = req.body;

  if (!email || !password) {
    throw badRequest('Email and password are required');
  }

  const cleanEmail = email.trim().toLowerCase();

  // 1. Try Cloud Supabase authentication if available
  if (cloudSupabase) {
    try {
      // Use an isolated auth client so the shared service-role client never
      // inherits a user session (which would make RLS apply to the backend).
      const { data, error } = await createCloudAuthClient()!.auth.signInWithPassword({
        email: cleanEmail,
        password,
      });

      if (!error && data.session) {
        // Cloud login succeeded! Load profile
        const { data: cloudUser } = await cloudSupabase
          .from('users')
          .select('id, email, full_name, role, tenant_id')
          .eq('id', data.user.id)
          .maybeSingle();

        const userId = data.user.id;
        const userEmail = data.user.email || cleanEmail;
        const fullName = cloudUser?.full_name || userEmail.split('@')[0];
        const role = cloudUser?.role || 'admin';
        const tenantId = cloudUser?.tenant_id || null;

        // Block pending unverified self-service signups from logging in before OTP verification
        if (!tenantId) {
          const { data: pendingSignup } = await cloudSupabase
            .from('signup_verifications')
            .select('id')
            .eq('user_id', userId)
            .is('verified_at', null)
            .maybeSingle();

          if (pendingSignup) {
            void logActivity({
              userId,
              eventType: 'login_failed',
              metadata: { email: cleanEmail, reason: 'email_not_verified' },
              req,
            });
            res.status(403).json({
              error: {
                message: 'Please verify your email with the 6-digit code before signing in. / يرجى تفعيل بريدك الإلكتروني بكود التفعيل أولاً.',
                code: 'EMAIL_NOT_VERIFIED',
              },
            });
            return;
          }
        }

        // Check cloud tenant subscription status & expiration FIRST
        if (tenantId) {
          const { data: cloudTenant } = await cloudSupabase
            .from('tenants')
            .select('status, name, plan, expires_at, phone')
            .eq('id', tenantId)
            .maybeSingle();

          if (cloudTenant) {
            const issued = await issueSignedLicenseForTenant(tenantId).catch(() => null);
            const effStatus = issued?.license?.effective_status || cloudTenant.status;

            if (process.env.OFFLINE_MODE === 'true') {
              try {
                setActiveTenantConfig({
                  tenant_id: tenantId,
                  tenant_name: cloudTenant.name || fullName,
                  owner_email: userEmail,
                  phone: cloudTenant.phone ?? null,
                  status: effStatus,
                  plan: issued?.license?.plan || cloudTenant.plan,
                  expires_at: issued?.license?.effective_ends_at ?? cloudTenant.expires_at ?? null,
                  trial_started_at: issued?.license?.trial_started_at ?? null,
                  trial_ends_at: issued?.license?.trial_ends_at ?? null,
                  plan_ends_at: issued?.license?.plan_ends_at ?? null,
                  is_grandfathered: Boolean(issued?.license?.is_grandfathered),
                  signed_license_token: issued?.signedLicenseToken ?? null,
                  license_key_id: issued?.licenseKeyId ?? null,
                  last_server_time_at: issued?.serverTime ?? new Date().toISOString(),
                  last_successful_sync_at: issued?.serverTime ?? new Date().toISOString(),
                });
              } catch (e) {
                console.warn('[auth] Failed to update local tenant_config:', e);
              }
            }

            if (isLicenseEnforcementV2Enabled()) {
              // V2: Only blocked accounts cannot log in. Expired accounts CAN log in to view read-only data + Subscribe screen.
              if (effStatus === 'blocked' || cloudTenant.status === 'suspended') {
                res.status(403).json({
                  error: {
                    message: 'Your account has been blocked. Please contact support.',
                    code: 'ACCOUNT_BLOCKED',
                  },
                });
                return;
              }
            } else {
              // Legacy V1 behavior (LICENSE_ENFORCEMENT_V2 OFF)
              if (cloudTenant.status !== 'active' && cloudTenant.status !== 'trial') {
                res.status(403).json({
                  error: {
                    message: `Subscription ${cloudTenant.status}. Please renew your license to access the system.`,
                    code: 'SUBSCRIPTION_INACTIVE',
                  },
                });
                return;
              }

              if (isSubscriptionExpired(cloudTenant.expires_at)) {
                res.status(403).json({
                  error: {
                    message: 'Your subscription has expired. Please renew your license to access the system.',
                    code: 'SUBSCRIPTION_EXPIRED',
                  },
                });
                return;
              }
            }
          }
        }

        // Cache user credentials locally in SQLite for offline access (offline mode only)
        if (process.env.OFFLINE_MODE === 'true') {
          try {
            const db = getDb();
            const localHash = hashPassword(password);
            db.run(
              `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
               ON CONFLICT(id) DO UPDATE SET
                 email = excluded.email,
                 full_name = excluded.full_name,
                 role = excluded.role,
                 password_hash = excluded.password_hash,
                 tenant_id = excluded.tenant_id,
                 synced = 1,
                 synced_at = datetime('now')`,
              [userId, userEmail, fullName, role, localHash, tenantId]
            );
            saveDatabase();
          } catch (e) {
            console.warn('[auth] Failed to cache cloud user locally:', e);
          }
        }

        const accessToken = signToken({ id: userId, email: userEmail, role, tenant_id: tenantId });
        const refreshToken = signRefreshToken({ id: userId });
        setAuthCookies(res, accessToken, refreshToken, rememberMe);

        if (tenantId) {
          try {
            const { pullFromCloud } = require('../lib/sync-engine');
            pullFromCloud(tenantId).catch((err: any) => console.warn('[auth] Cloud login pull failed:', err.message));
          } catch { }
        }

        void logActivity({ tenantId, userId, eventType: 'login_success', metadata: { mode: 'cloud' }, req });
        void touchTenantUserActivity(tenantId, userId, { isLogin: true, req });

        res.json({
          user: { id: userId, email: userEmail, full_name: fullName, role, tenant_id: tenantId },
          token: accessToken,
          refreshToken,
        });
        return;
      }

      // Check if login failed specifically because this is an unverified pending self-service signup
      if (error) {
        const emailNorm = normalizeEmailForTrial(cleanEmail);
        const { data: pendingRow } = await cloudSupabase
          .from('signup_verifications')
          .select('id, user_id')
          .eq('email_normalized', emailNorm)
          .is('verified_at', null)
          .maybeSingle();

        if (pendingRow) {
          void logActivity({
            userId: pendingRow.user_id,
            eventType: 'login_failed',
            metadata: { email: cleanEmail, reason: 'email_not_verified' },
            req,
          });
          res.status(403).json({
            error: {
              message: 'Please verify your email with the 6-digit code before signing in. / يرجى تفعيل بريدك الإلكتروني بكود التفعيل أولاً.',
              code: 'EMAIL_NOT_VERIFIED',
            },
          });
          return;
        }
      }
    } catch (cloudErr) {
      console.warn('[auth] Cloud login error, falling back to local DB:', cloudErr);
    }
  }

  // 2. Fall back to local SQLite DB (offline mode only)
  if (process.env.OFFLINE_MODE !== 'true' && cloudSupabase) {
    void logActivity({ eventType: 'login_failed', metadata: { email: cleanEmail, mode: 'cloud' }, req });
    throw unauthorized('Invalid email or password');
  }

  const localTenantConfig = getActiveTenantConfig();

  const { data: allUsers, error: localErr } = await localDb
    .from('users')
    .select('*');

  let user = (allUsers || []).find((u: any) => u.email?.trim().toLowerCase() === cleanEmail);
  const localPasswordValid = Boolean(!localErr && user && user.password_hash && verifyPassword(password, user.password_hash));

  // Packaged Desktop helper: authenticate or refresh cloud sync_token via CLOUD_API_URL
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  const tryCloudProxyAuth = async (): Promise<
    | { ok: true; tenant: any; user: any; syncToken: string | null; license?: any; signedLicenseToken?: string | null; licenseKeyId?: string | null; serverTime?: string | null }
    | { ok: false; status?: number; body?: any }
  > => {
    if (cloudSupabase || !cloudApiUrl) return { ok: false };
    try {
      const resp = await fetch(`${cloudApiUrl}/api/auth/cloud-activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, password }),
        signal: AbortSignal.timeout(10000),
      });
      const body: any = await resp.json().catch(() => null);
      if (!resp.ok) {
        return { ok: false, status: resp.status, body };
      }
      if (!body?.tenant?.id || !body?.user?.id) return { ok: false };
      return {
        ok: true,
        tenant: body.tenant,
        user: body.user,
        syncToken: body.syncToken || null,
        license: body.license ?? null,
        signedLicenseToken: body.signedLicenseToken ?? null,
        licenseKeyId: body.licenseKeyId ?? null,
        serverTime: body.serverTime ?? null,
      };
    } catch {
      return { ok: false };
    }
  };

  if (!localPasswordValid) {
    // Allow online login on packaged Desktop for ANY valid Cloud account (new tenant, new employee, or changed password)
    const proxyRes = await tryCloudProxyAuth();
    if (proxyRes.ok) {
      const proxyEffStatus = proxyRes.license?.effective_status || proxyRes.tenant.status;
      if (isLicenseEnforcementV2Enabled()) {
        if (proxyEffStatus === 'blocked' || proxyRes.tenant.status === 'suspended') {
          res.status(403).json({
            error: {
              message: 'Your account has been blocked. Please contact support.',
              code: 'ACCOUNT_BLOCKED',
            },
          });
          return;
        }
      } else {
        if (proxyRes.tenant.status !== 'active' && proxyRes.tenant.status !== 'trial') {
          res.status(403).json({
            error: {
              message: `Subscription ${proxyRes.tenant.status}. Please renew your license to access the system.`,
              code: 'SUBSCRIPTION_INACTIVE',
            },
          });
          return;
        }
        if (isSubscriptionExpired(proxyRes.tenant.expires_at)) {
          res.status(403).json({
            error: {
              message: 'Your subscription has expired. Please renew your license to access the system.',
              code: 'SUBSCRIPTION_EXPIRED',
            },
          });
          return;
        }
      }
      const db = getDb();
      // Never downgrade an existing admin/staff sync_token when a waiter/kitchen user logs in on the same tenant
      let effectiveSyncToken = proxyRes.syncToken;
      if (
        localTenantConfig &&
        localTenantConfig.tenant_id === proxyRes.tenant.id &&
        localTenantConfig.sync_token &&
        proxyRes.user.role !== 'admin' &&
        proxyRes.user.role !== 'staff'
      ) {
        try {
          const payloadB64 = localTenantConfig.sync_token.split('.')[1];
          if (payloadB64) {
            const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
            if (decoded?.role === 'admin' || decoded?.role === 'staff') {
              effectiveSyncToken = localTenantConfig.sync_token;
            }
          }
        } catch { }
      }
      setActiveTenantConfig({
        tenant_id: proxyRes.tenant.id,
        tenant_name: proxyRes.tenant.name || cleanEmail,
        owner_email: localTenantConfig?.tenant_id === proxyRes.tenant.id ? (localTenantConfig?.owner_email || cleanEmail) : cleanEmail,
        status: proxyEffStatus,
        plan: proxyRes.license?.plan || proxyRes.tenant.plan || 'monthly_full',
        expires_at: proxyRes.license?.effective_ends_at ?? proxyRes.tenant.expires_at ?? null,
        trial_started_at: proxyRes.license?.trial_started_at ?? null,
        trial_ends_at: proxyRes.license?.trial_ends_at ?? null,
        plan_ends_at: proxyRes.license?.plan_ends_at ?? null,
        is_grandfathered: Boolean(proxyRes.license?.is_grandfathered),
        signed_license_token: proxyRes.signedLicenseToken ?? null,
        license_key_id: proxyRes.licenseKeyId ?? null,
        last_server_time_at: proxyRes.serverTime ?? new Date().toISOString(),
        last_successful_sync_at: proxyRes.serverTime ?? new Date().toISOString(),
        sync_token: effectiveSyncToken,
      }, db);
      const localHash = hashPassword(password);
      db.run(
        `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           email = excluded.email,
           full_name = excluded.full_name,
           role = excluded.role,
           password_hash = excluded.password_hash,
           tenant_id = excluded.tenant_id,
           synced = 1,
           synced_at = datetime('now')`,
        [proxyRes.user.id, cleanEmail, proxyRes.user.full_name || cleanEmail.split('@')[0], proxyRes.user.role || 'staff', localHash, proxyRes.tenant.id]
      );
      saveDatabase();
      user = {
        id: proxyRes.user.id,
        email: cleanEmail,
        full_name: proxyRes.user.full_name || cleanEmail.split('@')[0],
        role: proxyRes.user.role || 'staff',
        tenant_id: proxyRes.tenant.id,
      };
      // Pull initial tenant data cleanly before returning so first screen load has live devices/sessions/products
      try {
        const { runSync, ensureCloudSseBridge } = require('../lib/sync-engine');
        ensureCloudSseBridge();
        await Promise.race([
          runSync(),
          new Promise((resolve) => setTimeout(resolve, 6000)),
        ]);
      } catch { }
    } else if (proxyRes.status === 403 && proxyRes.body?.error) {
      res.status(403).json(proxyRes.body);
      return;
    } else {
      void logActivity({
        tenantId: user?.tenant_id ?? localTenantConfig?.tenant_id ?? null,
        userId: user?.id ?? null,
        eventType: 'login_failed',
        metadata: { email: cleanEmail, mode: 'local' },
        req,
      });
      throw unauthorized('Invalid email or password');
    }
  } else {
    // Check local subscription status for the matched local tenant
    if (localTenantConfig && (!user.tenant_id || localTenantConfig.tenant_id === user.tenant_id)) {
      if (isLicenseEnforcementV2Enabled()) {
        if (localTenantConfig.status === 'blocked' || localTenantConfig.status === 'suspended') {
          res.status(403).json({
            error: {
              message: 'Your account has been blocked. Please contact support.',
              code: 'ACCOUNT_BLOCKED',
            },
          });
          return;
        }
        // Expired accounts are allowed to log in under V2 so they can access read-only data + Subscribe screen
      } else {
        if (localTenantConfig.status !== 'active' && localTenantConfig.status !== 'trial') {
          res.status(403).json({
            error: {
              message: `Subscription ${localTenantConfig.status}. Please renew your license to access the system.`,
              code: 'SUBSCRIPTION_INACTIVE',
            },
          });
          return;
        }
        if (isSubscriptionExpired(localTenantConfig.expires_at)) {
          res.status(403).json({
            error: {
              message: 'Your subscription has expired. Please renew your license to access the system.',
              code: 'SUBSCRIPTION_EXPIRED',
            },
          });
          return;
        }
      }
    }

    // Always refresh desktop sync_token in background when an admin/staff signs in (upgrades any prior waiter/kitchen sync_token)
    const shouldRefreshProxyToken =
      !localTenantConfig ||
      !localTenantConfig.sync_token ||
      localTenantConfig.tenant_id !== user.tenant_id ||
      user.role === 'admin' ||
      user.role === 'staff';
    if (!cloudSupabase && cloudApiUrl && shouldRefreshProxyToken) {
      // Existing upgraded Desktop terminal missing sync_token (or switching local user): bootstrap sync_token cleanly
      void tryCloudProxyAuth().then((proxyRes) => {
        if (proxyRes.ok && proxyRes.syncToken) {
          const db = getDb();
          setActiveTenantConfig({
            tenant_id: proxyRes.tenant.id,
            tenant_name: proxyRes.tenant.name || localTenantConfig?.tenant_name || cleanEmail,
            owner_email: cleanEmail,
            status: proxyRes.license?.effective_status || proxyRes.tenant.status,
            plan: proxyRes.license?.plan || proxyRes.tenant.plan || localTenantConfig?.plan || 'monthly_full',
            expires_at: proxyRes.license?.effective_ends_at ?? proxyRes.tenant.expires_at ?? null,
            trial_started_at: proxyRes.license?.trial_started_at ?? localTenantConfig?.trial_started_at ?? null,
            trial_ends_at: proxyRes.license?.trial_ends_at ?? localTenantConfig?.trial_ends_at ?? null,
            plan_ends_at: proxyRes.license?.plan_ends_at ?? localTenantConfig?.plan_ends_at ?? null,
            is_grandfathered: Boolean(proxyRes.license?.is_grandfathered ?? localTenantConfig?.is_grandfathered),
            signed_license_token: proxyRes.signedLicenseToken ?? localTenantConfig?.signed_license_token ?? null,
            license_key_id: proxyRes.licenseKeyId ?? localTenantConfig?.license_key_id ?? null,
            last_server_time_at: proxyRes.serverTime ?? new Date().toISOString(),
            last_successful_sync_at: proxyRes.serverTime ?? new Date().toISOString(),
            sync_token: proxyRes.syncToken,
          }, db);
          try {
            const { runSync, ensureCloudSseBridge } = require('../lib/sync-engine');
            ensureCloudSseBridge();
            runSync().catch((err: any) => console.warn('[auth] Post-bootstrap sync failed:', err?.message || err));
          } catch { }
        }
      });
    }
  }

  // FIX: Include tenant_id in token so each café only sees its own data
  const accessToken = signToken({ id: user.id, email: user.email, role: user.role, tenant_id: user.tenant_id ?? null });
  const refreshToken = signRefreshToken({ id: user.id });
  setAuthCookies(res, accessToken, refreshToken, rememberMe);

  if (user.tenant_id) {
    try {
      const { pullFromCloud, runSync } = require('../lib/sync-engine');
      if (!cloudSupabase && cloudApiUrl) {
        runSync().catch((err: any) => console.warn('[auth] Proxy login sync failed:', err?.message || err));
      } else {
        pullFromCloud(user.tenant_id).catch((err: any) => console.warn('[auth] Local login pull failed:', err.message));
      }
    } catch { }
  }

  void logActivity({
    tenantId: user.tenant_id ?? localTenantConfig?.tenant_id ?? null,
    userId: user.id,
    eventType: 'login_success',
    metadata: { mode: 'local' },
    req,
  });

  res.json({
    user: {
      id: user.id,
      email: user.email,
      full_name: user.full_name ?? user.email.split('@')[0],
      role: user.role,
      tenant_id: user.tenant_id ?? null,
    },
    token: accessToken,
    refreshToken,
  });
}

// ─── GET /api/auth/public-config ─────────────────────────────────────────

/** Returns public commercial config (pricing plans, WhatsApp numbers, trial length), public Ed25519 keys, & feature flag state. */
export async function getPublicConfig(_req: Request, res: Response): Promise<void> {
  const commercial = await getCommercialConfig();
  res.json({
    commercial,
    publicKeys: getPublicKeyMap(),
    licenseEnforcementV2: isLicenseEnforcementV2Enabled(),
    serverTime: new Date().toISOString(),
  });
}

// ─── GET /api/auth/license ───────────────────────────────────────────────

/**
 * Returns the authenticated tenant's authoritative license state, signed
 * Ed25519 token (when configured), and public commercial config.
 */
export async function getMyLicense(req: Request, res: Response): Promise<void> {
  const tenantId = req.user?.tenant_id;
  const commercial = await getCommercialConfig();
  const licensingCfg = await getLicensingConfig();
  const v2Enabled = isLicenseEnforcementV2Enabled();

  if (!tenantId) {
    res.json({
      license: null,
      signedLicenseToken: null,
      licenseKeyId: null,
      commercial,
      publicKeys: getPublicKeyMap(),
      licenseEnforcementV2: v2Enabled,
      serverTime: new Date().toISOString(),
    });
    return;
  }

  if (process.env.OFFLINE_MODE === 'true' && !cloudSupabase) {
    const cfg = getActiveTenantConfig();
    const evaluated = evaluateLocalOfflineLicense(cfg, licensingCfg);
    res.json({
      license: {
        tenant_id: cfg?.tenant_id ?? tenantId,
        status: evaluated.status,
        effective_status: evaluated.status,
        read_only: evaluated.readOnly,
        blocked_all: evaluated.blockedAll,
        code: evaluated.code ?? null,
        message: evaluated.message ?? null,
        plan: cfg?.plan ?? evaluated.plan ?? 'trial',
        trial_started_at: cfg?.trial_started_at ?? null,
        trial_ends_at: cfg?.trial_ends_at ?? null,
        plan_ends_at: cfg?.plan_ends_at ?? null,
        effective_ends_at: evaluated.expiresAt ?? cfg?.expires_at ?? null,
        days_remaining: evaluated.daysRemaining ?? null,
        max_offline_days: evaluated.maxOfflineDays ?? licensingCfg.max_offline_days,
        offline_days_used: evaluated.offlineDaysUsed ?? 0,
        is_grandfathered: Boolean(cfg?.is_grandfathered),
        tenant_name: cfg?.tenant_name ?? null,
        owner_email: cfg?.owner_email ?? null,
        phone: cfg?.phone ?? null,
      },
      signedLicenseToken: cfg?.signed_license_token ?? null,
      licenseKeyId: cfg?.license_key_id ?? null,
      commercial,
      publicKeys: getPublicKeyMap(),
      licenseEnforcementV2: v2Enabled,
      serverTime: new Date().toISOString(),
    });
    return;
  }

  const issued = await issueSignedLicenseForTenant(tenantId);
  if (!issued) {
    res.json({
      license: null,
      signedLicenseToken: null,
      licenseKeyId: null,
      commercial,
      publicKeys: getPublicKeyMap(),
      licenseEnforcementV2: v2Enabled,
      serverTime: new Date().toISOString(),
    });
    return;
  }

  const { data: tenantInfo } = cloudSupabase
    ? await cloudSupabase
      .from('tenants')
      .select('name, owner_email, phone')
      .eq('id', tenantId)
      .maybeSingle()
    : { data: null };

  res.json({
    license: {
      ...issued.license,
      read_only: issued.license.effective_status === 'expired',
      blocked_all: issued.license.effective_status === 'blocked',
      tenant_name: tenantInfo?.name ?? null,
      owner_email: tenantInfo?.owner_email ?? null,
      phone: tenantInfo?.phone ?? null,
    },
    signedLicenseToken: issued.signedLicenseToken,
    licenseKeyId: issued.licenseKeyId,
    commercial,
    publicKeys: getPublicKeyMap(),
    licenseEnforcementV2: v2Enabled,
    serverTime: issued.serverTime,
  });
}

// ─── POST /api/auth/signup ────────────────────────────────────────────────

/**
 * Self-service registration Step 1:
 * Validates Egyptian mobile number, rejects disposable email domains,
 * creates a PENDING unverified Supabase Auth user (cannot log in yet),
 * stores HMAC-hashed 6-digit OTP in `signup_verifications`, and sends
 * the verification email via configured SMTP.
 *
 * Tenant creation + trial start happen ONLY after OTP verification.
 */
export async function signup(req: Request, res: Response): Promise<void> {
  const { email, password, fullName, cafeName, phone, deviceId } = req.body;
  const telemetry = extractRequestTelemetry(req);
  const resolvedDeviceId = (typeof deviceId === 'string' && deviceId.trim()) || telemetry.deviceId || null;

  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanFullName = String(fullName || '').trim();
  const cleanCafeName = String(cafeName || '').trim();

  // 1. Validate Egyptian mobile number (required)
  const phoneCheck = validateAndNormalizeEgyptianPhone(phone);
  if (!phoneCheck.valid || !phoneCheck.normalized) {
    res.status(400).json({
      error: {
        message: `${phoneCheck.errorAr} / ${phoneCheck.errorEn}`,
        messageAr: phoneCheck.errorAr,
        messageEn: phoneCheck.errorEn,
        code: 'INVALID_PHONE',
      },
    });
    return;
  }

  // 2. Reject disposable / temporary email domains
  if (await isDisposableEmail(cleanEmail)) {
    res.status(400).json({
      error: {
        message: 'يرجى استخدام بريد إلكتروني حقيقي (البريد المؤقت غير مسموح). / Please use a permanent email address (disposable email domains are not allowed).',
        code: 'DISPOSABLE_EMAIL_NOT_ALLOWED',
      },
    });
    return;
  }

  // 3. Packaged Desktop proxy path (no service-role key on desktop)
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudSupabase && cloudApiUrl) {
    const forwardHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (resolvedDeviceId) forwardHeaders['X-Device-Id'] = resolvedDeviceId;
    if (telemetry.appVersion) forwardHeaders['X-App-Version'] = telemetry.appVersion;
    if (telemetry.deviceInfo) forwardHeaders['X-Device-Info'] = telemetry.deviceInfo;

    const resp = await fetch(`${cloudApiUrl}/api/auth/signup`, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify({
        email: cleanEmail,
        password,
        fullName: cleanFullName,
        cafeName: cleanCafeName,
        phone: phoneCheck.original,
        deviceId: resolvedDeviceId ?? undefined,
      }),
    });
    const body: any = await resp.json().catch(() => ({}));
    res.status(resp.status).json(body);
    return;
  }

  if (!cloudSupabase) {
    res.status(503).json({
      error: {
        message: 'التسجيل يتطلب اتصالاً بالإنترنت والسيرفر السحابي. / Registration requires an active cloud connection.',
        code: 'CLOUD_UNAVAILABLE',
      },
    });
    return;
  }

  // 4. Opportunistic background cleanup of stale >24h unverified signups
  void cleanupStaleUnverifiedSignups();

  // 5. Enforce per-IP hourly OTP limit (max 5 codes / IP / hour)
  if (isIpOtpRateLimited(telemetry.ip)) {
    res.status(429).json({
      error: {
        message: 'تم تجاوز الحد المسموح لرموز التحقق. يرجى المحاولة بعد ساعة. / Too many verification requests. Please try again later.',
        code: 'OTP_RATE_LIMITED',
      },
    });
    return;
  }

  const emailNormalized = normalizeEmailForTrial(cleanEmail);

  // 6. Check if a verified account / tenant already owns this exact email
  const [existingTenantRes, existingUserRes] = await Promise.all([
    cloudSupabase.from('tenants').select('id').eq('owner_email', cleanEmail).maybeSingle(),
    cloudSupabase.from('users').select('id, tenant_id').eq('email', cleanEmail).maybeSingle(),
  ]);

  if (existingTenantRes.data || existingUserRes.data?.tenant_id) {
    // Generic message so we avoid confirming sensitive account state while remaining helpful
    res.status(409).json({
      error: {
        message: 'تعذر إكمال التسجيل. إذا كان لديك حساب بالفعل، يرجى تسجيل الدخول. / Unable to complete registration. If you already have an account, please sign in.',
        code: 'SIGNUP_UNAVAILABLE',
      },
    });
    return;
  }

  // 7. Check existing pending verification for this normalized email
  const { data: existingPending } = await cloudSupabase
    .from('signup_verifications')
    .select('*')
    .eq('email_normalized', emailNormalized)
    .is('verified_at', null)
    .maybeSingle();

  const throttle = evaluateEmailOtpThrottle(existingPending);
  if (!throttle.allowed) {
    const code = throttle.reason === 'cooldown' ? 'OTP_COOLDOWN' : 'OTP_RATE_LIMITED';
    const message =
      throttle.reason === 'cooldown'
        ? `يرجى الانتظار ${throttle.retryAfterSeconds} ثانية قبل طلب كود جديد. / Please wait ${throttle.retryAfterSeconds} seconds before requesting a new code.`
        : 'تم الوصول للحد الأقصى لإرسال أكواد التحقق خلال الساعة. يرجى المحاولة لاحقاً. / Maximum verification codes per hour reached. Please try again later.';
    res.status(429).json({
      error: {
        message,
        code,
        retryAfterSeconds: throttle.retryAfterSeconds,
      },
    });
    return;
  }

  // 8. Create or update PENDING unverified auth user in Supabase Auth (passwords stay in Supabase Auth only)
  let userId: string;
  let createdNewAuthUser = false;

  if (existingPending?.user_id) {
    userId = existingPending.user_id;
    const { error: updAuthErr } = await cloudSupabase.auth.admin.updateUserById(userId, {
      password,
      user_metadata: { full_name: cleanFullName, pending_signup: true },
    });
    if (updAuthErr) {
      res.status(400).json({
        error: {
          message: 'تعذر تحديث بيانات التسجيل. يرجى المحاولة مرة أخرى. / Unable to complete registration. Please try again.',
          code: 'SIGNUP_FAILED',
        },
      });
      return;
    }
  } else {
    const { data: authData, error: authErr } = await cloudSupabase.auth.admin.createUser({
      email: cleanEmail,
      password,
      email_confirm: false,
      user_metadata: { full_name: cleanFullName, pending_signup: true },
    });

    if (authErr || !authData?.user) {
      res.status(400).json({
        error: {
          message: 'تعذر إكمال التسجيل. إذا كان لديك حساب بالفعل، يرجى تسجيل الدخول. / Unable to complete registration. If you already have an account, please sign in.',
          code: 'SIGNUP_FAILED',
        },
      });
      return;
    }
    userId = authData.user.id;
    createdNewAuthUser = true;
  }

  // 9. Generate 6-digit OTP, store ONLY HMAC hash in signup_verifications, and send via SMTP
  const otpCode = generateOtpCode();
  const codeHash = hashOtpCode(emailNormalized, otpCode);
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + OTP_EXPIRY_MS).toISOString();

  const { error: upsertErr } = await cloudSupabase
    .from('signup_verifications')
    .upsert(
      {
        user_id: userId,
        email: cleanEmail,
        email_normalized: emailNormalized,
        full_name: cleanFullName,
        cafe_name: cleanCafeName,
        phone: phoneCheck.original,
        phone_normalized: phoneCheck.normalized,
        device_fingerprint: resolvedDeviceId,
        code_hash: codeHash,
        expires_at: expiresAtIso,
        attempts: 0,
        send_count_hour: throttle.nextSendCount,
        send_window_start: throttle.nextWindowStartIso,
        last_sent_at: nowIso,
        verified_at: null,
        signup_ip: telemetry.ip,
        app_version: telemetry.appVersion,
        device_info: telemetry.deviceInfo,
        updated_at: nowIso,
      },
      { onConflict: 'email_normalized' }
    );

  if (upsertErr) {
    if (createdNewAuthUser) {
      await cloudSupabase.auth.admin.deleteUser(userId).catch(() => { });
    }
    throw badRequest('Unable to initiate verification. Please try again.');
  }

  try {
    await sendSignupOtpEmail({
      to: cleanEmail,
      fullName: cleanFullName,
      cafeName: cleanCafeName,
      code: otpCode,
      expiresMinutes: OTP_EXPIRY_MINUTES,
    });
    recordIpOtpSend(telemetry.ip);
  } catch (mailErr: any) {
    console.error('[signup] SMTP delivery failed:', mailErr?.message || mailErr);
    if (createdNewAuthUser) {
      try { await cloudSupabase.from('signup_verifications').delete().eq('user_id', userId); } catch { }
      try { await cloudSupabase.auth.admin.deleteUser(userId); } catch { }
    }
    res.status(503).json({
      error: {
        message: 'تعذر إرسال بريد كود التفعيل حالياً. يرجى المحاولة مرة أخرى بعد قليل. / Failed to deliver verification email. Please try again shortly.',
        code: 'EMAIL_DELIVERY_FAILED',
      },
    });
    return;
  }

  void logActivity({
    userId,
    eventType: 'signup_otp_sent',
    metadata: { email: cleanEmail, cafe_name: cleanCafeName },
    req,
  });

  res.status(202).json({
    requiresVerification: true,
    email: cleanEmail,
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    message: 'تم إرسال كود التفعيل المكون من 6 أرقام إلى بريدك الإلكتروني. / A 6-digit verification code has been sent to your email.',
  });
}

// ─── POST /api/auth/signup/verify-otp ────────────────────────────────────

/**
 * Self-service registration Step 2:
 * Verifies the 6-digit OTP in constant time (10 min expiry, max 5 attempts),
 * confirms the Supabase Auth user, and runs `complete_verified_signup_atomic`
 * to atomically create tenant + license + owner admin + trial registry entry.
 */
export async function verifySignupOtp(req: Request, res: Response): Promise<void> {
  const { email, code, password, deviceId } = req.body;
  const telemetry = extractRequestTelemetry(req);
  const resolvedDeviceId = (typeof deviceId === 'string' && deviceId.trim()) || telemetry.deviceId || null;
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanCode = String(code || '').trim();

  // Packaged Desktop proxy path
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudSupabase && cloudApiUrl) {
    const forwardHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (resolvedDeviceId) forwardHeaders['X-Device-Id'] = resolvedDeviceId;
    if (telemetry.appVersion) forwardHeaders['X-App-Version'] = telemetry.appVersion;
    if (telemetry.deviceInfo) forwardHeaders['X-Device-Info'] = telemetry.deviceInfo;

    const resp = await fetch(`${cloudApiUrl}/api/auth/signup/verify-otp`, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify({
        email: cleanEmail,
        code: cleanCode,
        deviceId: resolvedDeviceId ?? undefined,
      }),
    });
    const body: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      res.status(resp.status).json(body);
      return;
    }

    // Cache verified tenant + user locally in SQLite so Desktop is immediately ready offline
    if (process.env.OFFLINE_MODE === 'true' && body?.user && body?.tenant) {
      try {
        const db = getDb();
        setActiveTenantConfig({
          tenant_id: body.tenant.id,
          tenant_name: body.tenant.name,
          owner_email: body.user.email,
          phone: body.tenant.phone ?? null,
          status: body.license?.status || body.tenant.status || 'trial',
          plan: body.license?.plan || body.tenant.plan || 'trial',
          expires_at: body.license?.trial_ends_at || body.license?.plan_ends_at || body.tenant.expires_at || null,
          trial_started_at: body.license?.trial_started_at ?? null,
          trial_ends_at: body.license?.trial_ends_at ?? null,
          plan_ends_at: body.license?.plan_ends_at ?? null,
          is_grandfathered: false,
          signed_license_token: body.signedLicenseToken ?? null,
          license_key_id: body.licenseKeyId ?? null,
          last_server_time_at: body.serverTime ?? new Date().toISOString(),
          last_successful_sync_at: body.serverTime ?? new Date().toISOString(),
          sync_token: body.syncToken ?? body.token ?? null,
        });

        const localHash = typeof password === 'string' && password.length > 0 ? hashPassword(password) : null;
        db.run(
          `INSERT INTO users (id, email, full_name, role, password_hash, phone, tenant_id, synced, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET
             email = excluded.email,
             full_name = excluded.full_name,
             role = excluded.role,
             password_hash = COALESCE(excluded.password_hash, users.password_hash),
             phone = COALESCE(excluded.phone, users.phone),
             tenant_id = excluded.tenant_id,
             synced = 1,
             synced_at = datetime('now')`,
          [
            body.user.id,
            body.user.email,
            body.user.full_name,
            body.user.role || 'admin',
            localHash,
            body.tenant.phone ?? null,
            body.tenant.id,
          ]
        );
        saveDatabase();
        try {
          const { ensureCloudSseBridge } = require('../lib/sync-engine');
          ensureCloudSseBridge();
        } catch { }

        const localAccessToken = signToken({
          id: body.user.id,
          email: body.user.email,
          role: body.user.role || 'admin',
          tenant_id: body.tenant.id,
        });
        const localRefreshToken = signRefreshToken({ id: body.user.id });
        setAuthCookies(res, localAccessToken, localRefreshToken, false);

        res.status(201).json({
          ...body,
          token: localAccessToken,
          refreshToken: localRefreshToken,
        });
        return;
      } catch (cacheErr: any) {
        console.warn('[signup] Failed to cache verified desktop signup locally:', cacheErr?.message || cacheErr);
      }
    }

    res.status(resp.status).json(body);
    return;
  }

  if (!cloudSupabase) {
    res.status(503).json({
      error: {
        message: 'Cloud connection not configured.',
        code: 'CLOUD_UNAVAILABLE',
      },
    });
    return;
  }

  const emailNormalized = normalizeEmailForTrial(cleanEmail);

  const { data: pending, error: fetchErr } = await cloudSupabase
    .from('signup_verifications')
    .select('*')
    .eq('email_normalized', emailNormalized)
    .is('verified_at', null)
    .maybeSingle();

  if (fetchErr || !pending) {
    res.status(400).json({
      error: {
        message: 'كود التفعيل غير صحيح أو منتهي الصلاحية. / Invalid or expired verification code.',
        code: 'OTP_INVALID',
      },
    });
    return;
  }

  // Enforce max 5 failed attempts
  if ((pending.attempts || 0) >= OTP_MAX_ATTEMPTS) {
    res.status(400).json({
      error: {
        message: 'تم تجاوز الحد الأقصى للمحاولات الخاطئة. يرجى طلب كود تفعيل جديد. / Too many incorrect attempts. Please request a new verification code.',
        code: 'OTP_MAX_ATTEMPTS',
      },
    });
    return;
  }

  // Enforce 10-minute code expiry
  const expiresMs = new Date(pending.expires_at).getTime();
  if (Number.isNaN(expiresMs) || Date.now() > expiresMs) {
    res.status(400).json({
      error: {
        message: 'انتهت صلاحية كود التفعيل. يرجى طلب كود جديد. / Verification code has expired. Please request a new code.',
        code: 'OTP_EXPIRED',
      },
    });
    return;
  }

  // Constant-time hash comparison
  const isCodeValid = verifyOtpCodeHash(emailNormalized, cleanCode, pending.code_hash);
  if (!isCodeValid) {
    const nextAttempts = (pending.attempts || 0) + 1;
    await cloudSupabase
      .from('signup_verifications')
      .update({ attempts: nextAttempts, updated_at: new Date().toISOString() })
      .eq('id', pending.id);

    void logActivity({
      userId: pending.user_id,
      eventType: 'signup_otp_failed',
      metadata: { email: cleanEmail, attempts: nextAttempts },
      req,
    });

    if (nextAttempts >= OTP_MAX_ATTEMPTS) {
      res.status(400).json({
        error: {
          message: 'تم تجاوز الحد الأقصى للمحاولات الخاطئة. يرجى طلب كود تفعيل جديد. / Too many incorrect attempts. Please request a new verification code.',
          code: 'OTP_MAX_ATTEMPTS',
        },
      });
      return;
    }

    res.status(400).json({
      error: {
        message: 'كود التفعيل غير صحيح أو منتهي الصلاحية. / Invalid or expired verification code.',
        code: 'OTP_INVALID',
        remainingAttempts: OTP_MAX_ATTEMPTS - nextAttempts,
      },
    });
    return;
  }

  // Confirm email in Supabase Auth before atomic tenant creation
  const { error: confirmErr } = await cloudSupabase.auth.admin.updateUserById(pending.user_id, {
    email_confirm: true,
    user_metadata: { full_name: pending.full_name, pending_signup: false },
  });

  if (confirmErr) {
    console.error('[signup] Failed to confirm user email in Supabase Auth:', confirmErr.message);
    throw badRequest('Unable to verify account right now. Please try again.');
  }

  const licensingCfg = await getLicensingConfig();
  const effectiveDevice = resolvedDeviceId || pending.device_fingerprint || null;

  const { data: rpcResult, error: rpcErr } = await cloudSupabase.rpc('complete_verified_signup_atomic', {
    p_user_id: pending.user_id,
    p_email: pending.email,
    p_email_normalized: pending.email_normalized,
    p_full_name: pending.full_name,
    p_cafe_name: pending.cafe_name,
    p_phone: pending.phone,
    p_phone_normalized: pending.phone_normalized,
    p_device_fingerprint: effectiveDevice,
    p_trial_days: licensingCfg.trial_days,
    p_block_duplicate_device: licensingCfg.block_duplicate_device_trial,
    p_block_duplicate_phone: licensingCfg.block_duplicate_phone_trial,
    p_ip: telemetry.ip || pending.signup_ip || null,
    p_app_version: telemetry.appVersion || pending.app_version || null,
    p_device_info: telemetry.deviceInfo || pending.device_info || null,
  });

  if (rpcErr || !rpcResult?.tenant_id) {
    console.error('[signup] Atomic tenant creation failed after OTP verify:', rpcErr?.message || rpcResult);
    // Revert email_confirm back to false so unprovisioned user cannot log in
    await cloudSupabase.auth.admin
      .updateUserById(pending.user_id, { email_confirm: false })
      .catch(() => { });
    throw badRequest('Account setup failed. Please try verifying again.');
  }

  const tenantId = rpcResult.tenant_id as string;
  const licenseStatus = rpcResult.status as string;
  const trialStartedAt = rpcResult.trial_started_at ?? null;
  const trialEndsAt = rpcResult.trial_ends_at ?? null;
  const planEndsAt = rpcResult.plan_ends_at ?? null;
  const trialBlocked = Boolean(rpcResult.trial_blocked);
  const issued = await issueSignedLicenseForTenant(tenantId).catch(() => null);
  const nowIso = issued?.serverTime || new Date().toISOString();

  // If running in local hybrid offline mode with cloudSupabase set, mirror locally too
  if (process.env.OFFLINE_MODE === 'true') {
    try {
      const db = getDb();
      setActiveTenantConfig({
        tenant_id: tenantId,
        tenant_name: pending.cafe_name,
        owner_email: pending.email,
        phone: pending.phone,
        status: licenseStatus,
        plan: 'trial',
        expires_at: trialEndsAt,
        trial_started_at: trialStartedAt,
        trial_ends_at: trialEndsAt,
        plan_ends_at: planEndsAt,
        is_grandfathered: false,
        signed_license_token: issued?.signedLicenseToken ?? null,
        license_key_id: issued?.licenseKeyId ?? null,
        last_server_time_at: nowIso,
        last_successful_sync_at: nowIso,
      });
      const localHash = typeof password === 'string' && password.length > 0 ? hashPassword(password) : null;
      db.run(
        `INSERT OR REPLACE INTO users (id, email, full_name, role, password_hash, phone, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [pending.user_id, pending.email, pending.full_name, 'admin', localHash, pending.phone, tenantId]
      );
      saveDatabase();
    } catch (e: any) {
      console.warn('[signup] Failed to mirror verified user into local SQLite:', e?.message || e);
    }
  }

  const accessToken = signToken({
    id: pending.user_id,
    email: pending.email,
    role: 'admin',
    tenant_id: tenantId,
  });
  const syncToken = signSyncToken({
    id: pending.user_id,
    email: pending.email,
    role: 'admin',
    tenant_id: tenantId,
  });
  const refreshToken = signRefreshToken({ id: pending.user_id });
  setAuthCookies(res, accessToken, refreshToken, false);

  res.status(201).json({
    message: trialBlocked
      ? 'تم تفعيل حسابك. تم استخدام الفترة التجريبية مسبقاً، يرجى الاشتراك لتفعيل النظام. / Account verified. Free trial was already used; please subscribe to activate.'
      : 'تم تفعيل حسابك وبدء الفترة التجريبية المجانية بنجاح! / Account verified and free trial started!',
    user: {
      id: pending.user_id,
      email: pending.email,
      full_name: pending.full_name,
      role: 'admin',
      tenant_id: tenantId,
    },
    tenant: {
      id: tenantId,
      name: pending.cafe_name,
      owner_email: pending.email,
      phone: pending.phone,
      status: licenseStatus,
      plan: 'trial',
      expires_at: trialEndsAt,
    },
    license: {
      status: licenseStatus,
      plan: 'trial',
      trial_started_at: trialStartedAt,
      trial_ends_at: trialEndsAt,
      plan_ends_at: planEndsAt,
      is_grandfathered: false,
    },
    signedLicenseToken: issued?.signedLicenseToken ?? null,
    licenseKeyId: issued?.licenseKeyId ?? null,
    trialBlocked,
    serverTime: nowIso,
    token: accessToken,
    syncToken,
    refreshToken,
  });
}

// ─── POST /api/auth/signup/resend-otp ────────────────────────────────────

/** Resends a fresh 6-digit OTP code respecting 60s cooldown and 5/hr caps. */
export async function resendSignupOtp(req: Request, res: Response): Promise<void> {
  const { email } = req.body;
  const telemetry = extractRequestTelemetry(req);
  const cleanEmail = String(email || '').trim().toLowerCase();

  // Packaged Desktop proxy path
  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
  if (!cloudSupabase && cloudApiUrl) {
    const resp = await fetch(`${cloudApiUrl}/api/auth/signup/resend-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail }),
    });
    const body: any = await resp.json().catch(() => ({}));
    res.status(resp.status).json(body);
    return;
  }

  if (!cloudSupabase) {
    res.status(503).json({
      error: { message: 'Cloud connection not configured.', code: 'CLOUD_UNAVAILABLE' },
    });
    return;
  }

  if (isIpOtpRateLimited(telemetry.ip)) {
    res.status(429).json({
      error: {
        message: 'تم تجاوز الحد المسموح لرموز التحقق. يرجى المحاولة بعد ساعة. / Too many verification requests. Please try again later.',
        code: 'OTP_RATE_LIMITED',
      },
    });
    return;
  }

  const emailNormalized = normalizeEmailForTrial(cleanEmail);
  const { data: pending } = await cloudSupabase
    .from('signup_verifications')
    .select('*')
    .eq('email_normalized', emailNormalized)
    .is('verified_at', null)
    .maybeSingle();

  // Generic success response if no pending verification exists (prevents enumeration)
  if (!pending) {
    res.json({
      message: 'إذا كان هناك طلب تسجيل قيد التفعيل، تم إرسال كود جديد إلى بريدك الإلكتروني. / If a pending registration exists, a new verification code has been sent.',
      resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    });
    return;
  }

  const throttle = evaluateEmailOtpThrottle(pending);
  if (!throttle.allowed) {
    const code = throttle.reason === 'cooldown' ? 'OTP_COOLDOWN' : 'OTP_RATE_LIMITED';
    const message =
      throttle.reason === 'cooldown'
        ? `يرجى الانتظار ${throttle.retryAfterSeconds} ثانية قبل إعادة الإرسال. / Please wait ${throttle.retryAfterSeconds} seconds before resending.`
        : 'تم الوصول للحد الأقصى لإرسال أكواد التحقق خلال الساعة. يرجى المحاولة لاحقاً. / Maximum verification codes per hour reached.';
    res.status(429).json({
      error: {
        message,
        code,
        retryAfterSeconds: throttle.retryAfterSeconds,
      },
    });
    return;
  }

  const otpCode = generateOtpCode();
  const codeHash = hashOtpCode(emailNormalized, otpCode);
  const nowIso = new Date().toISOString();
  const expiresAtIso = new Date(Date.now() + OTP_EXPIRY_MS).toISOString();

  const { error: updErr } = await cloudSupabase
    .from('signup_verifications')
    .update({
      code_hash: codeHash,
      expires_at: expiresAtIso,
      attempts: 0,
      send_count_hour: throttle.nextSendCount,
      send_window_start: throttle.nextWindowStartIso,
      last_sent_at: nowIso,
      updated_at: nowIso,
    })
    .eq('id', pending.id);

  if (updErr) {
    throw badRequest('Unable to resend verification code. Please try again.');
  }

  try {
    await sendSignupOtpEmail({
      to: pending.email,
      fullName: pending.full_name,
      cafeName: pending.cafe_name,
      code: otpCode,
      expiresMinutes: OTP_EXPIRY_MINUTES,
    });
    recordIpOtpSend(telemetry.ip);
  } catch (mailErr: any) {
    console.error('[signup] SMTP resend failed:', mailErr?.message || mailErr);
    res.status(503).json({
      error: {
        message: 'تعذر إرسال بريد كود التفعيل حالياً. / Failed to deliver verification email.',
        code: 'EMAIL_DELIVERY_FAILED',
      },
    });
    return;
  }

  void logActivity({
    userId: pending.user_id,
    eventType: 'signup_otp_sent',
    metadata: { email: pending.email, resend: true },
    req,
  });

  res.json({
    message: 'تم إرسال كود تفعيل جديد إلى بريدك الإلكتروني. / A new verification code has been sent to your email.',
    expiresInSeconds: OTP_EXPIRY_MINUTES * 60,
    resendCooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
  });
}

// ─── POST /api/auth/logout ────────────────────────────────────────────────

/** Sign out the current user and clear auth cookies. */
export async function logout(req: Request, res: Response) {
  clearAuthCookies(res);
  res.json({ message: 'Logged out successfully.' });
}

// ─── POST /api/auth/refresh ───────────────────────────────────────────────

/** Silently refresh the access token using the refresh token cookie. */
export async function refresh(req: Request, res: Response) {
  const refreshToken =
    req.cookies?.['sb-refresh-token'] ||
    req.body?.refreshToken ||
    (req.headers['x-refresh-token'] as string);
  if (!refreshToken) {
    clearAuthCookies(res);
    throw unauthorized('No refresh token');
  }

  let userId = '';

  // 1. Try local refresh token verification first (since login/signup issue local tokens)
  try {
    const decoded = verifyRefreshToken(refreshToken);
    userId = decoded.id;
  } catch {
    // 2. If local verification fails, try Supabase Cloud refresh if available
    if (cloudSupabase) {
      try {
        const { data, error } = await createCloudAuthClient()!.auth.refreshSession({
          refresh_token: refreshToken,
        });
        if (!error && data?.session) {
          userId = data.session.user.id;
        }
      } catch {
        // Ignore
      }
    }
  }

  if (!userId) {
    clearAuthCookies(res);
    throw unauthorized('Session expired. Please log in again.');
  }

  const profile = await loadUserProfile(userId);
  if (!profile) {
    clearAuthCookies(res);
    throw unauthorized('User profile not found.');
  }

  // SECURITY: Verify tenant subscription is still valid before minting new tokens
  const profileTenantId = (profile as any).tenant_id ?? null;
  if (process.env.OFFLINE_MODE === 'true') {
    const localCfg = getActiveTenantConfig();
    if (isLicenseEnforcementV2Enabled()) {
      if (localCfg && (localCfg.status === 'blocked' || localCfg.status === 'suspended')) {
        clearAuthCookies(res);
        res.status(403).json({
          error: { message: 'Your account has been blocked. Please contact support.', code: 'ACCOUNT_BLOCKED' },
        });
        return;
      }
    } else if (localCfg && ((localCfg.status !== 'active' && localCfg.status !== 'trial') || isSubscriptionExpired(localCfg.expires_at))) {
      clearAuthCookies(res);
      res.status(403).json({
        error: {
          message: 'Your subscription is inactive or expired. Please renew your license.',
          code: 'SUBSCRIPTION_INACTIVE',
        },
      });
      return;
    }
  } else if (cloudSupabase && profileTenantId) {
    const { data: cloudTenant } = await cloudSupabase
      .from('tenants')
      .select('status, expires_at')
      .eq('id', profileTenantId)
      .maybeSingle();

    if (isLicenseEnforcementV2Enabled()) {
      if (cloudTenant && (cloudTenant.status === 'blocked' || cloudTenant.status === 'suspended')) {
        clearAuthCookies(res);
        res.status(403).json({
          error: { message: 'Your account has been blocked. Please contact support.', code: 'ACCOUNT_BLOCKED' },
        });
        return;
      }
    } else if (cloudTenant && ((cloudTenant.status !== 'active' && cloudTenant.status !== 'trial') || isSubscriptionExpired(cloudTenant.expires_at))) {
      clearAuthCookies(res);
      res.status(403).json({
        error: {
          message: 'Your subscription is inactive or expired. Please renew your license.',
          code: 'SUBSCRIPTION_INACTIVE',
        },
      });
      return;
    }
  }

  const newAccessToken = signToken({ id: profile.id, email: profile.email, role: profile.role, tenant_id: profileTenantId });
  const newRefreshToken = signRefreshToken({ id: profile.id });

  const remember = !!req.cookies?.['sb-refresh-token'];
  setAuthCookies(res, newAccessToken, newRefreshToken, remember);

  res.json({
    user: {
      id: profile.id,
      email: profile.email,
      full_name: profile.full_name ?? profile.email.split('@')[0],
      role: profile.role,
      tenant_id: profileTenantId,
    },
    token: newAccessToken,
    refreshToken: newRefreshToken,
  });
}

// ─── GET /api/auth/me ─────────────────────────────────────────────────────

/** Return the authenticated user's profile. */
export async function me(req: Request, res: Response) {
  const profile = await loadUserProfile(req.user!.id);
  if (!profile) {
    throw unauthorized('User profile not found');
  }
  res.json({
    user: {
      id: req.user!.id,
      email: profile.email ?? req.user!.email,
      full_name: profile.full_name ?? req.user!.email.split('@')[0],
      role: profile.role ?? req.user!.role,
      tenant_id: (profile as any).tenant_id ?? req.user!.tenant_id ?? null,
    },
  });
}

// ─── POST /api/auth/forgot-password ──────────────────────────────────────

/** Send a password reset email. */
export async function forgotPassword(req: Request, res: Response) {
  const { email } = req.body;
  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (isOffline) {
    res.status(501).json({
      error: {
        message: 'Password reset is not supported in offline desktop mode. Please contact the administrator.',
        code: 'NOT_SUPPORTED',
      },
    });
  } else {
    if (!cloudSupabase) throw badRequest('Supabase cloud connection not configured');

    const safeOrigin = process.env.CLIENT_ORIGIN || 'https://www.ccms-cafe.online';
    const { error } = await cloudSupabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${safeOrigin.replace(/\/+$/, '')}/#/reset-password`,
    });

    if (error) throw badRequest(error.message);
    res.json({ message: 'Password reset email sent successfully.' });
  }
}

// ─── POST /api/auth/reset-password ───────────────────────────────────────

/** Reset the user's password. */
export async function resetPassword(req: Request, res: Response) {
  const { token, newPassword } = req.body;
  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (!newPassword) {
    throw badRequest('New password is required');
  }

  if (isOffline) {
    res.status(501).json({
      error: {
        message: 'Password reset is not supported in offline desktop mode.',
        code: 'NOT_SUPPORTED',
      },
    });
  } else {
    if (!cloudSupabase) throw badRequest('Supabase cloud connection not configured');

    const authClient = createCloudAuthClient()!;
    if (token) {
      const { error: verifyErr } = await authClient.auth.verifyOtp({
        token_hash: token,
        type: 'recovery',
      });
      if (verifyErr) {
        throw badRequest(verifyErr.message || 'Invalid or expired password reset token');
      }
    }

    const { error } = await authClient.auth.updateUser({
      password: newPassword,
    });

    if (error) throw badRequest(error.message);
    res.json({ message: 'Password updated successfully.' });
  }
}

// ─── POST /api/auth/verify-email ─────────────────────────────────────────

/** Verify an email address. */
export async function verifyEmail(req: Request, res: Response) {
  const { token } = req.body;
  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (isOffline) {
    res.status(501).json({
      error: {
        message: 'Email verification is not supported in offline desktop mode.',
        code: 'NOT_SUPPORTED',
      },
    });
  } else {
    if (!cloudSupabase) throw badRequest('Supabase cloud connection not configured');

    const { data, error } = await createCloudAuthClient()!.auth.verifyOtp({
      token_hash: token,
      type: 'email',
    });

    if (error || !data.user) {
      throw badRequest(error?.message || 'Verification failed');
    }

    res.json({
      user: {
        id: data.user.id,
        email: data.user.email,
        full_name: data.user.user_metadata.full_name || '',
        role: 'staff',
      },
      message: 'Email verified successfully.',
    });
  }
}

// ─── GET /api/auth/oauth/google ───────────────────────────────────────────

/** Return the Google OAuth authorization URL. */
export async function googleLogin(req: Request, res: Response) {
  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (isOffline) {
    res.status(501).json({
      error: {
        message: 'Google Login is not supported in offline desktop mode. Use email and password.',
        code: 'NOT_SUPPORTED',
      },
    });
  } else {
    if (!cloudSupabase) throw badRequest('Supabase cloud connection not configured');

    const safeOrigin = process.env.CLIENT_ORIGIN || 'https://www.ccms-cafe.online';
    const { data, error } = await createCloudAuthClient()!.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: `${safeOrigin.replace(/\/+$/, '')}/api/auth/callback/google`,
      },
    });

    if (error) throw badRequest(error.message);
    res.json({ url: data.url });
  }
}

// ─── GET /api/auth/callback/google ───────────────────────────────────────

/** Backend OAuth Callback (Redirects to client dashboard). */
export async function googleCallback(req: Request, res: Response) {
  res.status(501).json({
    error: {
      message: 'Google Login callback handled by frontend router.',
      code: 'NOT_SUPPORTED',
    },
  });
}

// ─── LICENSE ACTIVATION ENDPOINTS ──────────────────────────────────────────

/** GET /api/auth/machine-id — Returns the hardware-bound Machine ID for offline license generation. */
export async function getMachineIdInfo(_req: Request, res: Response) {
  res.json({
    machineId: getHardwareMachineId(),
    offlineMode: process.env.OFFLINE_MODE === 'true',
    offlineEdition: process.env.OFFLINE_EDITION === 'true',
    cloudSyncDisabled: isCloudSyncDisabled(),
  });
}

/** GET /api/auth/status — Check if app is activated locally. */
export async function getActivationStatus(_req: Request, res: Response) {
  // In Cloud / Multi-Tenant mode, the server serves all tenants directly via Supabase Auth
  if (process.env.OFFLINE_MODE !== 'true') {
    res.json({
      status: 'active',
      tenant: null,
      mode: 'cloud',
      offlineEdition: false,
      cloudSyncDisabled: false,
      licenseEnforcementV2: isLicenseEnforcementV2Enabled(),
    });
    return;
  }

  let status = 'unactivated';
  let tenant = null;
  let readOnly = false;
  let code: string | null = null;

  try {
    const config = getActiveTenantConfig();
    if (config) {
      if (isLicenseEnforcementV2Enabled()) {
        const licensingCfg = await getLicensingConfig();
        const ev = evaluateLocalOfflineLicense(config, licensingCfg);
        status = ev.status;
        readOnly = ev.readOnly;
        code = ev.code ?? null;
        tenant = {
          tenant_id: config.tenant_id,
          name: config.tenant_name,
          owner_email: config.owner_email,
          phone: config.phone ?? null,
          status: ev.status,
          plan: ev.plan || config.plan || 'monthly_full',
          expires_at: ev.expiresAt ?? config.expires_at ?? null,
          trial_started_at: config.trial_started_at ?? null,
          trial_ends_at: config.trial_ends_at ?? null,
          plan_ends_at: config.plan_ends_at ?? null,
          is_grandfathered: Boolean(config.is_grandfathered),
        };
      } else {
        const binding = verifyOfflineHardwareBinding(config);
        if (!binding.ok) {
          status = 'unactivated';
          code = binding.code;
        } else {
          const expired = isSubscriptionExpired(config.expires_at);
          status = expired ? 'suspended' : (config.status || 'unactivated');
        }
        tenant = {
          tenant_id: config.tenant_id,
          name: config.tenant_name,
          owner_email: config.owner_email,
          status,
          plan: config.plan || 'monthly_full',
          expires_at: config.expires_at || null,
        };
      }
    }
  } catch (err) {
    // If table doesn't exist yet, it's considered unactivated
  }

  res.json({
    status,
    tenant,
    readOnly,
    code,
    offlineEdition: process.env.OFFLINE_EDITION === 'true',
    cloudSyncDisabled: isCloudSyncDisabled(),
    machineId: getHardwareMachineId(),
    licenseEnforcementV2: isLicenseEnforcementV2Enabled(),
  });
}

/**
 * POST /api/auth/offline-activate — 100% air-gapped activation using an Ed25519-signed
 * license key bound to this machine's Hardware Machine ID. Zero internet calls.
 */
export async function activateOfflineLicense(req: Request, res: Response) {
  if (process.env.OFFLINE_MODE !== 'true') {
    throw badRequest('التفعيل الأوفلاين متاح في نسخة الديسكتوب المحلية فقط.');
  }

  const rawKey = typeof req.body?.licenseKey === 'string' ? req.body.licenseKey.trim() : '';
  const adminEmail = typeof req.body?.adminEmail === 'string' ? req.body.adminEmail.trim().toLowerCase() : '';
  const adminPassword = typeof req.body?.adminPassword === 'string' ? req.body.adminPassword : '';
  const adminName = typeof req.body?.adminName === 'string' ? req.body.adminName.trim() : '';
  const cafeNameOverride = typeof req.body?.cafeName === 'string' ? req.body.cafeName.trim() : '';

  if (!rawKey) {
    throw badRequest('يرجى إدخال كود الترخيص الموقّع.');
  }
  if (!adminEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
    throw badRequest('يرجى إدخال بريد إلكتروني صحيح لحساب المدير.');
  }
  if (!adminPassword || adminPassword.length < 6) {
    throw badRequest('كلمة مرور المدير يجب أن تكون 6 أحرف على الأقل.');
  }

  const verified = verifySignedLicenseToken(rawKey);
  if (!verified.valid) {
    res.status(400).json({
      error: {
        message: 'كود الترخيص غير صالح أو تالف. تأكد من نسخه بالكامل دون نقص.',
        code: 'LICENSE_SIGNATURE_INVALID',
        reason: verified.reason,
      },
    });
    return;
  }

  const p = verified.payload;
  if (p.status === 'blocked') {
    res.status(403).json({
      error: { message: 'هذا الترخيص موقوف ولا يمكن تفعيله.', code: 'ACCOUNT_BLOCKED' },
    });
    return;
  }

  const endsAt = p.status === 'trial' ? p.trial_ends_at : (p.plan === 'permanent' ? null : p.plan_ends_at);
  if (p.status === 'expired' || isSubscriptionExpired(endsAt)) {
    res.status(402).json({
      error: { message: 'انتهت صلاحية كود الترخيص هذا.', code: 'LICENSE_EXPIRED' },
    });
    return;
  }

  // Enforce strict Hardware Machine ID match when bound
  if (p.machine_id) {
    const currentMid = normalizeMachineId(getHardwareMachineId());
    const expectedMid = normalizeMachineId(p.machine_id);
    if (!currentMid || !expectedMid || currentMid !== expectedMid) {
      res.status(403).json({
        error: {
          message: `كود الترخيص مربوط بجهاز آخر ولا يطابق بصمة هذا الجهاز (${getHardwareMachineId()}).`,
          code: 'LICENSE_MACHINE_MISMATCH',
        },
      });
      return;
    }
  }

  const db = getDb();
  const existingConfig = getActiveTenantConfig(db);
  const compactTrimmed = rawKey.trim().replace(/\s+/g, '');
  const cleanedToken = /^CCMS2-/i.test(compactTrimmed)
    ? `CCMS2-${compactTrimmed.replace(/^CCMS2-/i, '')}`
    : compactTrimmed.replace(/^CCMS-OFFLINE-/i, '');
  const resolvedCafeName = cafeNameOverride || p.tenant_name || existingConfig?.tenant_name || 'CCMS Café';
  const nowIso = new Date().toISOString();

  setActiveTenantConfig({
    tenant_id: p.tenant_id,
    tenant_name: resolvedCafeName,
    owner_email: adminEmail,
    status: p.status === 'trial' ? 'trial' : 'active',
    plan: p.plan || 'permanent',
    expires_at: endsAt,
    trial_started_at: p.trial_started_at ?? null,
    trial_ends_at: p.trial_ends_at ?? null,
    plan_ends_at: p.plan_ends_at ?? null,
    is_grandfathered: Boolean(p.is_grandfathered),
    signed_license_token: cleanedToken,
    license_key_id: verified.kid,
    last_server_time_at: p.issued_server_at || nowIso,
    last_successful_sync_at: nowIso,
    sync_token: null,
  }, db);

  // Create local Admin user if not already present for this email/tenant
  const existingUserStmt = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?');
  existingUserStmt.bind([adminEmail]);
  let existingUserId: string | null = null;
  if (existingUserStmt.step()) {
    const row = existingUserStmt.getAsObject() as { id?: string };
    existingUserId = row.id ?? null;
  }
  existingUserStmt.free();

  const localHash = hashPassword(adminPassword);
  if (!existingUserId) {
    const newAdminId = crypto.randomUUID();
    db.run(
      `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id)
       VALUES (?, ?, ?, 'admin', ?, ?)`,
      [newAdminId, adminEmail, adminName || adminEmail.split('@')[0], localHash, p.tenant_id]
    );
  } else if (!existingConfig || existingConfig.status !== 'active' || existingConfig.tenant_id !== p.tenant_id) {
    db.run(
      `UPDATE users SET full_name = COALESCE(NULLIF(?, ''), full_name), role = 'admin', password_hash = ?, tenant_id = ?, updated_at = datetime('now') WHERE id = ?`,
      [adminName, localHash, p.tenant_id, existingUserId]
    );
  }

  saveDatabase(true);
  createDailyBackupIfNeeded();

  res.json({
    success: true,
    message: 'تم تفعيل النسخة الأوفلاين بنجاح مدى الحياة!',
    tenant: {
      id: p.tenant_id,
      name: resolvedCafeName,
      status: p.status === 'trial' ? 'trial' : 'active',
      plan: p.plan || 'permanent',
    },
  });
}

/**
 * POST /api/auth/offline-upgrade — Admin upgrades or renews an existing local offline
 * installation with a new Ed25519-signed license key (e.g. 7-day trial -> Lifetime)
 * with ZERO data loss. Even if the new key carries a different tenant_id, all local
 * single-tenant SQLite rows are migrated atomically in one transaction.
 */
export async function upgradeOfflineLicense(req: Request, res: Response) {
  if (process.env.OFFLINE_MODE !== 'true') {
    throw badRequest('ترقية كود الترخيص الأوفلاين متاحة في النسخة المحلية فقط.');
  }

  const rawKey = typeof req.body?.licenseKey === 'string' ? req.body.licenseKey.trim() : '';
  if (!rawKey) {
    throw badRequest('يرجى إدخال كود الترخيص الموقّع الجديد.');
  }

  const verified = verifySignedLicenseToken(rawKey);
  if (!verified.valid) {
    res.status(400).json({
      error: {
        message: 'كود الترخيص غير صالح أو تالف. تأكد من نسخه بالكامل دون نقص.',
        code: 'LICENSE_SIGNATURE_INVALID',
        reason: verified.reason,
      },
    });
    return;
  }

  const p = verified.payload;
  if (p.status === 'blocked') {
    res.status(403).json({
      error: { message: 'هذا الترخيص موقوف ولا يمكن تفعيله.', code: 'ACCOUNT_BLOCKED' },
    });
    return;
  }

  const endsAt = p.status === 'trial' ? p.trial_ends_at : (p.plan === 'permanent' ? null : p.plan_ends_at);
  if (p.status === 'expired' || isSubscriptionExpired(endsAt)) {
    res.status(402).json({
      error: { message: 'انتهت صلاحية كود الترخيص المُدخل.', code: 'LICENSE_EXPIRED' },
    });
    return;
  }

  if (p.machine_id) {
    const currentMid = normalizeMachineId(getHardwareMachineId());
    const expectedMid = normalizeMachineId(p.machine_id);
    if (!currentMid || !expectedMid || currentMid !== expectedMid) {
      res.status(403).json({
        error: {
          message: `كود الترخيص مربوط بجهاز آخر ولا يطابق بصمة هذا الجهاز (${getHardwareMachineId()}).`,
          code: 'LICENSE_MACHINE_MISMATCH',
        },
      });
      return;
    }
  }

  const db = getDb();
  const existingConfig = getActiveTenantConfig(db);
  const previousTenantId = existingConfig?.tenant_id || req.user?.tenant_id || null;
  const compactTrimmed = rawKey.trim().replace(/\s+/g, '');
  const cleanedToken = /^CCMS2-/i.test(compactTrimmed)
    ? `CCMS2-${compactTrimmed.replace(/^CCMS2-/i, '')}`
    : compactTrimmed.replace(/^CCMS-OFFLINE-/i, '');
  const resolvedCafeName = existingConfig?.tenant_name || p.tenant_name || 'CCMS Café';
  const ownerEmail = existingConfig?.owner_email || req.user?.email || 'admin@cafe.local';
  const nowIso = new Date().toISOString();

  // If the new signed key has a new tenant_id, migrate all local single-tenant rows atomically so zero data is lost
  if (previousTenantId && previousTenantId !== p.tenant_id) {
    const tenantTables = [
      'users',
      'devices',
      'customers',
      'products',
      'product_categories',
      'rooms',
      'cafe_tables',
      'sessions',
      'session_orders',
      'kitchen_orders',
      'kitchen_order_items',
      'invoices',
      'reservations',
      'pricing_tiers',
      'session_pauses',
      'session_transfers',
      'session_audit_logs',
      'stock_logs',
      'standalone_orders',
      'shifts',
      'shift_expenses',
      'monthly_closings',
      'activity_logs',
    ];
    for (const table of tenantTables) {
      try {
        db.run(`UPDATE "${table}" SET tenant_id = ? WHERE tenant_id = ?`, [p.tenant_id, previousTenantId]);
      } catch {
        // Table may not exist on older schema versions — safe to skip
      }
    }
  }

  setActiveTenantConfig(
    {
      tenant_id: p.tenant_id,
      tenant_name: resolvedCafeName,
      owner_email: ownerEmail,
      phone: existingConfig?.phone ?? null,
      status: p.status === 'trial' ? 'trial' : 'active',
      plan: p.plan || 'permanent',
      expires_at: endsAt,
      trial_started_at: p.trial_started_at ?? null,
      trial_ends_at: p.trial_ends_at ?? null,
      plan_ends_at: p.plan_ends_at ?? null,
      is_grandfathered: Boolean(p.is_grandfathered),
      signed_license_token: cleanedToken,
      license_key_id: verified.kid,
      last_server_time_at: p.issued_server_at || nowIso,
      last_successful_sync_at: nowIso,
      sync_token: existingConfig?.sync_token ?? null,
    },
    db
  );

  saveDatabase(true);
  createDailyBackupIfNeeded();

  // Issue fresh tokens carrying the active tenant_id so the current Admin session continues seamlessly
  let newToken: string | undefined;
  let newRefreshToken: string | undefined;
  if (req.user) {
    newToken = signToken({
      id: req.user.id,
      email: req.user.email,
      role: req.user.role,
      tenant_id: p.tenant_id,
    });
    newRefreshToken = signRefreshToken({
      id: req.user.id,
    });
    setAuthCookies(res, newToken, newRefreshToken, true);
  }

  res.json({
    success: true,
    message:
      p.plan === 'permanent'
        ? 'تمت ترقية الترخيص بنجاح إلى نسخة دائمة (Lifetime) مع الحفاظ على كافة بياناتك!'
        : 'تم تجديد وتحديث كود الترخيص الأوفلاين بنجاح!',
    token: newToken,
    refreshToken: newRefreshToken,
    tenant: {
      id: p.tenant_id,
      name: resolvedCafeName,
      status: p.status === 'trial' ? 'trial' : 'active',
      plan: p.plan || 'permanent',
      expires_at: endsAt,
    },
  });
}

/** POST /api/auth/activate — Activate desktop app using cloud credentials (via CLOUD_API_URL proxy or direct cloudSupabase). */
export async function activateTenant(req: Request, res: Response) {
  const { email, password } = req.body;

  if (!email || !password) {
    throw badRequest('Email and password are required for activation');
  }

  const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');

  // Safe packaged Desktop path: delegate authentication & initial seed to Cloud API (NO service-role key bundled on desktop)
  if (!cloudSupabase && cloudApiUrl) {
    let resp: globalThis.Response;
    try {
      resp = await fetch(`${cloudApiUrl}/api/auth/cloud-activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (netErr: any) {
      console.error(`[activate] Cloud API unreachable (${cloudApiUrl}):`, netErr?.message || netErr);
      res.status(503).json({
        error: {
          message: `تعذر الاتصال بالسيرفر السحابي (${cloudApiUrl}). تأكد من الاتصال بالإنترنت وتاريخ ووقت الجهاز.`,
          code: 'CLOUD_UNREACHABLE',
        },
      });
      return;
    }
    const body: any = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      res.status(resp.status).json(body?.error ? body : { error: { message: body?.message || 'Cloud activation failed' } });
      return;
    }

    const {
      tenant,
      user,
      syncToken,
      devices: cloudDevices = [],
      products: cloudProducts = [],
      license: cloudLicense = null,
      signedLicenseToken = null,
      licenseKeyId = null,
      serverTime = null,
      commercial = null,
    } = body;
    const db = getDb();

    setActiveTenantConfig({
      tenant_id: tenant.id,
      tenant_name: tenant.name,
      owner_email: email,
      phone: tenant.phone ?? null,
      status: cloudLicense?.effective_status || tenant.status,
      plan: cloudLicense?.plan || tenant.plan || 'monthly_full',
      expires_at: cloudLicense?.effective_ends_at ?? tenant.expires_at ?? null,
      trial_started_at: cloudLicense?.trial_started_at ?? null,
      trial_ends_at: cloudLicense?.trial_ends_at ?? null,
      plan_ends_at: cloudLicense?.plan_ends_at ?? null,
      is_grandfathered: Boolean(cloudLicense?.is_grandfathered),
      signed_license_token: signedLicenseToken,
      license_key_id: licenseKeyId,
      last_server_time_at: serverTime || new Date().toISOString(),
      last_successful_sync_at: serverTime || new Date().toISOString(),
      sync_token: syncToken || null,
    });
    if (commercial) {
      setCachedSetting('commercial_config', commercial, db);
    }

    const localHash = hashPassword(password);
    db.run(
      `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         email = excluded.email,
         full_name = excluded.full_name,
         role = excluded.role,
         password_hash = excluded.password_hash,
         tenant_id = excluded.tenant_id,
         synced = 1,
         synced_at = datetime('now')`,
      [user.id, email.trim().toLowerCase(), user.full_name || email.split('@')[0], user.role || 'admin', localHash, tenant.id]
    );

    for (const dev of cloudDevices) {
      db.run(
        `INSERT INTO devices (id, name, type, status, specs, hourly_rate, hourly_rate_multi, archived, tenant_id, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, type = excluded.type, status = excluded.status, specs = excluded.specs,
           hourly_rate = excluded.hourly_rate, hourly_rate_multi = excluded.hourly_rate_multi,
           archived = excluded.archived, tenant_id = excluded.tenant_id, synced = 1, synced_at = datetime('now')`,
        [
          dev.id, dev.name, dev.type, dev.status || 'available',
          dev.specs ? JSON.stringify(dev.specs) : null,
          dev.hourly_rate || 0, dev.hourly_rate_multi || dev.hourly_rate || 0,
          dev.archived ? 1 : 0, tenant.id,
        ]
      );
    }

    for (const prod of cloudProducts) {
      db.run(
        `INSERT INTO products (id, name, price, cost_price, stock, tenant_id, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, price = excluded.price, cost_price = excluded.cost_price,
           stock = excluded.stock, tenant_id = excluded.tenant_id, synced = 1, synced_at = datetime('now')`,
        [prod.id, prod.name, prod.price || 0, prod.cost_price ?? null, prod.stock || 0, tenant.id]
      );
    }

    saveDatabase();
    try {
      const { ensureCloudSseBridge } = require('../lib/sync-engine');
      ensureCloudSseBridge();
    } catch { }
    res.json({
      success: true,
      message: 'Application activated successfully',
      tenant: { id: tenant.id, name: tenant.name, status: tenant.status },
    });
    return;
  }

  if (!cloudSupabase) {
    throw badRequest('Cloud connection not configured (set CLOUD_API_URL or Supabase credentials)');
  }

  // 1. Authenticate with Supabase Cloud
  const { data: authData, error: authErr } = await createCloudAuthClient()!.auth.signInWithPassword({
    email,
    password,
  });

  if (authErr || !authData.session) {
    throw unauthorized('Invalid cloud email or password');
  }

  const userId = authData.user.id;

  // 2. Load user's tenant_id and role from cloud DB
  const { data: cloudUser, error: cloudUserErr } = await cloudSupabase
    .from('users')
    .select('id, email, full_name, role, tenant_id')
    .eq('id', userId)
    .maybeSingle();

  if (cloudUserErr || !cloudUser || !cloudUser.tenant_id) {
    throw unauthorized('This account is not associated with any cyber café tenant');
  }

  // 3. Load tenant status, plan & expiration from cloud DB
  const { data: tenant, error: tenantErr } = await cloudSupabase
    .from('tenants')
    .select('id, name, status, plan, expires_at')
    .eq('id', cloudUser.tenant_id)
    .maybeSingle();

  if (tenantErr || !tenant) {
    throw unauthorized('Failed to load cyber café tenant profile from cloud');
  }

  if (tenant.status !== 'active' && tenant.status !== 'trial') {
    res.status(403).json({
      error: {
        message: `Activation failed: This subscription is ${tenant.status}. Please contact support.`,
        code: 'SUBSCRIPTION_INACTIVE',
      },
    });
    return;
  }

  if (isSubscriptionExpired(tenant.expires_at)) {
    res.status(403).json({
      error: {
        message: 'Activation failed: This subscription has expired. Please renew your license.',
        code: 'SUBSCRIPTION_EXPIRED',
      },
    });
    return;
  }

  // 4. Save to local SQLite database
  const db = getDb();

  // Set single authoritative tenant configuration
  setActiveTenantConfig({
    tenant_id: tenant.id,
    tenant_name: tenant.name,
    owner_email: email,
    status: tenant.status,
    plan: tenant.plan || 'monthly_full',
    expires_at: tenant.expires_at || null,
  });

  // Hash password and store user locally so they can log in offline
  const localHash = hashPassword(password);
  db.run(
    `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       email = excluded.email,
       full_name = excluded.full_name,
       role = excluded.role,
       password_hash = excluded.password_hash,
       tenant_id = excluded.tenant_id,
       synced = 1,
       synced_at = datetime('now')`,
    [userId, email, cloudUser.full_name || email.split('@')[0], cloudUser.role, localHash, tenant.id]
  );

  // 5. Seed devices and products from cloud for instant startup experience
  try {
    const { data: cloudDevices } = await cloudSupabase
      .from('devices')
      .select('*')
      .eq('tenant_id', tenant.id);

    if (cloudDevices && cloudDevices.length > 0) {
      for (const dev of cloudDevices) {
        db.run(
          `INSERT INTO devices (id, name, type, status, specs, hourly_rate, hourly_rate_multi, archived, tenant_id, synced, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             type = excluded.type,
             status = excluded.status,
             specs = excluded.specs,
             hourly_rate = excluded.hourly_rate,
             hourly_rate_multi = excluded.hourly_rate_multi,
             archived = excluded.archived,
             tenant_id = excluded.tenant_id,
             synced = 1,
             synced_at = datetime('now')`,
          [
            dev.id,
            dev.name,
            dev.type,
            dev.status || 'available',
            dev.specs ? JSON.stringify(dev.specs) : null,
            dev.hourly_rate || 0,
            dev.hourly_rate_multi || dev.hourly_rate || 0,
            dev.archived ? 1 : 0,
            tenant.id
          ]
        );
      }
    }

    const { data: cloudProducts } = await cloudSupabase
      .from('products')
      .select('*')
      .eq('tenant_id', tenant.id);

    if (cloudProducts && cloudProducts.length > 0) {
      for (const prod of cloudProducts) {
        db.run(
          `INSERT INTO products (id, name, price, cost_price, stock, tenant_id, synced, synced_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             price = excluded.price,
             cost_price = excluded.cost_price,
             stock = excluded.stock,
             tenant_id = excluded.tenant_id,
             synced = 1,
             synced_at = datetime('now')`,
          [prod.id, prod.name, prod.price || 0, prod.cost_price ?? null, prod.stock || 0, tenant.id]
        );
      }
    }
  } catch (err: any) {
    console.warn('[activation] Failed to download initial devices/products:', err.message);
  }

  saveDatabase();

  res.json({
    success: true,
    message: 'Application activated successfully',
    tenant: {
      id: tenant.id,
      name: tenant.name,
      status: tenant.status,
    },
  });
}

// ─── SUPER ADMIN TENANT REGISTRATION ────────────────────────────────────────

/** Helper to calculate default expiration date based on subscription plan */
function calculateDefaultExpiry(plan: string): string | null {
  if (plan === 'permanent' || plan === 'lifetime') {
    return null;
  }
  const date = new Date();
  switch (plan) {
    case 'trial':
      date.setDate(date.getDate() + 2);
      break;
    case 'monthly':
    case 'monthly_mobile':
    case 'monthly_full':
      date.setDate(date.getDate() + 30);
      break;
    case 'quarterly':
    case 'quarterly_full':
      date.setDate(date.getDate() + 90);
      break;
    case 'yearly':
    case 'yearly_full':
      date.setDate(date.getDate() + 365);
      break;
    default:
      date.setDate(date.getDate() + 30);
  }
  return date.toISOString();
}

/** POST /api/auth/register-tenant — Registers a new cyber café (tenant) and its owner user. */
export async function registerTenant(req: Request, res: Response) {
  const {
    tenantName,
    ownerFullName,
    ownerEmail,
    ownerPassword,
    ownerPhone,
    status = 'active',
    plan = 'monthly',
    expires_at,
    secretKey,
  } = req.body;

  const expectedKey = process.env.SUPER_ADMIN_KEY;
  if (!expectedKey) {
    throw new Error('SUPER_ADMIN_KEY is not configured. Super Admin endpoints are disabled.');
  }
  if (!secretKey || typeof secretKey !== 'string' || !constantTimeEqual(secretKey, expectedKey)) {
    throw unauthorized('Invalid Super Admin Secret Key passcode');
  }

  if (!tenantName || !ownerFullName || !ownerEmail || !ownerPassword) {
    throw badRequest('All fields are required (tenantName, ownerFullName, ownerEmail, ownerPassword)');
  }

  if (!cloudSupabase) {
    throw badRequest('Supabase cloud connection not configured in .env (Requires SUPER_ADMIN keys)');
  }

  const computedExpiry = plan === 'permanent' ? null : (expires_at || calculateDefaultExpiry(plan));
  const phoneCheck = ownerPhone ? validateAndNormalizeEgyptianPhone(ownerPhone) : null;
  const phoneRaw = ownerPhone ? String(ownerPhone).trim() : null;
  const phoneNormalized = phoneCheck?.valid ? phoneCheck.normalized : null;

  // 1. Create User in Supabase Auth
  const { data: authData, error: authErr } = await cloudSupabase.auth.admin.createUser({
    email: ownerEmail,
    password: ownerPassword,
    email_confirm: true,
    user_metadata: { full_name: ownerFullName },
  });

  if (authErr || !authData.user) {
    throw badRequest(authErr?.message || 'Failed to create user in Supabase Auth');
  }

  const userId = authData.user.id;

  // 2. Create Tenant (with graceful fallback if newer columns are pending)
  const tenantId = crypto.randomUUID();
  const tenantInsertPayload: any = {
    id: tenantId,
    name: tenantName,
    owner_email: ownerEmail.trim().toLowerCase(),
    status,
    plan,
    expires_at: computedExpiry,
    phone: phoneRaw,
    phone_normalized: phoneNormalized,
    signup_source: 'manual',
  };

  let { error: tenantErr } = await cloudSupabase.from('tenants').insert(tenantInsertPayload);

  if (tenantErr) {
    console.warn('[SuperAdmin] Full tenant insert failed, retrying base fields:', tenantErr.message);
    const retry = await cloudSupabase.from('tenants').insert({
      id: tenantId,
      name: tenantName,
      owner_email: ownerEmail.trim().toLowerCase(),
      status,
      plan,
      expires_at: computedExpiry,
    });
    tenantErr = retry.error;
  }

  if (tenantErr) {
    await cloudSupabase.auth.admin.deleteUser(userId);
    throw badRequest(tenantErr.message || 'Failed to create tenant profile');
  }

  // 3. Create User Profile (upsert to handle trigger auto-inserts)
  const { error: userErr } = await cloudSupabase.from('users').upsert({
    id: userId,
    email: ownerEmail.trim().toLowerCase(),
    full_name: ownerFullName,
    role: 'admin',
    tenant_id: tenantId,
    ...(phoneRaw ? { phone: phoneRaw } : {}),
  });

  if (userErr) {
    await cloudSupabase.from('tenants').delete().eq('id', tenantId);
    await cloudSupabase.auth.admin.deleteUser(userId);
    throw badRequest(userErr.message || 'Failed to create user profile');
  }

  // 4. Create authoritative tenant_licenses + history + activity_logs (best-effort for pre-021 compat)
  try {
    const nowIso = new Date().toISOString();
    const mappedLicStatus = status === 'suspended' ? 'blocked' : status;
    await cloudSupabase.from('tenants').update({ owner_user_id: userId }).eq('id', tenantId);
    await cloudSupabase.from('tenant_licenses').upsert(
      {
        tenant_id: tenantId,
        status: mappedLicStatus,
        plan,
        trial_started_at: mappedLicStatus === 'trial' ? nowIso : null,
        trial_ends_at: mappedLicStatus === 'trial' ? computedExpiry : null,
        plan_started_at: mappedLicStatus === 'active' ? nowIso : null,
        plan_ends_at: mappedLicStatus !== 'trial' ? computedExpiry : null,
        is_grandfathered: false,
        activated_by: 'super_admin',
      },
      { onConflict: 'tenant_id' }
    );
    await cloudSupabase.from('tenant_license_history').insert({
      tenant_id: tenantId,
      action: mappedLicStatus === 'trial' ? 'trial_started' : 'plan_activated',
      new_status: mappedLicStatus,
      new_plan: plan,
      new_ends_at: computedExpiry,
      actor: 'super_admin',
      note: 'Manual registration via Super Admin',
    });
    void logActivity({
      tenantId,
      userId,
      eventType: mappedLicStatus === 'trial' ? 'trial_started' : 'plan_activated',
      metadata: { plan, expires_at: computedExpiry, source: 'super_admin_manual' },
      req,
    });
  } catch {
    // Best-effort if migration 021 is not yet applied
  }

  res.status(201).json({
    success: true,
    message: 'Cyber café registered successfully!',
    tenant: {
      id: tenantId,
      name: tenantName,
      owner_email: ownerEmail,
      phone: phoneRaw,
      status,
      plan,
      expires_at: computedExpiry,
    },
  });
}

/** GET /api/auth/tenants — Lists all tenants from Supabase. */
export async function getTenants(req: Request, res: Response) {
  const secretKey = req.headers['x-super-admin-key'] as string;
  const expectedKey = process.env.SUPER_ADMIN_KEY;
  if (!expectedKey) {
    throw new Error('SUPER_ADMIN_KEY is not configured. Super Admin endpoints are disabled.');
  }
  if (!secretKey || typeof secretKey !== 'string' || !constantTimeEqual(secretKey, expectedKey)) {
    throw unauthorized('Invalid Super Admin Secret Key passcode');
  }

  if (!cloudSupabase) {
    throw badRequest('Supabase cloud connection not configured in .env (Requires SUPER_ADMIN keys)');
  }

  const { data: rawTenants, error } = await cloudSupabase
    .from('tenants')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    throw badRequest(error.message || 'Failed to fetch tenants');
  }

  // Ensure default plans & expiration are populated if missing from older records
  const tenants = (rawTenants || []).map((t: any) => {
    const plan = t.plan || (t.status === 'trial' ? 'trial' : 'monthly_full');
    let expiresAt = t.expires_at;
    if (!expiresAt && t.created_at) {
      const created = new Date(t.created_at);
      if (plan === 'trial') {
        created.setDate(created.getDate() + 2);
      } else if (plan === 'quarterly_full') {
        created.setDate(created.getDate() + 90);
      } else if (plan === 'yearly_full') {
        created.setDate(created.getDate() + 365);
      } else {
        created.setDate(created.getDate() + 30);
      }
      expiresAt = created.toISOString();
    }
    return {
      ...t,
      plan,
      expires_at: expiresAt,
    };
  });

  res.json({
    success: true,
    tenants,
  });
}

/** PATCH /api/auth/tenants/:id/status — Updates a tenant's subscription status, plan, or expiration. */
export async function updateTenantStatus(req: Request, res: Response) {
  const secretKey = req.headers['x-super-admin-key'] as string;
  const expectedKey = process.env.SUPER_ADMIN_KEY;
  if (!expectedKey) {
    throw new Error('SUPER_ADMIN_KEY is not configured. Super Admin endpoints are disabled.');
  }
  if (!secretKey || typeof secretKey !== 'string' || !constantTimeEqual(secretKey, expectedKey)) {
    throw unauthorized('Invalid Super Admin Secret Key passcode');
  }

  if (!cloudSupabase) {
    throw badRequest('Supabase cloud connection not configured in .env (Requires SUPER_ADMIN keys)');
  }

  const { id } = req.params;
  const { status, plan, expires_at } = req.body;
  const cleanId = id.trim();

  if (status && !['active', 'trial', 'suspended'].includes(status)) {
    throw badRequest('Invalid status value. Must be active, trial, or suspended.');
  }

  const updateFields: any = {};
  if (status) updateFields.status = status;
  if (plan) updateFields.plan = plan;
  if (expires_at !== undefined) updateFields.expires_at = expires_at;

  // Always update updated_at timestamp so changes are immediately reflected in Supabase
  updateFields.updated_at = new Date().toISOString();

  // If status is given but plan or expires_at is missing, calculate defaults automatically
  if (status && (!plan || expires_at === undefined)) {
    try {
      const { data: currentTenant } = await cloudSupabase
        .from('tenants')
        .select('id, name, status, plan, expires_at, created_at')
        .eq('id', cleanId)
        .maybeSingle();

      const targetPlan = plan || currentTenant?.plan || (status === 'trial' ? 'trial' : 'monthly_full');
      updateFields.plan = targetPlan;

      if (expires_at === undefined) {
        if (status === 'trial') {
          const d = new Date();
          d.setDate(d.getDate() + 2);
          updateFields.expires_at = d.toISOString();
        } else if (status === 'active') {
          const currentExp = currentTenant?.expires_at ? new Date(currentTenant.expires_at).getTime() : 0;
          if (currentExp > Date.now() && currentTenant?.expires_at) {
            updateFields.expires_at = currentTenant.expires_at;
          } else {
            updateFields.expires_at = calculateDefaultExpiry(targetPlan);
          }
        }
      }
    } catch (err: any) {
      console.warn('[SuperAdmin] Could not query current tenant for expiry defaults:', err.message);
    }
  }

  console.log(`[SuperAdmin] Updating tenant ${cleanId}:`, updateFields);

  // 1. Update in Supabase Cloud
  let { data, error } = await cloudSupabase
    .from('tenants')
    .update(updateFields)
    .eq('id', cleanId)
    .select();

  if (error && (updateFields.plan || updateFields.expires_at)) {
    // If Supabase table doesn't have plan/expires_at columns yet, fallback to base fields
    console.warn('[SuperAdmin] Multi-field update failed in Supabase, retrying with base fields:', error.message);
    const retry = await cloudSupabase
      .from('tenants')
      .update({
        status: status || 'active',
        updated_at: updateFields.updated_at,
      })
      .eq('id', cleanId)
      .select();
    data = retry.data;
    error = retry.error;
  }

  if (error) {
    console.error('[SuperAdmin] Failed to update tenant status in Supabase:', error);
    throw badRequest(error.message || 'Failed to update tenant');
  }

  // 2. Sync local SQLite database tenant_config ONLY IF the tenant being updated IS the local active tenant
  try {
    const localActiveTenantId = getActiveTenantId();
    if (localActiveTenantId && localActiveTenantId === cleanId) {
      if (status) {
        updateActiveTenantStatus(status, undefined, updateFields.plan, updateFields.expires_at);
        console.log(`[SuperAdmin] Local active tenant_config updated: status=${status}, plan=${updateFields.plan}`);
      }
    } else {
      console.log(`[SuperAdmin] Cloud tenant ${cleanId} updated (local active tenant is ${localActiveTenantId || 'none'})`);
    }
  } catch (err: any) {
    console.error('[SuperAdmin] Failed to update local tenant_config status:', err.message);
  }

  const resultTenant = data?.[0] || { id: cleanId, ...updateFields };
  invalidateTenantStatusCache(cleanId);

  res.json({
    success: true,
    message: 'Tenant subscription updated successfully',
    tenant: resultTenant,
  });
}

// ─── CLOUD SYNC PROXY ENDPOINTS (For Desktop clients without service-role key) ─

const ALLOWED_SYNC_TABLES = new Set([
  'users',
  'devices',
  'customers',
  'sessions',
  'invoices',
  'reservations',
  'product_categories',
  'products',
  'rooms',
  'cafe_tables',
  'shifts',
  'shift_expenses',
  'kitchen_orders',
  'kitchen_order_items',
  'standalone_orders',
  'session_transfers',
  'session_pauses',
  'product_stock_logs',
  'session_orders',
  'session_audit_log',
  'monthly_closings',
  'activity_logs',
  'tenant_settings',
]);

const TENANT_SCOPED_SYNC_TABLES = new Set([
  'users',
  'devices',
  'customers',
  'sessions',
  'invoices',
  'reservations',
  'product_categories',
  'products',
  'rooms',
  'cafe_tables',
  'shifts',
  'shift_expenses',
  'kitchen_orders',
  'kitchen_order_items',
  'standalone_orders',
  'session_transfers',
  'session_pauses',
  'product_stock_logs',
  'monthly_closings',
  'activity_logs',
  'tenant_settings',
]);

/** POST /api/auth/cloud-activate — Cloud-hosted activation endpoint for Desktop clients. */
export async function cloudActivate(req: Request, res: Response) {
  const { email, password } = req.body;
  if (!email || !password) throw badRequest('Email and password are required');
  if (!cloudSupabase) throw badRequest('Cloud Supabase not configured');

  const { data: authData, error: authErr } = await createCloudAuthClient()!.auth.signInWithPassword({
    email: String(email).trim().toLowerCase(),
    password,
  });
  if (authErr || !authData.session) throw unauthorized('Invalid cloud email or password');

  const userId = authData.user.id;
  const { data: cloudUser } = await cloudSupabase
    .from('users')
    .select('id, email, full_name, role, tenant_id')
    .eq('id', userId)
    .maybeSingle();

  if (!cloudUser || !cloudUser.tenant_id) {
    throw unauthorized('This account is not associated with any cyber café tenant');
  }

  const { data: tenant } = await cloudSupabase
    .from('tenants')
    .select('id, name, status, plan, expires_at')
    .eq('id', cloudUser.tenant_id)
    .maybeSingle();

  if (!tenant) throw unauthorized('Failed to load tenant profile');
  if (isLicenseEnforcementV2Enabled()) {
    if (tenant.status === 'blocked' || tenant.status === 'suspended') {
      res.status(403).json({ error: { message: 'Account blocked.', code: 'ACCOUNT_BLOCKED' } });
      return;
    }
  } else {
    if (tenant.status !== 'active' && tenant.status !== 'trial') {
      res.status(403).json({ error: { message: `Subscription ${tenant.status}.`, code: 'SUBSCRIPTION_INACTIVE' } });
      return;
    }
    if (isSubscriptionExpired(tenant.expires_at)) {
      res.status(403).json({ error: { message: 'Subscription expired.', code: 'SUBSCRIPTION_EXPIRED' } });
      return;
    }
  }

  const [devRes, prodRes, issuedLicense, commercial] = await Promise.all([
    cloudSupabase.from('devices').select('*').eq('tenant_id', tenant.id),
    cloudSupabase.from('products').select('*').eq('tenant_id', tenant.id),
    issueSignedLicenseForTenant(tenant.id).catch(() => null),
    getCommercialConfig().catch(() => null),
  ]);

  const syncToken = signSyncToken({
    id: cloudUser.id,
    email: cloudUser.email,
    role: cloudUser.role,
    tenant_id: tenant.id,
  });

  res.json({
    success: true,
    tenant,
    user: { id: cloudUser.id, email: cloudUser.email, full_name: cloudUser.full_name, role: cloudUser.role },
    syncToken,
    devices: devRes.data || [],
    products: prodRes.data || [],
    // Additive V2 fields (ignored by v1.5.0 desktop clients)
    license: issuedLicense?.license ?? null,
    signedLicenseToken: issuedLicense?.signedLicenseToken ?? null,
    licenseKeyId: issuedLicense?.licenseKeyId ?? null,
    serverTime: issuedLicense?.serverTime ?? new Date().toISOString(),
    commercial,
  });
}

const WAITER_KITCHEN_SYNC_PUSH_TABLES = new Set([
  'kitchen_orders',
  'kitchen_order_items',
  'session_orders',
  'products',
  'product_stock_logs',
]);

/** POST /api/auth/cloud-sync/push — Tenant-scoped push proxy for Desktop sync engine. */
export async function cloudSyncPush(req: Request, res: Response) {
  if (!cloudSupabase) throw badRequest('Cloud Supabase not configured');
  const tenantId = req.user?.tenant_id;
  const userRole = req.user?.role;
  if (!tenantId) throw unauthorized('Missing tenant scope');
  const isStaffOrAdmin = userRole === 'admin' || userRole === 'staff';

  const { items } = req.body as {
    items?: Array<{ queueId: number; table_name: string; record_id: string; operation: string; record?: Record<string, any> }>;
  };
  if (!Array.isArray(items)) throw badRequest('items array required');

  const results: Array<{ queueId: number; success: boolean; error?: string; reconciled?: Record<string, any> }> = [];
  let touchedSessions = false;
  let touchedKitchen = false;

  for (const item of items.slice(0, 100)) {
    const { queueId, table_name, record_id, operation, record } = item;
    if (!ALLOWED_SYNC_TABLES.has(table_name) || (!isStaffOrAdmin && !WAITER_KITCHEN_SYNC_PUSH_TABLES.has(table_name))) {
      results.push({ queueId, success: false, error: `Disallowed table: ${table_name}` });
      continue;
    }

    try {
      // Enforce tenant ownership on child tables that inherit tenant_id via parent sessions row
      if (table_name === 'session_orders' || table_name === 'session_audit_log') {
        let sessionIdToCheck = record?.session_id;
        if (operation === 'DELETE' && !sessionIdToCheck) {
          const { data: existingChild } = await cloudSupabase
            .from(table_name)
            .select('session_id')
            .eq('id', record_id)
            .maybeSingle();
          sessionIdToCheck = existingChild?.session_id;
        }
        if (sessionIdToCheck) {
          const { data: parentSess } = await cloudSupabase
            .from('sessions')
            .select('id')
            .eq('id', sessionIdToCheck)
            .eq('tenant_id', tenantId)
            .maybeSingle();
          if (!parentSess) {
            if (operation === 'DELETE') {
              results.push({ queueId, success: true });
              continue;
            }
            results.push({ queueId, success: false, error: `Parent session ${sessionIdToCheck} not found for tenant` });
            continue;
          }
        } else if (operation === 'DELETE') {
          results.push({ queueId, success: true });
          continue;
        }
      }

      if (operation === 'DELETE') {
        let q = cloudSupabase.from(table_name).delete().eq('id', record_id);
        if (TENANT_SCOPED_SYNC_TABLES.has(table_name)) {
          q = q.eq('tenant_id', tenantId);
        }
        const { error } = await q;
        if (error) throw error;
        results.push({ queueId, success: true });
      } else if (record) {
        const sanitized = { ...record };
        delete sanitized.synced;
        delete sanitized.synced_at;
        delete sanitized.password_hash;
        if (TENANT_SCOPED_SYNC_TABLES.has(table_name)) {
          sanitized.tenant_id = tenantId; // Force caller's authenticated tenant_id
        }

        let reconciled: Record<string, any> | undefined;
        let skipUpsert = false;

        // Prevent stale Desktop pushes from reopening closed shifts, downgrading active shift revenue, or resurrecting ended sessions
        if (table_name === 'shifts' && sanitized.status === 'active') {
          const { data: existingShift } = await cloudSupabase
            .from('shifts')
            .select('id, status, total_revenue, total_expenses, ended_at')
            .eq('id', sanitized.id || record_id)
            .eq('tenant_id', tenantId)
            .maybeSingle();

          if (existingShift && existingShift.status === 'closed') {
            const mergedRev = Math.max(Number(existingShift.total_revenue) || 0, Number(sanitized.total_revenue) || 0);
            const mergedExp = Math.max(Number(existingShift.total_expenses) || 0, Number(sanitized.total_expenses) || 0);
            const { error: mergeErr } = await cloudSupabase
              .from('shifts')
              .update({ total_revenue: mergedRev, total_expenses: mergedExp })
              .eq('id', existingShift.id)
              .eq('tenant_id', tenantId);
            if (mergeErr) throw mergeErr;
            reconciled = {
              table: 'shifts',
              id: existingShift.id,
              action: 'keep_closed',
              ended_at: existingShift.ended_at || new Date().toISOString(),
            };
            skipUpsert = true;
          } else if (existingShift && existingShift.status === 'active') {
            const cloudRev = Number(existingShift.total_revenue) || 0;
            const localRev = Number(sanitized.total_revenue) || 0;
            if (cloudRev > localRev) {
              sanitized.total_revenue = cloudRev;
            }
          }
        } else if (table_name === 'sessions' && sanitized.status === 'active') {
          const { data: existingSess } = await cloudSupabase
            .from('sessions')
            .select('id, status, ended_at')
            .eq('id', sanitized.id || record_id)
            .eq('tenant_id', tenantId)
            .maybeSingle();

          if (existingSess && existingSess.status === 'ended') {
            reconciled = {
              table: 'sessions',
              id: existingSess.id,
              action: 'keep_ended',
              ended_at: existingSess.ended_at || new Date().toISOString(),
            };
            skipUpsert = true;
          }
        }

        let error: any = null;
        if (!skipUpsert) {
          const upRes = await cloudSupabase.from(table_name).upsert(sanitized);
          error = upRes.error;
        }

        // Legacy cloud schema fallback: strip migration-022 snapshot columns if cloud hasn't applied them yet
        if (
          error &&
          table_name === 'invoices' &&
          ((error as any).code === 'PGRST204' || /final_play_mode|final_hourly_rate/i.test(error.message || ''))
        ) {
          const { final_play_mode: _m, final_hourly_rate: _r, ...legacyInvoice } = sanitized;
          const retryRes = await cloudSupabase.from('invoices').upsert(legacyInvoice);
          error = retryRes.error;
        }

        // Recover gracefully if a deleted/offline optional FK (e.g. created_by, customer_id, category_id) triggers 23503
        if (error && (String((error as any).code || '') === '23503' || /foreign key constraint/i.test(String(error.message || '')))) {
          const fkMsg = String(error.message || '') + ' ' + String((error as any).details || '');
          const nullableFkCols = [
            'created_by', 'updated_by', 'actor_id', 'transferred_by',
            'paused_by', 'resumed_by', 'closed_by',
            'preparing_by', 'ready_by', 'delivered_by', 'cancelled_by',
            'customer_id', 'category_id', 'kitchen_order_item_id',
          ];
          const patched = { ...sanitized };
          let strippedAny = false;
          for (const col of nullableFkCols) {
            if (patched[col] && (fkMsg.includes(col) || fkMsg.includes('users') || fkMsg.includes('customers') || fkMsg.includes('product_categories'))) {
              if (col === 'customer_id' && !fkMsg.includes('customer')) continue;
              if (col === 'category_id' && !fkMsg.includes('categor')) continue;
              if (col === 'kitchen_order_item_id' && !fkMsg.includes('kitchen_order_item')) continue;
              patched[col] = null;
              strippedAny = true;
            }
          }
          if (strippedAny) {
            const retryFk = await cloudSupabase.from(table_name).upsert(patched);
            error = retryFk.error;
          }
        }

        if (error) {
          const errCode = String((error as any).code || '');
          const errMsg = String(error.message || '');
          const isUniqueConflict = errCode === '23505' || /duplicate key|unique constraint/i.test(errMsg);

          if (table_name === 'shifts' && isUniqueConflict) {
            // Reconcile idx_shifts_one_active_per_user split-brain cleanly:
            // 1) If this shift already exists on Cloud as 'closed', merge higher revenue/expenses without reopening it.
            // 2) If this shift does not exist on Cloud and another active shift exists for the same user,
            //    insert this offline shift as 'closed' so all child invoices/expenses satisfy FK constraints cleanly.
            const { data: existingShift } = await cloudSupabase
              .from('shifts')
              .select('id, status, total_revenue, total_expenses, ended_at')
              .eq('id', sanitized.id || record_id)
              .eq('tenant_id', tenantId)
              .maybeSingle();

            if (existingShift && existingShift.status === 'closed') {
              const mergedRev = Math.max(Number(existingShift.total_revenue) || 0, Number(sanitized.total_revenue) || 0);
              const mergedExp = Math.max(Number(existingShift.total_expenses) || 0, Number(sanitized.total_expenses) || 0);
              const { error: mergeErr } = await cloudSupabase
                .from('shifts')
                .update({ total_revenue: mergedRev, total_expenses: mergedExp })
                .eq('id', existingShift.id)
                .eq('tenant_id', tenantId);
              if (mergeErr) throw mergeErr;
              error = null;
              reconciled = {
                table: 'shifts',
                id: existingShift.id,
                action: 'keep_closed',
                ended_at: existingShift.ended_at || new Date().toISOString(),
              };
            } else if (sanitized.status === 'active') {
              const nowIso = new Date().toISOString();
              const closingCash = sanitized.closing_cash ?? Math.max(
                0,
                Math.round(((Number(sanitized.opening_cash) || 0) + (Number(sanitized.total_revenue) || 0) - (Number(sanitized.total_expenses) || 0)) * 100) / 100
              );
              const closedEndedAt = sanitized.ended_at || nowIso;
              const { error: closedInsErr } = await cloudSupabase.from('shifts').upsert({
                ...sanitized,
                status: 'closed',
                ended_at: closedEndedAt,
                closing_cash: closingCash,
              });
              if (closedInsErr) throw closedInsErr;
              error = null;
              reconciled = {
                table: 'shifts',
                id: sanitized.id || record_id,
                action: 'closed_due_to_conflict',
                ended_at: closedEndedAt,
              };
            }
          } else if (table_name === 'sessions' && isUniqueConflict) {
            const { data: existingSess } = await cloudSupabase
              .from('sessions')
              .select('id, status, ended_at')
              .eq('id', sanitized.id || record_id)
              .eq('tenant_id', tenantId)
              .maybeSingle();
            if (existingSess && existingSess.status === 'ended') {
              error = null;
              reconciled = {
                table: 'sessions',
                id: existingSess.id,
                action: 'keep_ended',
                ended_at: existingSess.ended_at || new Date().toISOString(),
              };
            }
          } else if (table_name === 'invoices' && isUniqueConflict && sanitized.session_id) {
            const { data: existingInv } = await cloudSupabase
              .from('invoices')
              .select('id')
              .eq('session_id', sanitized.session_id)
              .eq('tenant_id', tenantId)
              .maybeSingle();
            if (existingInv) {
              error = null;
              reconciled = {
                table: 'invoices',
                id: sanitized.id || record_id,
                action: 'exists_for_session',
                replacedById: existingInv.id,
              };
            }
          } else if (table_name === 'kitchen_orders' && isUniqueConflict) {
            // 1. Check client_request_id idempotency first
            if (sanitized.client_request_id) {
              const { data: dupByReq } = await cloudSupabase
                .from('kitchen_orders')
                .select('id, order_number')
                .eq('tenant_id', tenantId)
                .eq('client_request_id', sanitized.client_request_id)
                .maybeSingle();
              if (dupByReq && dupByReq.id !== (sanitized.id || record_id)) {
                error = null;
                reconciled = {
                  table: 'kitchen_orders',
                  id: sanitized.id || record_id,
                  action: 'matched_client_request',
                  replacedById: dupByReq.id,
                  order_number: dupByReq.order_number,
                };
              }
            }
            // 2. Otherwise resolve daily order_number split-brain by assigning next sequential order_number
            if (error && sanitized.business_date) {
              const { data: maxRows } = await cloudSupabase
                .from('kitchen_orders')
                .select('order_number')
                .eq('tenant_id', tenantId)
                .eq('business_date', sanitized.business_date)
                .order('order_number', { ascending: false })
                .limit(1);
              const nextOrderNum = Number(maxRows?.[0]?.order_number || 0) + 1;
              const { error: renumErr } = await cloudSupabase.from('kitchen_orders').upsert({
                ...sanitized,
                order_number: nextOrderNum,
              });
              if (!renumErr) {
                error = null;
                reconciled = {
                  table: 'kitchen_orders',
                  id: sanitized.id || record_id,
                  action: 'renumbered',
                  order_number: nextOrderNum,
                };
              }
            }
          } else if (table_name === 'session_orders' && isUniqueConflict && sanitized.kitchen_order_item_id) {
            const { data: existingSo } = await cloudSupabase
              .from('session_orders')
              .select('id')
              .eq('kitchen_order_item_id', sanitized.kitchen_order_item_id)
              .maybeSingle();
            if (existingSo) {
              error = null;
              reconciled = {
                table: 'session_orders',
                id: sanitized.id || record_id,
                action: 'exists_for_kitchen_item',
                replacedById: existingSo.id,
              };
            }
          } else if (table_name === 'session_pauses' && isUniqueConflict && sanitized.session_id) {
            const { data: existingPause } = await cloudSupabase
              .from('session_pauses')
              .select('id')
              .eq('session_id', sanitized.session_id)
              .is('resumed_at', null)
              .maybeSingle();
            if (existingPause) {
              error = null;
              reconciled = {
                table: 'session_pauses',
                id: sanitized.id || record_id,
                action: 'keep_existing_open',
                replacedById: existingPause.id,
              };
            }
          } else if (table_name === 'products' && isUniqueConflict && sanitized.name) {
            const { data: existingProd } = await cloudSupabase
              .from('products')
              .select('id')
              .eq('tenant_id', tenantId)
              .eq('name', sanitized.name)
              .maybeSingle();
            if (existingProd) {
              error = null;
              reconciled = {
                table: 'products',
                id: sanitized.id || record_id,
                action: 'matched_existing',
                replacedById: existingProd.id,
              };
            }
          } else if (table_name === 'customers' && isUniqueConflict && sanitized.username) {
            const { data: existingCust } = await cloudSupabase
              .from('customers')
              .select('id')
              .eq('tenant_id', tenantId)
              .eq('username', sanitized.username)
              .maybeSingle();
            if (existingCust) {
              error = null;
              reconciled = {
                table: 'customers',
                id: sanitized.id || record_id,
                action: 'matched_existing',
                replacedById: existingCust.id,
              };
            }
          } else if (table_name === 'cafe_tables' && isUniqueConflict && sanitized.table_number) {
            const { data: existingTbl } = await cloudSupabase
              .from('cafe_tables')
              .select('id')
              .eq('tenant_id', tenantId)
              .eq('table_number', sanitized.table_number)
              .maybeSingle();
            if (existingTbl) {
              error = null;
              reconciled = {
                table: 'cafe_tables',
                id: sanitized.id || record_id,
                action: 'matched_existing',
                replacedById: existingTbl.id,
              };
            }
          } else if (table_name === 'tenant_settings') {
            if (errCode === 'PGRST205' || /does not exist|schema cache/i.test(errMsg)) {
              error = null;
              reconciled = { table: 'tenant_settings', id: sanitized.id || record_id, action: 'table_not_migrated' };
            } else if (isUniqueConflict) {
              const { id: _ignoredId, ...settingsPatch } = sanitized;
              const { error: updErr } = await cloudSupabase
                .from('tenant_settings')
                .update(settingsPatch)
                .eq('tenant_id', tenantId);
              if (!updErr) {
                error = null;
                reconciled = { table: 'tenant_settings', id: sanitized.id || record_id, action: 'merged_by_tenant' };
              }
            }
          } else if (table_name === 'monthly_closings' && isUniqueConflict && sanitized.year && sanitized.month) {
            const { id: _ignoredId, ...closingPatch } = sanitized;
            const { error: updErr } = await cloudSupabase
              .from('monthly_closings')
              .update(closingPatch)
              .eq('tenant_id', tenantId)
              .eq('year', sanitized.year)
              .eq('month', sanitized.month);
            if (!updErr) {
              error = null;
              reconciled = { table: 'monthly_closings', id: sanitized.id || record_id, action: 'merged_by_period' };
            }
          } else if (table_name === 'product_categories' && isUniqueConflict && sanitized.name) {
            const { data: cloudCats } = await cloudSupabase
              .from('product_categories')
              .select('id, name')
              .eq('tenant_id', tenantId);
            const matched = (cloudCats || []).find(
              (c: any) => String(c.name || '').trim().toLowerCase() === String(sanitized.name || '').trim().toLowerCase()
            );
            if (matched) {
              error = null;
              reconciled = { table: 'product_categories', id: sanitized.id || record_id, action: 'matched_existing', replacedById: matched.id };
            }
          }
        }

        if (error) throw error;
        results.push(reconciled ? { queueId, success: true, reconciled } : { queueId, success: true });
      } else {
        results.push({ queueId, success: true });
      }

      if (
        table_name === 'sessions' ||
        table_name === 'devices' ||
        table_name === 'rooms' ||
        table_name === 'cafe_tables' ||
        table_name === 'shifts' ||
        table_name === 'invoices' ||
        table_name === 'session_transfers' ||
        table_name === 'session_pauses' ||
        table_name === 'reservations' ||
        table_name === 'shift_expenses' ||
        table_name === 'standalone_orders' ||
        table_name === 'products' ||
        table_name === 'product_categories' ||
        table_name === 'tenant_settings'
      ) {
        touchedSessions = true;
      }
      if (table_name === 'kitchen_orders' || table_name === 'kitchen_order_items' || table_name === 'session_orders') {
        touchedKitchen = true;
      }
    } catch (err: any) {
      results.push({ queueId, success: false, error: err?.message || 'Sync item failed' });
    }
  }

  // Immediately wake up web/mobile Waiter & Kitchen SSE listeners when a Desktop terminal pushes changes
  if (touchedSessions) {
    emitTenantEvent(tenantId, 'session.updated', { source: 'desktop_sync' });
  }
  if (touchedKitchen) {
    emitTenantEvent(tenantId, 'order.status_changed', { source: 'desktop_sync' });
  }

  res.json({ success: true, results });
}

/** GET /api/auth/cloud-sync/pull — Tenant-scoped pull proxy for Desktop sync engine. */
export async function cloudSyncPull(req: Request, res: Response) {
  if (!cloudSupabase) throw badRequest('Cloud Supabase not configured');
  const tenantId = req.user?.tenant_id;
  const userRole = req.user?.role;
  if (!tenantId) throw unauthorized('Missing tenant scope');
  const isStaffOrAdmin = userRole === 'admin' || userRole === 'staff';
  const scope = String(req.query.scope || '').trim().toLowerCase();

  const pickOrNull = (set: Set<string>, id: string | null | undefined) => (id && set.has(id) ? id : null);

  // Chunked parent-row hydrator so tables with >1,000 rows (e.g. customers) never silently truncate
  // and wipe FK references (such as sessions.customer_id = NULL) during full or kitchen-scope syncs.
  const fetchRowsByIdsInChunks = async (
    table: string,
    ids: string[],
    selectCols = '*',
    chunkSize = 200
  ): Promise<any[]> => {
    if (ids.length === 0) return [];
    const out: any[] = [];
    for (let i = 0; i < ids.length; i += chunkSize) {
      const chunk = ids.slice(i, i + chunkSize);
      const { data } = await cloudSupabase!
        .from(table)
        .select(selectCols)
        .eq('tenant_id', tenantId)
        .in('id', chunk);
      if (data && data.length > 0) out.push(...data);
    }
    return out;
  };

  // Ultra-lightweight event-driven sync slice (~5-15 KB) triggered by Cloud SSE events or pre-checkout guard
  if (scope === 'kitchen') {
    const [usersRes, devicesRes, categoriesRes, productsRes, roomsRes, tablesRes, activeSessionsRes, recentSessionsRes, kitchenOrdersRes] =
      await Promise.all([
        cloudSupabase.from('users').select('id').eq('tenant_id', tenantId),
        cloudSupabase.from('devices').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('product_categories').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('products').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('rooms').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('cafe_tables').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).eq('status', 'active'),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false }).limit(50),
        cloudSupabase.from('kitchen_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(60),
      ]);

    const userIds = new Set<string>((usersRes.data || []).map((u: any) => u.id));
    const devices = devicesRes.data || [];
    const deviceIds = new Set<string>(devices.map((d: any) => d.id));
    const categories = categoriesRes.data || [];
    const categoryIds = new Set<string>(categories.map((c: any) => c.id));
    const products = (productsRes.data || []).map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
    const productIds = new Set<string>(products.map((p: any) => p.id));
    const rooms = (roomsRes.data || []).map((r: any) => ({ ...r, device_id: pickOrNull(deviceIds, r.device_id) }));
    const cafe_tables = (tablesRes.data || []).map((t: any) => ({ ...t, device_id: pickOrNull(deviceIds, t.device_id) }));

    const sessionMap = new Map<string, any>();
    for (const s of [...(recentSessionsRes.data || []), ...(activeSessionsRes.data || [])]) {
      sessionMap.set(s.id, s);
    }
    const rawKitchenOrders = kitchenOrdersRes.data || [];
    const missingKoSessionIds = Array.from(
      new Set<string>(
        rawKitchenOrders
          .map((ko: any) => ko.session_id)
          .filter((sid: any): sid is string => Boolean(sid) && !sessionMap.has(sid))
      )
    );
    if (missingKoSessionIds.length > 0) {
      const extraSessions = await fetchRowsByIdsInChunks('sessions', missingKoSessionIds.slice(0, 200));
      for (const s of extraSessions) sessionMap.set(s.id, s);
    }

    // Fetch ONLY the exact customers referenced by active/recent sessions (never capped at 1,000 oldest customers)
    const referencedCustomerIds = Array.from(
      new Set<string>(
        Array.from(sessionMap.values())
          .map((s: any) => s.customer_id)
          .filter((cid: any): cid is string => Boolean(cid))
      )
    );
    const customers = await fetchRowsByIdsInChunks('customers', referencedCustomerIds);
    const customerIds = new Set<string>(customers.map((c: any) => c.id));

    const sessions = Array.from(sessionMap.values())
      .filter((s: any) => s.device_id && deviceIds.has(s.device_id))
      .map((s: any) => ({
        ...s,
        customer_id: pickOrNull(customerIds, s.customer_id),
        created_by: pickOrNull(userIds, s.created_by),
      }));
    const sessionIds = new Set<string>(sessions.map((s: any) => s.id));

    const kitchen_orders = rawKitchenOrders
      .filter((ko: any) => ko.session_id && sessionIds.has(ko.session_id))
      .map((ko: any) => ({
        ...ko,
        created_by: pickOrNull(userIds, ko.created_by),
        preparing_by: pickOrNull(userIds, ko.preparing_by),
        ready_by: pickOrNull(userIds, ko.ready_by),
        delivered_by: pickOrNull(userIds, ko.delivered_by),
        cancelled_by: pickOrNull(userIds, ko.cancelled_by),
      }));
    const kitchenOrderIds = Array.from(new Set<string>(kitchen_orders.map((ko: any) => ko.id)));
    const kitchenOrderIdSet = new Set<string>(kitchenOrderIds);

    const sessionIdList = Array.from(sessionIds);
    const [kitchenItemsRes, sessionOrdersRes] = await Promise.all([
      kitchenOrderIds.length > 0
        ? cloudSupabase.from('kitchen_order_items').select('*').eq('tenant_id', tenantId).in('order_id', kitchenOrderIds)
        : Promise.resolve({ data: [] }),
      sessionIdList.length > 0
        ? cloudSupabase.from('session_orders').select('*').in('session_id', sessionIdList)
        : Promise.resolve({ data: [] }),
    ]);

    const kitchen_order_items = (kitchenItemsRes.data || [])
      .filter((ki: any) => ki.order_id && kitchenOrderIdSet.has(ki.order_id) && ki.product_id && productIds.has(ki.product_id))
      .map((ki: any) => ({ ...ki, category_id: pickOrNull(categoryIds, ki.category_id) }));
    const kitchenItemIds = new Set<string>(kitchen_order_items.map((ki: any) => ki.id));

    const session_orders = (sessionOrdersRes.data || [])
      .filter((so: any) => so.session_id && sessionIds.has(so.session_id) && so.product_id && productIds.has(so.product_id))
      .map((so: any) => ({ ...so, kitchen_order_item_id: pickOrNull(kitchenItemIds, so.kitchen_order_item_id) }));

    res.json({
      success: true,
      scope: 'kitchen',
      data: {
        devices,
        customers,
        product_categories: categories,
        products,
        rooms,
        cafe_tables,
        sessions,
        kitchen_orders,
        kitchen_order_items,
        session_orders,
      },
    });
    return;
  }

  if (!isStaffOrAdmin) {
    // Waiter & Kitchen terminals pull operational tables including recent ended sessions
    // so sessions closed on Cashier/Cloud immediately transition from 'active' -> 'ended' locally
    const [tenantRes, usersRes, devicesRes, categoriesRes, productsRes, roomsRes, tablesRes, activeSessionsRes, recentSessionsRes, kitchenOrdersRes, kitchenItemsRes] =
      await Promise.all([
        cloudSupabase.from('tenants').select('status, plan, expires_at').eq('id', tenantId).maybeSingle(),
        cloudSupabase.from('users').select('id, email, full_name, role, tenant_id, created_at, updated_at').eq('tenant_id', tenantId),
        cloudSupabase.from('devices').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('product_categories').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('products').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('rooms').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('cafe_tables').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).eq('status', 'active'),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false }).limit(100),
        cloudSupabase.from('kitchen_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(200),
        cloudSupabase.from('kitchen_order_items').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(500),
      ]);

    const users = usersRes.data || [];
    const devices = devicesRes.data || [];
    const categories = categoriesRes.data || [];
    const rawProducts = productsRes.data || [];
    const rawRooms = roomsRes.data || [];
    const rawTables = tablesRes.data || [];
    const sessionMap = new Map<string, any>();
    for (const s of [...(recentSessionsRes.data || []), ...(activeSessionsRes.data || [])]) {
      sessionMap.set(s.id, s);
    }
    const baseSessions = Array.from(sessionMap.values());
    const rawKitchenOrders = kitchenOrdersRes.data || [];
    const rawKitchenItems = kitchenItemsRes.data || [];

    // Also include parent sessions referenced by recent kitchen_orders so SQLite FK (kitchen_orders.session_id) never fails
    const missingKoSessionIds = Array.from(
      new Set<string>(
        rawKitchenOrders
          .map((ko: any) => ko.session_id)
          .filter((sid: any): sid is string => Boolean(sid) && !sessionMap.has(sid))
      )
    );
    const extraSessions = missingKoSessionIds.length > 0
      ? await fetchRowsByIdsInChunks('sessions', missingKoSessionIds.slice(0, 200))
      : [];

    const allSessionsCombined = [...baseSessions, ...extraSessions];
    const referencedCustomerIds = Array.from(
      new Set<string>(
        allSessionsCombined
          .map((s: any) => s.customer_id)
          .filter((cid: any): cid is string => Boolean(cid))
      )
    );
    const customers = await fetchRowsByIdsInChunks(
      'customers',
      referencedCustomerIds,
      'id, name, tenant_id, created_at'
    );

    const userIds = new Set<string>(users.map((u: any) => u.id));
    const deviceIds = new Set<string>(devices.map((d: any) => d.id));
    const customerIds = new Set<string>(customers.map((c: any) => c.id));
    const categoryIds = new Set<string>(categories.map((c: any) => c.id));

    const products = rawProducts.map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
    const productIds = new Set<string>(products.map((p: any) => p.id));
    const rooms = rawRooms.map((r: any) => ({ ...r, device_id: pickOrNull(deviceIds, r.device_id) }));
    const cafe_tables = rawTables.map((t: any) => ({ ...t, device_id: pickOrNull(deviceIds, t.device_id) }));

    const sessions = allSessionsCombined
      .filter((s: any) => s.device_id && deviceIds.has(s.device_id))
      .map((s: any) => ({
        ...s,
        customer_id: pickOrNull(customerIds, s.customer_id),
        created_by: pickOrNull(userIds, s.created_by),
      }));
    const sessionIds = new Set<string>(sessions.map((s: any) => s.id));

    const kitchen_orders = rawKitchenOrders
      .filter((ko: any) => ko.session_id && sessionIds.has(ko.session_id))
      .map((ko: any) => ({
        ...ko,
        created_by: pickOrNull(userIds, ko.created_by),
        preparing_by: pickOrNull(userIds, ko.preparing_by),
        ready_by: pickOrNull(userIds, ko.ready_by),
        delivered_by: pickOrNull(userIds, ko.delivered_by),
        cancelled_by: pickOrNull(userIds, ko.cancelled_by),
      }));
    const kitchenOrderIds = new Set<string>(kitchen_orders.map((ko: any) => ko.id));

    const kitchen_order_items = rawKitchenItems
      .filter((ki: any) => ki.order_id && kitchenOrderIds.has(ki.order_id) && ki.product_id && productIds.has(ki.product_id))
      .map((ki: any) => ({ ...ki, category_id: pickOrNull(categoryIds, ki.category_id) }));

    res.json({
      success: true,
      tenant: tenantRes.data || null,
      data: {
        users,
        devices,
        customers,
        product_categories: categories,
        products,
        rooms,
        cafe_tables,
        sessions,
        kitchen_orders,
        kitchen_order_items,
      },
    });
    return;
  }

  const sinceRaw = String(req.query.since || '').trim();
  const forceFull = String(req.query.full || '').trim() === '1';
  const sinceDate = sinceRaw && !forceFull ? new Date(sinceRaw) : null;
  const isIncremental = Boolean(sinceDate && !Number.isNaN(sinceDate.getTime()));
  // 60-second safety overlap prevents missing concurrent cloud commits or minor clock drift
  const safeSince = isIncremental ? new Date(sinceDate!.getTime() - 60_000).toISOString() : null;

  // Order newest-first on all large tables so full sync never truncates recent records behind 1,000 old ones
  let customersQuery = cloudSupabase.from('customers').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let shiftsQuery = cloudSupabase.from('shifts').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false });
  let sessionsQuery = cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false });
  let invoicesQuery = cloudSupabase.from('invoices').select('*').eq('tenant_id', tenantId).order('issued_at', { ascending: false });
  let reservationsQuery = cloudSupabase.from('reservations').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let expensesQuery = cloudSupabase.from('shift_expenses').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let kitchenOrdersQuery = cloudSupabase.from('kitchen_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let kitchenItemsQuery = cloudSupabase.from('kitchen_order_items').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let sessionOrdersQuery = cloudSupabase.from('session_orders').select('*, session:sessions!inner(tenant_id)').eq('session.tenant_id', tenantId).order('created_at', { ascending: false });
  let standaloneQuery = cloudSupabase.from('standalone_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let transfersQuery = cloudSupabase.from('session_transfers').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let pausesQuery = cloudSupabase.from('session_pauses').select('*').eq('tenant_id', tenantId).order('paused_at', { ascending: false });
  let stockLogsQuery = cloudSupabase.from('product_stock_logs').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false });
  let closingsQuery = cloudSupabase.from('monthly_closings').select('*').eq('tenant_id', tenantId).order('updated_at', { ascending: false });

  if (safeSince) {
    const twoDaysAgoIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    customersQuery = customersQuery.gt('created_at', safeSince);
    shiftsQuery = shiftsQuery.or(`status.eq.active,created_at.gt.${safeSince},ended_at.gt.${safeSince}`);
    sessionsQuery = sessionsQuery.or(`status.eq.active,created_at.gt.${safeSince},ended_at.gt.${safeSince}`);
    invoicesQuery = invoicesQuery.or(`paid.eq.false,issued_at.gt.${safeSince},paid_at.gt.${safeSince}`);
    reservationsQuery = reservationsQuery.or(`status.in.(pending,active),created_at.gt.${safeSince},reserved_until.gt.${twoDaysAgoIso}`);
    expensesQuery = expensesQuery.gt('created_at', safeSince);
    kitchenOrdersQuery = kitchenOrdersQuery.or(`status.in.(pending,preparing,ready),updated_at.gt.${safeSince}`);
    kitchenItemsQuery = kitchenItemsQuery.gt('created_at', safeSince);
    sessionOrdersQuery = sessionOrdersQuery.gt('created_at', safeSince);
    standaloneQuery = standaloneQuery.gt('created_at', safeSince);
    transfersQuery = transfersQuery.gt('created_at', safeSince);
    pausesQuery = pausesQuery.or(`resumed_at.is.null,paused_at.gt.${safeSince},resumed_at.gt.${safeSince}`);
    stockLogsQuery = stockLogsQuery.gt('created_at', safeSince);
    closingsQuery = closingsQuery.gt('updated_at', safeSince);
  }

  const [tenantRes, usersRes, devicesRes, customersRes, categoriesRes, productsRes, roomsRes, tablesRes, shiftsRes, sessionsRes, invoicesRes, reservationsRes, expensesRes, kitchenOrdersRes, kitchenItemsRes, ordersRes, standaloneRes, transfersRes, pausesRes, stockLogsRes, closingsRes, tenantSettingsRes, issuedLicense, commercial] =
    await Promise.all([
      cloudSupabase.from('tenants').select('status, plan, expires_at').eq('id', tenantId).maybeSingle(),
      cloudSupabase.from('users').select('id, email, full_name, role, tenant_id, created_at, updated_at').eq('tenant_id', tenantId),
      cloudSupabase.from('devices').select('*').eq('tenant_id', tenantId),
      customersQuery,
      cloudSupabase.from('product_categories').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('products').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('rooms').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('cafe_tables').select('*').eq('tenant_id', tenantId),
      shiftsQuery,
      sessionsQuery,
      invoicesQuery,
      reservationsQuery,
      expensesQuery,
      kitchenOrdersQuery,
      kitchenItemsQuery,
      sessionOrdersQuery,
      standaloneQuery,
      transfersQuery,
      pausesQuery,
      stockLogsQuery,
      closingsQuery,
      cloudSupabase.from('tenant_settings').select('*').eq('tenant_id', tenantId).then((r) => (r.error ? { data: [] } : r)),
      issueSignedLicenseForTenant(tenantId).catch(() => null),
      getCommercialConfig().catch(() => null),
    ]);

  // Enforce strict FK integrity across the returned snapshot so Desktop SQLite (PRAGMA foreign_keys = ON) never rejects any row
  const users = usersRes.data || [];
  const devices = devicesRes.data || [];
  const categories = categoriesRes.data || [];
  const userIds = new Set<string>(users.map((u: any) => u.id));
  const deviceIds = new Set<string>(devices.map((d: any) => d.id));
  const categoryIds = new Set<string>(categories.map((c: any) => c.id));

  const products = (productsRes.data || []).map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
  const productIds = new Set<string>(products.map((p: any) => p.id));
  const rooms = (roomsRes.data || []).map((r: any) => ({ ...r, device_id: pickOrNull(deviceIds, r.device_id) }));
  const cafe_tables = (tablesRes.data || []).map((t: any) => ({ ...t, device_id: pickOrNull(deviceIds, t.device_id) }));

  // Hydrate any parent rows referenced by child rows in BOTH incremental AND full modes
  // so cafés with >1,000 customers/sessions/shifts never lose FK links (e.g. customer_id wiped to NULL)
  const rawSessionsList: any[] = [...(sessionsRes.data || [])];
  const rawShiftsList: any[] = [...(shiftsRes.data || [])];
  const rawCustomersList: any[] = [...(customersRes.data || [])];
  const rawKitchenOrdersList: any[] = [...(kitchenOrdersRes.data || [])];
  const rawInvoicesList: any[] = invoicesRes.data || [];
  const rawReservationsList: any[] = reservationsRes.data || [];
  const rawExpensesList: any[] = [...(expensesRes.data || [])];
  const rawKitchenItemsList: any[] = kitchenItemsRes.data || [];
  const rawSessionOrdersList: any[] = [...(ordersRes.data || [])];
  const rawStandaloneList: any[] = standaloneRes.data || [];
  const rawTransfersList: any[] = transfersRes.data || [];
  const rawPausesList: any[] = pausesRes.data || [];

  // In incremental mode, also include ALL session_orders for active sessions & ALL shift_expenses for active shifts
  // so Desktop can accurately prune voided session orders & deleted shift expenses without full-table scans.
  if (isIncremental) {
    const activeSessIds = rawSessionsList
      .filter((s: any) => s.status === 'active' && s.id)
      .map((s: any) => String(s.id));
    const activeShIds = rawShiftsList
      .filter((sh: any) => sh.status === 'active' && sh.id)
      .map((sh: any) => String(sh.id));

    const [activeSoRes, activeExpRes] = await Promise.all([
      activeSessIds.length > 0
        ? cloudSupabase.from('session_orders').select('*').in('session_id', activeSessIds)
        : Promise.resolve({ data: [] }),
      activeShIds.length > 0
        ? cloudSupabase.from('shift_expenses').select('*').eq('tenant_id', tenantId).in('shift_id', activeShIds)
        : Promise.resolve({ data: [] }),
    ]);

    const seenSoIds = new Set<string>(rawSessionOrdersList.map((so: any) => String(so.id)));
    for (const so of activeSoRes.data || []) {
      if (so.id && !seenSoIds.has(String(so.id))) {
        seenSoIds.add(String(so.id));
        rawSessionOrdersList.push(so);
      }
    }
    const seenExpIds = new Set<string>(rawExpensesList.map((ex: any) => String(ex.id)));
    for (const ex of activeExpRes.data || []) {
      if (ex.id && !seenExpIds.has(String(ex.id))) {
        seenExpIds.add(String(ex.id));
        rawExpensesList.push(ex);
      }
    }
  }

  {
    const presentSessionIds = new Set<string>(rawSessionsList.map((s: any) => s.id));
    const missingSessionIds = Array.from(new Set<string>([
      ...rawInvoicesList.map((r: any) => r.session_id),
      ...rawKitchenOrdersList.map((r: any) => r.session_id),
      ...rawSessionOrdersList.map((r: any) => r.session_id),
      ...rawTransfersList.map((r: any) => r.session_id),
      ...rawPausesList.map((r: any) => r.session_id),
    ].filter((id: any): id is string => Boolean(id) && !presentSessionIds.has(id))));

    const presentShiftIds = new Set<string>(rawShiftsList.map((sh: any) => sh.id));
    const missingShiftIds = Array.from(new Set<string>([
      ...rawInvoicesList.map((r: any) => r.shift_id),
      ...rawExpensesList.map((r: any) => r.shift_id),
      ...rawStandaloneList.map((r: any) => r.shift_id),
    ].filter((id: any): id is string => Boolean(id) && !presentShiftIds.has(id))));

    const presentKitchenOrderIds = new Set<string>(rawKitchenOrdersList.map((ko: any) => ko.id));
    const missingKitchenOrderIds = Array.from(new Set<string>(
      rawKitchenItemsList
        .map((ki: any) => ki.order_id)
        .filter((id: any): id is string => Boolean(id) && !presentKitchenOrderIds.has(id))
    ));

    const [extraSessions, extraShifts, extraKos] = await Promise.all([
      fetchRowsByIdsInChunks('sessions', missingSessionIds),
      fetchRowsByIdsInChunks('shifts', missingShiftIds),
      fetchRowsByIdsInChunks('kitchen_orders', missingKitchenOrderIds),
    ]);

    for (const s of extraSessions) {
      if (!presentSessionIds.has(s.id)) {
        presentSessionIds.add(s.id);
        rawSessionsList.push(s);
      }
    }
    for (const sh of extraShifts) {
      if (!presentShiftIds.has(sh.id)) {
        presentShiftIds.add(sh.id);
        rawShiftsList.push(sh);
      }
    }
    for (const ko of extraKos) {
      if (!presentKitchenOrderIds.has(ko.id)) {
        presentKitchenOrderIds.add(ko.id);
        rawKitchenOrdersList.push(ko);
      }
    }

    const presentCustomerIds = new Set<string>(rawCustomersList.map((c: any) => c.id));
    const missingCustomerIds = Array.from(new Set<string>([
      ...rawSessionsList.map((s: any) => s.customer_id),
      ...rawReservationsList.map((r: any) => r.customer_id),
    ].filter((id: any): id is string => Boolean(id) && !presentCustomerIds.has(id))));

    if (missingCustomerIds.length > 0) {
      const extraCusts = await fetchRowsByIdsInChunks('customers', missingCustomerIds);
      for (const c of extraCusts) {
        if (!presentCustomerIds.has(c.id)) {
          presentCustomerIds.add(c.id);
          rawCustomersList.push(c);
        }
      }
    }
  }

  const customers = rawCustomersList;
  const customerIds = new Set<string>(customers.map((c: any) => c.id));

  const shifts = rawShiftsList.filter((sh: any) => sh.user_id && userIds.has(sh.user_id));
  const shiftIds = new Set<string>(shifts.map((sh: any) => sh.id));

  const sessions = rawSessionsList
    .filter((s: any) => s.device_id && deviceIds.has(s.device_id))
    .map((s: any) => ({
      ...s,
      customer_id: pickOrNull(customerIds, s.customer_id),
      created_by: pickOrNull(userIds, s.created_by),
    }));
  const sessionIds = new Set<string>(sessions.map((s: any) => s.id));

  const invoices = rawInvoicesList
    .filter((inv: any) => inv.session_id && sessionIds.has(inv.session_id))
    .map((inv: any) => ({
      ...inv,
      shift_id: pickOrNull(shiftIds, inv.shift_id),
      created_by: pickOrNull(userIds, inv.created_by),
    }));

  const reservations = rawReservationsList
    .filter((r: any) => r.device_id && deviceIds.has(r.device_id))
    .map((r: any) => ({
      ...r,
      customer_id: pickOrNull(customerIds, r.customer_id),
      created_by: pickOrNull(userIds, r.created_by),
    }));

  const shift_expenses = rawExpensesList
    .filter((ex: any) => !ex.shift_id || shiftIds.has(ex.shift_id))
    .map((ex: any) => ({ ...ex, created_by: pickOrNull(userIds, ex.created_by) }));

  const kitchen_orders = rawKitchenOrdersList
    .filter((ko: any) => ko.session_id && sessionIds.has(ko.session_id))
    .map((ko: any) => ({
      ...ko,
      created_by: pickOrNull(userIds, ko.created_by),
      preparing_by: pickOrNull(userIds, ko.preparing_by),
      ready_by: pickOrNull(userIds, ko.ready_by),
      delivered_by: pickOrNull(userIds, ko.delivered_by),
      cancelled_by: pickOrNull(userIds, ko.cancelled_by),
    }));
  const kitchenOrderIds = new Set<string>(kitchen_orders.map((ko: any) => ko.id));

  const kitchen_order_items = rawKitchenItemsList
    .filter((ki: any) => ki.order_id && kitchenOrderIds.has(ki.order_id) && ki.product_id && productIds.has(ki.product_id))
    .map((ki: any) => ({ ...ki, category_id: pickOrNull(categoryIds, ki.category_id) }));
  const kitchenItemIds = new Set<string>(kitchen_order_items.map((ki: any) => ki.id));

  const session_orders = rawSessionOrdersList
    .filter((so: any) => so.session_id && sessionIds.has(so.session_id) && so.product_id && productIds.has(so.product_id))
    .map((so: any) => ({ ...so, kitchen_order_item_id: pickOrNull(kitchenItemIds, so.kitchen_order_item_id) }));

  const standalone_orders = rawStandaloneList
    .filter((st: any) => st.product_id && productIds.has(st.product_id))
    .map((st: any) => ({
      ...st,
      shift_id: pickOrNull(shiftIds, st.shift_id),
      created_by: pickOrNull(userIds, st.created_by),
    }));

  const session_transfers = rawTransfersList
    .filter((tr: any) => tr.session_id && sessionIds.has(tr.session_id) && tr.from_device_id && deviceIds.has(tr.from_device_id) && tr.to_device_id && deviceIds.has(tr.to_device_id))
    .map((tr: any) => ({ ...tr, transferred_by: pickOrNull(userIds, tr.transferred_by) }));

  const session_pauses = rawPausesList
    .filter((p: any) => p.session_id && sessionIds.has(p.session_id))
    .map((p: any) => ({
      ...p,
      paused_by: pickOrNull(userIds, p.paused_by),
      resumed_by: pickOrNull(userIds, p.resumed_by),
    }));

  const product_stock_logs = (stockLogsRes.data || [])
    .filter((sl: any) => sl.product_id && productIds.has(sl.product_id))
    .map((sl: any) => ({ ...sl, actor_id: pickOrNull(userIds, sl.actor_id) }));

  const monthly_closings = (closingsRes.data || []).map((mc: any) => ({
    ...mc,
    closed_by: pickOrNull(userIds, mc.closed_by),
  }));

  const tenant_settings = (tenantSettingsRes.data || []).map((ts: any) => ({
    ...ts,
    updated_by: pickOrNull(userIds, ts.updated_by),
  }));

  void touchTenantUserActivity(tenantId, req.user?.id ?? null, { isSync: true, req });

  res.json({
    success: true,
    incremental: isIncremental,
    tenant: tenantRes.data || null,
    // Additive V2 license refresh fields (ignored by v1.5.0 desktop clients)
    license: issuedLicense?.license ?? null,
    signedLicenseToken: issuedLicense?.signedLicenseToken ?? null,
    licenseKeyId: issuedLicense?.licenseKeyId ?? null,
    serverTime: issuedLicense?.serverTime ?? new Date().toISOString(),
    commercial,
    data: {
      users,
      devices,
      customers,
      product_categories: categories,
      products,
      rooms,
      cafe_tables,
      shifts,
      sessions,
      invoices,
      reservations,
      shift_expenses,
      kitchen_orders,
      kitchen_order_items,
      session_orders,
      standalone_orders,
      session_transfers,
      session_pauses,
      product_stock_logs,
      monthly_closings,
      tenant_settings,
    },
  });
}

/** POST /api/auth/sync — Manually trigger bidirectional cloud sync. */
export async function triggerSync(_req: Request, res: Response) {
  if (isCloudSyncDisabled()) {
    res.json({
      success: false,
      disabled: true,
      message: 'المزامنة السحابية معطّلة في وضع التشغيل المحلي (Offline LAN Mode).',
    });
    return;
  }
  const { runSync } = require('../lib/sync-engine');
  const result = await runSync({ forceFullPull: true });
  if (result?.authExpired) {
    res.json({
      success: false,
      authExpired: true,
      pushed: result.pushed ?? 0,
      failedPush: result.failedPush ?? 0,
      pulled: false,
      message: 'انتهت جلسة الربط السحابي — يرجى تسجيل الخروج وتسجيل الدخول مرة أخرى أثناء الاتصال بالإنترنت.',
    });
    return;
  }
  if (result && result.ok === false) {
    res.json({
      success: false,
      pushed: result.pushed ?? 0,
      failedPush: result.failedPush ?? 0,
      pulled: Boolean(result.pulled),
      error: result.error,
      message: 'تعذرت المزامنة مع السحابة حالياً. تأكد من الاتصال بالإنترنت وحاول مرة أخرى.',
    });
    return;
  }
  res.json({
    success: true,
    pushed: result?.pushed ?? 0,
    failedPush: result?.failedPush ?? 0,
    pulled: Boolean(result?.pulled),
    message: 'Synchronization completed successfully',
  });
}

