import { Request, Response } from 'express';
import { supabase, localDb } from '../lib/supabase';
import { badRequest, unauthorized, conflict } from '../lib/errors';
import { hashPassword, verifyPassword, signToken, signSyncToken, signRefreshToken, verifyRefreshToken, constantTimeEqual } from '../lib/local-auth';
import crypto from 'crypto';
import { cloudSupabase, createCloudAuthClient } from '../lib/cloud-supabase';
import { getDb, saveDatabase, setActiveTenantConfig, getActiveTenantConfig, getActiveTenantId, updateActiveTenantStatus } from '../lib/database';
import { isSubscriptionExpired } from '../middleware/license';
import { invalidateTenantStatusCache } from '../middleware/auth';
import { emitTenantEvent } from '../lib/realtime';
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

        // Check cloud tenant subscription status & expiration FIRST
        if (tenantId) {
          const { data: cloudTenant } = await cloudSupabase
            .from('tenants')
            .select('status, name, plan, expires_at')
            .eq('id', tenantId)
            .maybeSingle();

          if (cloudTenant) {
            if (process.env.OFFLINE_MODE === 'true') {
              try {
                setActiveTenantConfig({
                  tenant_id: tenantId,
                  tenant_name: cloudTenant.name || fullName,
                  owner_email: userEmail,
                  status: cloudTenant.status,
                  plan: cloudTenant.plan,
                  expires_at: cloudTenant.expires_at ?? null,
                });
              } catch (e) {
                console.warn('[auth] Failed to update local tenant_config:', e);
              }
            }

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

        // Cache user credentials locally in SQLite for offline access (offline mode only)
        if (process.env.OFFLINE_MODE === 'true') {
          try {
            const db = getDb();
            const localHash = hashPassword(password);
            db.run(
              `INSERT OR REPLACE INTO users (id, email, full_name, role, password_hash, tenant_id) VALUES (?, ?, ?, ?, ?, ?)`,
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

        res.json({
          user: { id: userId, email: userEmail, full_name: fullName, role, tenant_id: tenantId },
          token: accessToken,
          refreshToken,
        });
        return;
      }
    } catch (cloudErr) {
      console.warn('[auth] Cloud login error, falling back to local DB:', cloudErr);
    }
  }

  // 2. Fall back to local SQLite DB (offline mode only)
  if (process.env.OFFLINE_MODE !== 'true' && cloudSupabase) {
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
    | { ok: true; tenant: any; user: any; syncToken: string | null }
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
      return { ok: true, tenant: body.tenant, user: body.user, syncToken: body.syncToken || null };
    } catch {
      return { ok: false };
    }
  };

  if (!localPasswordValid) {
    // Allow online login on packaged Desktop for ANY valid Cloud account (new tenant, new employee, or changed password)
    const proxyRes = await tryCloudProxyAuth();
    if (proxyRes.ok) {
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
      const db = getDb();
      setActiveTenantConfig({
        tenant_id: proxyRes.tenant.id,
        tenant_name: proxyRes.tenant.name || cleanEmail,
        owner_email: cleanEmail,
        status: proxyRes.tenant.status,
        plan: proxyRes.tenant.plan || 'monthly_full',
        expires_at: proxyRes.tenant.expires_at ?? null,
        sync_token: proxyRes.syncToken,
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
      throw unauthorized('Invalid email or password');
    }
  } else {
    // Check local subscription status for the matched local tenant
    if (localTenantConfig && (!user.tenant_id || localTenantConfig.tenant_id === user.tenant_id)) {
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
            status: proxyRes.tenant.status,
            plan: proxyRes.tenant.plan || localTenantConfig?.plan || 'monthly_full',
            expires_at: proxyRes.tenant.expires_at ?? null,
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

// ─── POST /api/auth/signup ────────────────────────────────────────────────

/** Create a new account. Handles both offline and online modes. */
export async function signup(req: Request, res: Response): Promise<void> {
  const { email, password, fullName } = req.body;
  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (!email || !password) {
    throw badRequest('Email and password are required');
  }

  if (isOffline) {
    // SECURITY: Block open self-registration once the terminal is activated or has an existing admin
    const activeConfig = getActiveTenantConfig();
    const { data: existingAdmins } = await localDb
      .from('users')
      .select('id')
      .eq('role', 'admin')
      .limit(1);

    if (activeConfig || (existingAdmins && existingAdmins.length > 0)) {
      res.status(403).json({
        error: {
          message: 'Self-registration is disabled. Please ask your café administrator to create an employee account.',
          code: 'SIGNUP_DISABLED',
        },
      });
      return;
    }

    // Check if email already exists locally
    const { data: existingUser } = await supabase
      .from('users')
      .select('id')
      .eq('email', email)
      .maybeSingle();

    if (existingUser) {
      throw conflict('An account with this email already exists', 'EMAIL_EXISTS');
    }

    const userId = crypto.randomUUID();
    const passwordHash = hashPassword(password);
    const userRole = 'staff'; // default role

    // Insert user locally in SQLite
    const { error } = await supabase
      .from('users')
      .insert({
        id: userId,
        email,
        full_name: fullName || email.split('@')[0],
        role: userRole,
        password_hash: passwordHash,
      });

    if (error) {
      throw badRequest(error.message);
    }

    const accessToken = signToken({ id: userId, email, role: userRole });
    const refreshToken = signRefreshToken({ id: userId });

    setAuthCookies(res, accessToken, refreshToken);

    res.status(201).json({
      message: 'Account created successfully.',
      user: {
        id: userId,
        email,
        full_name: fullName || email.split('@')[0],
        role: userRole,
      },
      token: accessToken,
      refreshToken,
    });
  } else {
    // Cloud Mode: self-signup is disabled.
    // All accounts must be created through the admin panel (createEmployee)
    // or via Super Admin tenant registration (registerTenant).
    // Allowing open signup would create orphaned accounts with no tenant_id,
    // which multiple controllers handle inconsistently.
    res.status(403).json({
      error: {
        message: 'Self-registration is not available. Please contact your café administrator to create an account.',
        code: 'SIGNUP_DISABLED',
      },
    });
  }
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

  // SECURITY: Verify tenant subscription is still active & unexpired before minting new tokens
  const profileTenantId = (profile as any).tenant_id ?? null;
  if (process.env.OFFLINE_MODE === 'true') {
    const localCfg = getActiveTenantConfig();
    if (localCfg && ((localCfg.status !== 'active' && localCfg.status !== 'trial') || isSubscriptionExpired(localCfg.expires_at))) {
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

    if (cloudTenant && ((cloudTenant.status !== 'active' && cloudTenant.status !== 'trial') || isSubscriptionExpired(cloudTenant.expires_at))) {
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

/** GET /api/auth/status — Check if app is activated locally. */
export async function getActivationStatus(_req: Request, res: Response) {
  // In Cloud / Multi-Tenant mode (Railway), the server serves all tenants directly via Supabase Auth
  if (process.env.OFFLINE_MODE !== 'true') {
    res.json({ status: 'active', tenant: null, mode: 'cloud' });
    return;
  }

  let status = 'unactivated';
  let tenant = null;

  try {
    const config = getActiveTenantConfig();
    if (config) {
      const expired = isSubscriptionExpired(config.expires_at);
      status = expired ? 'suspended' : (config.status || 'unactivated');
      tenant = {
        tenant_id: config.tenant_id,
        name: config.tenant_name,
        owner_email: config.owner_email,
        status,
        plan: config.plan || 'monthly_full',
        expires_at: config.expires_at || null,
      };
    }
  } catch (err) {
    // If table doesn't exist yet, it's considered unactivated
  }

  res.json({ status, tenant });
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

    const { tenant, user, syncToken, devices: cloudDevices = [], products: cloudProducts = [] } = body;
    const db = getDb();

    setActiveTenantConfig({
      tenant_id: tenant.id,
      tenant_name: tenant.name,
      owner_email: email,
      status: tenant.status,
      plan: tenant.plan || 'monthly_full',
      expires_at: tenant.expires_at || null,
      sync_token: syncToken || null,
    });

    const localHash = hashPassword(password);
    db.run(
      `INSERT OR REPLACE INTO users (id, email, full_name, role, password_hash, tenant_id) VALUES (?, ?, ?, ?, ?, ?)`,
      [user.id, email.trim().toLowerCase(), user.full_name || email.split('@')[0], user.role || 'admin', localHash, tenant.id]
    );

    for (const dev of cloudDevices) {
      db.run(
        `INSERT INTO devices (id, name, type, status, specs, hourly_rate, hourly_rate_multi, archived, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, type = excluded.type, status = excluded.status, specs = excluded.specs,
           hourly_rate = excluded.hourly_rate, hourly_rate_multi = excluded.hourly_rate_multi,
           archived = excluded.archived, tenant_id = excluded.tenant_id`,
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
        `INSERT INTO products (id, name, price, cost_price, stock, tenant_id) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, price = excluded.price, cost_price = excluded.cost_price,
           stock = excluded.stock, tenant_id = excluded.tenant_id`,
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
    `INSERT OR REPLACE INTO users (id, email, full_name, role, password_hash, tenant_id) VALUES (?, ?, ?, ?, ?, ?)`,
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
          `INSERT INTO devices (id, name, type, status, specs, hourly_rate, hourly_rate_multi, archived, tenant_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             type = excluded.type,
             status = excluded.status,
             specs = excluded.specs,
             hourly_rate = excluded.hourly_rate,
             hourly_rate_multi = excluded.hourly_rate_multi,
             archived = excluded.archived,
             tenant_id = excluded.tenant_id`,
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
          `INSERT INTO products (id, name, price, tenant_id) VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             price = excluded.price,
             tenant_id = excluded.tenant_id`,
          [prod.id, prod.name, prod.price || 0, tenant.id]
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
function calculateDefaultExpiry(plan: string): string {
  const date = new Date();
  switch (plan) {
    case 'trial':
      date.setDate(date.getDate() + 2); // يومين
      break;
    case 'monthly_mobile':
    case 'monthly_full':
      date.setDate(date.getDate() + 30);
      break;
    case 'quarterly_full':
      date.setDate(date.getDate() + 90);
      break;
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
    status = 'active',
    plan = 'monthly_full',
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

  const computedExpiry = expires_at || calculateDefaultExpiry(plan);

  // 1. Create User in Supabase Auth
  const { data: authData, error: authErr } = await cloudSupabase.auth.admin.createUser({
    email: ownerEmail,
    password: ownerPassword,
    email_confirm: true,
  });

  if (authErr || !authData.user) {
    throw badRequest(authErr?.message || 'Failed to create user in Supabase Auth');
  }

  const userId = authData.user.id;

  // 2. Create Tenant (with graceful fallback if plan/expires_at columns are pending)
  const tenantId = crypto.randomUUID();
  let tenantInsertPayload: any = {
    id: tenantId,
    name: tenantName,
    owner_email: ownerEmail,
    status,
    plan,
    expires_at: computedExpiry,
  };

  let { error: tenantErr } = await cloudSupabase.from('tenants').insert(tenantInsertPayload);

  if (tenantErr) {
    // If Supabase table schema doesn't yet have plan or expires_at columns, retry with base fields
    console.warn('[SuperAdmin] Insert with plan/expires_at failed, retrying base fields:', tenantErr.message);
    const retry = await cloudSupabase.from('tenants').insert({
      id: tenantId,
      name: tenantName,
      owner_email: ownerEmail,
      status,
    });
    tenantErr = retry.error;
  }

  if (tenantErr) {
    // Rollback user
    await cloudSupabase.auth.admin.deleteUser(userId);
    throw badRequest(tenantErr.message || 'Failed to create tenant profile');
  }

  // 3. Create User Profile (upsert to handle trigger auto-inserts)
  const { error: userErr } = await cloudSupabase.from('users').upsert({
    id: userId,
    email: ownerEmail,
    full_name: ownerFullName,
    role: 'admin',
    tenant_id: tenantId,
  });

  if (userErr) {
    // Rollback
    await cloudSupabase.from('tenants').delete().eq('id', tenantId);
    await cloudSupabase.auth.admin.deleteUser(userId);
    throw badRequest(userErr.message || 'Failed to create user profile');
  }

  res.status(201).json({
    success: true,
    message: 'Cyber café registered successfully!',
    tenant: {
      id: tenantId,
      name: tenantName,
      owner_email: ownerEmail,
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
  if (tenant.status !== 'active' && tenant.status !== 'trial') {
    res.status(403).json({ error: { message: `Subscription ${tenant.status}.`, code: 'SUBSCRIPTION_INACTIVE' } });
    return;
  }
  if (isSubscriptionExpired(tenant.expires_at)) {
    res.status(403).json({ error: { message: 'Subscription expired.', code: 'SUBSCRIPTION_EXPIRED' } });
    return;
  }

  const [devRes, prodRes] = await Promise.all([
    cloudSupabase.from('devices').select('*').eq('tenant_id', tenant.id),
    cloudSupabase.from('products').select('*').eq('tenant_id', tenant.id),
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

  const results: Array<{ queueId: number; success: boolean; error?: string }> = [];
  let touchedSessions = false;
  let touchedKitchen = false;

  for (const item of items.slice(0, 100)) {
    const { queueId, table_name, record_id, operation, record } = item;
    if (!ALLOWED_SYNC_TABLES.has(table_name) || (!isStaffOrAdmin && !WAITER_KITCHEN_SYNC_PUSH_TABLES.has(table_name))) {
      results.push({ queueId, success: false, error: `Disallowed table: ${table_name}` });
      continue;
    }

    try {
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
        const { error } = await cloudSupabase.from(table_name).upsert(sanitized);
        if (error) throw error;
        results.push({ queueId, success: true });
      } else {
        results.push({ queueId, success: true });
      }

      if (table_name === 'sessions' || table_name === 'devices') touchedSessions = true;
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

  // Ultra-lightweight event-driven sync slice (~5-15 KB) triggered by Cloud SSE events or pre-checkout guard
  if (scope === 'kitchen') {
    const [usersRes, devicesRes, customersRes, categoriesRes, productsRes, activeSessionsRes, recentSessionsRes, kitchenOrdersRes] =
      await Promise.all([
        cloudSupabase.from('users').select('id').eq('tenant_id', tenantId),
        cloudSupabase.from('devices').select('id').eq('tenant_id', tenantId),
        cloudSupabase.from('customers').select('id').eq('tenant_id', tenantId),
        cloudSupabase.from('product_categories').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('products').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).eq('status', 'active'),
        cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false }).limit(50),
        cloudSupabase.from('kitchen_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(60),
      ]);

    const userIds = new Set<string>((usersRes.data || []).map((u: any) => u.id));
    const deviceIds = new Set<string>((devicesRes.data || []).map((d: any) => d.id));
    const customerIds = new Set<string>((customersRes.data || []).map((c: any) => c.id));
    const categories = categoriesRes.data || [];
    const categoryIds = new Set<string>(categories.map((c: any) => c.id));
    const products = (productsRes.data || []).map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
    const productIds = new Set<string>(products.map((p: any) => p.id));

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
      const extraRes = await cloudSupabase
        .from('sessions')
        .select('*')
        .eq('tenant_id', tenantId)
        .in('id', missingKoSessionIds.slice(0, 60));
      for (const s of extraRes.data || []) sessionMap.set(s.id, s);
    }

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
        product_categories: categories,
        products,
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
    const [tenantRes, usersRes, devicesRes, customersRes, categoriesRes, productsRes, roomsRes, tablesRes, activeSessionsRes, recentSessionsRes, kitchenOrdersRes, kitchenItemsRes] =
      await Promise.all([
        cloudSupabase.from('tenants').select('status, plan, expires_at').eq('id', tenantId).maybeSingle(),
        cloudSupabase.from('users').select('id, email, full_name, role, tenant_id, created_at, updated_at').eq('tenant_id', tenantId),
        cloudSupabase.from('devices').select('*').eq('tenant_id', tenantId),
        cloudSupabase.from('customers').select('id, name, tenant_id, created_at').eq('tenant_id', tenantId),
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
    const customers = customersRes.data || [];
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
    let extraSessions: any[] = [];
    if (missingKoSessionIds.length > 0) {
      const extraRes = await cloudSupabase
        .from('sessions')
        .select('*')
        .eq('tenant_id', tenantId)
        .in('id', missingKoSessionIds.slice(0, 200));
      extraSessions = extraRes.data || [];
    }

    const userIds = new Set<string>(users.map((u: any) => u.id));
    const deviceIds = new Set<string>(devices.map((d: any) => d.id));
    const customerIds = new Set<string>(customers.map((c: any) => c.id));
    const categoryIds = new Set<string>(categories.map((c: any) => c.id));

    const products = rawProducts.map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
    const productIds = new Set<string>(products.map((p: any) => p.id));
    const rooms = rawRooms.map((r: any) => ({ ...r, device_id: pickOrNull(deviceIds, r.device_id) }));
    const cafe_tables = rawTables.map((t: any) => ({ ...t, device_id: pickOrNull(deviceIds, t.device_id) }));

    const sessions = [...baseSessions, ...extraSessions]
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

  const [tenantRes, usersRes, devicesRes, customersRes, categoriesRes, productsRes, roomsRes, tablesRes, shiftsRes, sessionsRes, invoicesRes, reservationsRes, expensesRes, kitchenOrdersRes, kitchenItemsRes, ordersRes, standaloneRes, transfersRes, pausesRes, stockLogsRes, closingsRes] =
    await Promise.all([
      cloudSupabase.from('tenants').select('status, plan, expires_at').eq('id', tenantId).maybeSingle(),
      cloudSupabase.from('users').select('id, email, full_name, role, tenant_id, created_at, updated_at').eq('tenant_id', tenantId),
      cloudSupabase.from('devices').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('customers').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('product_categories').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('products').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('rooms').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('cafe_tables').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('shifts').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false }),
      cloudSupabase.from('sessions').select('*').eq('tenant_id', tenantId).order('started_at', { ascending: false }),
      cloudSupabase.from('invoices').select('*').eq('tenant_id', tenantId).order('issued_at', { ascending: false }),
      cloudSupabase.from('reservations').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('shift_expenses').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('kitchen_orders').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }),
      cloudSupabase.from('kitchen_order_items').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('session_orders').select('*, session:sessions!inner(tenant_id)').eq('session.tenant_id', tenantId),
      cloudSupabase.from('standalone_orders').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('session_transfers').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('session_pauses').select('*').eq('tenant_id', tenantId),
      cloudSupabase.from('product_stock_logs').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }),
      cloudSupabase.from('monthly_closings').select('*').eq('tenant_id', tenantId),
    ]);

  // Enforce strict FK integrity across the returned snapshot so Desktop SQLite (PRAGMA foreign_keys = ON) never rejects any row
  const users = usersRes.data || [];
  const devices = devicesRes.data || [];
  const customers = customersRes.data || [];
  const categories = categoriesRes.data || [];
  const userIds = new Set<string>(users.map((u: any) => u.id));
  const deviceIds = new Set<string>(devices.map((d: any) => d.id));
  const customerIds = new Set<string>(customers.map((c: any) => c.id));
  const categoryIds = new Set<string>(categories.map((c: any) => c.id));

  const products = (productsRes.data || []).map((p: any) => ({ ...p, category_id: pickOrNull(categoryIds, p.category_id) }));
  const productIds = new Set<string>(products.map((p: any) => p.id));
  const rooms = (roomsRes.data || []).map((r: any) => ({ ...r, device_id: pickOrNull(deviceIds, r.device_id) }));
  const cafe_tables = (tablesRes.data || []).map((t: any) => ({ ...t, device_id: pickOrNull(deviceIds, t.device_id) }));

  const shifts = (shiftsRes.data || []).filter((sh: any) => sh.user_id && userIds.has(sh.user_id));
  const shiftIds = new Set<string>(shifts.map((sh: any) => sh.id));

  const sessions = (sessionsRes.data || [])
    .filter((s: any) => s.device_id && deviceIds.has(s.device_id))
    .map((s: any) => ({
      ...s,
      customer_id: pickOrNull(customerIds, s.customer_id),
      created_by: pickOrNull(userIds, s.created_by),
    }));
  const sessionIds = new Set<string>(sessions.map((s: any) => s.id));

  const invoices = (invoicesRes.data || [])
    .filter((inv: any) => inv.session_id && sessionIds.has(inv.session_id))
    .map((inv: any) => ({
      ...inv,
      shift_id: pickOrNull(shiftIds, inv.shift_id),
      created_by: pickOrNull(userIds, inv.created_by),
    }));

  const reservations = (reservationsRes.data || [])
    .filter((r: any) => r.device_id && deviceIds.has(r.device_id))
    .map((r: any) => ({
      ...r,
      customer_id: pickOrNull(customerIds, r.customer_id),
      created_by: pickOrNull(userIds, r.created_by),
    }));

  const shift_expenses = (expensesRes.data || [])
    .filter((ex: any) => ex.shift_id && shiftIds.has(ex.shift_id))
    .map((ex: any) => ({ ...ex, created_by: pickOrNull(userIds, ex.created_by) }));

  const kitchen_orders = (kitchenOrdersRes.data || [])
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

  const kitchen_order_items = (kitchenItemsRes.data || [])
    .filter((ki: any) => ki.order_id && kitchenOrderIds.has(ki.order_id) && ki.product_id && productIds.has(ki.product_id))
    .map((ki: any) => ({ ...ki, category_id: pickOrNull(categoryIds, ki.category_id) }));
  const kitchenItemIds = new Set<string>(kitchen_order_items.map((ki: any) => ki.id));

  const session_orders = (ordersRes.data || [])
    .filter((so: any) => so.session_id && sessionIds.has(so.session_id) && so.product_id && productIds.has(so.product_id))
    .map((so: any) => ({ ...so, kitchen_order_item_id: pickOrNull(kitchenItemIds, so.kitchen_order_item_id) }));

  const standalone_orders = (standaloneRes.data || [])
    .filter((st: any) => st.product_id && productIds.has(st.product_id))
    .map((st: any) => ({
      ...st,
      shift_id: pickOrNull(shiftIds, st.shift_id),
      created_by: pickOrNull(userIds, st.created_by),
    }));

  const session_transfers = (transfersRes.data || [])
    .filter((tr: any) => tr.session_id && sessionIds.has(tr.session_id) && tr.from_device_id && deviceIds.has(tr.from_device_id) && tr.to_device_id && deviceIds.has(tr.to_device_id))
    .map((tr: any) => ({ ...tr, transferred_by: pickOrNull(userIds, tr.transferred_by) }));

  const session_pauses = (pausesRes.data || [])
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
    },
  });
}

/** POST /api/auth/sync — Manually trigger bidirectional cloud sync. */
export async function triggerSync(_req: Request, res: Response) {
  const { runSync } = require('../lib/sync-engine');
  await runSync();
  res.json({
    success: true,
    message: 'Synchronization completed successfully',
  });
}

