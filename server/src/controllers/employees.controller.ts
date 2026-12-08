import { Request, Response } from 'express';
import { supabase, localDb } from '../lib/supabase';
import { badRequest, unauthorized, conflict, notFound } from '../lib/errors';
import { hashPassword } from '../lib/local-auth';
import { cloudSupabase } from '../lib/cloud-supabase';
import { getDb, saveDatabase, getActiveTenantId, getActiveTenantConfig } from '../lib/database';
import { triggerImmediateSync, isCloudSyncDisabled } from '../lib/sync-engine';
import { emitTenantEvent } from '../lib/realtime';
import crypto from 'crypto';

/**
 * GET /api/employees
 * List all registered employees for the current tenant.
 * Uses cloud Supabase directly when running in cloud mode; uses local SQLite + background sync in offline mode.
 */
export async function listEmployees(req: Request, res: Response) {
  const tenantId = req.user?.tenant_id;

  if (!tenantId) {
    // Fail-safe: no tenant = no data (prevents cross-tenant leaks if tenant_id is null)
    res.json([]);
    return;
  }

  const isOffline = process.env.OFFLINE_MODE === 'true';
  if (!isOffline && cloudSupabase) {
    const { data: cloudUsers, error } = await cloudSupabase
      .from('users')
      .select('id, email, full_name, role, created_at')
      .eq('tenant_id', tenantId)
      .order('created_at', { ascending: false });

    if (error) throw badRequest(error.message);
    res.json(cloudUsers || []);
    return;
  }

  const db = getDb();

  // Return local data immediately
  const { data: users, error } = await localDb
    .from('users')
    .select('id, email, full_name, role, created_at')
    .eq('tenant_id', tenantId);

  if (error) throw badRequest(error.message);
  res.json(users || []);

  // Fire-and-forget: sync from cloud in the background
  if (cloudSupabase && tenantId) {
    syncEmployeesFromCloud(db, tenantId).catch((err) => {
      console.warn('[employees] Background cloud sync failed:', err.message);
    });
  }
}

/**
 * POST /api/employees
 * Create a new employee (Admin only).
 * Enforces strict tenant isolation: never overwrites passwords or steals existing accounts belonging to other tenants.
 */
export async function createEmployee(req: Request, res: Response) {
  const { email, password, full_name, role } = req.body;

  if (!email || !password || !role) {
    throw badRequest('Email, password, and role are required');
  }

  const cleanEmail = email.trim().toLowerCase();
  const tenantId = req.user?.tenant_id;

  if (!tenantId) {
    throw badRequest('Cannot create employee: your account has no tenant association');
  }

  const isOffline = process.env.OFFLINE_MODE === 'true';

  // Check if email already exists locally in this tenant (when offline DB is active)
  if (isOffline) {
    const { data: existingLocal } = await localDb
      .from('users')
      .select('id, tenant_id')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (existingLocal) {
      throw conflict('An employee with this email already exists');
    }
  }

  const passwordHash = hashPassword(password);
  let userId: string = crypto.randomUUID();
  const resolvedFullName = full_name || cleanEmail.split('@')[0];
  let cloudSynced = false;

  // Create in Supabase Cloud if cloudSupabase is configured
  if (cloudSupabase) {
    // SECURITY: Check cloud users table FIRST to prevent cross-tenant account hijacking
    const { data: existingCloudUser, error: existingCloudErr } = await cloudSupabase
      .from('users')
      .select('id, tenant_id')
      .eq('email', cleanEmail)
      .maybeSingle();

    if (existingCloudErr) {
      if (!isOffline) throw badRequest(existingCloudErr.message);
      console.warn('[employees] Cloud lookup failed, proceeding locally:', existingCloudErr.message);
    } else if (existingCloudUser) {
      throw conflict('An account with this email already exists');
    }

    try {
      const { data: authData, error: authErr } = await cloudSupabase.auth.admin.createUser({
        email: cleanEmail,
        password,
        email_confirm: true,
        user_metadata: { full_name: resolvedFullName },
      });

      if (authErr || !authData?.user) {
        // SECURITY: Never look up and overwrite passwords of existing auth users across tenants
        const msg = authErr?.message || 'Failed to create employee account';
        if (/already|exists|registered/i.test(msg)) {
          throw conflict('An account with this email already exists');
        }
        if (!isOffline) {
          throw badRequest(msg);
        }
        console.warn('[employees] Cloud auth createUser failed in offline mode, caching locally:', msg);
      } else {
        userId = authData.user.id;

        // Use upsert(onConflict: 'id') because Supabase's handle_new_user() trigger
        // automatically creates the public.users row upon auth.admin.createUser().
        const { error: cloudDbErr } = await cloudSupabase
          .from('users')
          .upsert(
            {
              id: userId,
              email: cleanEmail,
              full_name: resolvedFullName,
              role,
              tenant_id: tenantId,
            },
            { onConflict: 'id' }
          );

        if (cloudDbErr) {
          // Rollback orphaned auth user if profile upsert fails
          await cloudSupabase.auth.admin.deleteUser(userId).catch(() => {});
          throw badRequest(cloudDbErr.message);
        } else {
          cloudSynced = true;
          console.log(`[employees] Employee ${cleanEmail} (${userId}) created and synced to Supabase Cloud.`);
        }
      }
    } catch (cloudErr: any) {
      if (cloudErr?.status === 409 || cloudErr?.status === 400) {
        throw cloudErr;
      }
      if (!isOffline) throw cloudErr;
      console.warn('[employees] Cloud sync failed during creation, caching locally:', cloudErr.message);
    }
  } else if (isOffline && !isCloudSyncDisabled()) {
    // Packaged Desktop path (no bundled service-role key): proxy employee creation to Cloud API
    // so Cloud auth.users + public.users share the exact same UUID and all shifts/sessions sync cleanly.
    const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
    const cfg = getActiveTenantConfig(getDb());
    if (cloudApiUrl && cfg?.sync_token && !process.env.VITEST) {
      try {
        const resp = await fetch(`${cloudApiUrl}/api/employees`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.sync_token}`,
          },
          body: JSON.stringify({ email: cleanEmail, password, full_name: resolvedFullName, role }),
          signal: AbortSignal.timeout(10000),
        });
        const body: any = await resp.json().catch(() => ({}));
        if (resp.ok && body?.id) {
          userId = body.id;
          cloudSynced = true;
          console.log(`[employees] Employee ${cleanEmail} (${userId}) created on Cloud via proxy.`);
        } else if (resp.status === 409) {
          throw conflict(body?.error?.message || 'An account with this email already exists');
        } else if (resp.status === 400) {
          throw badRequest(body?.error?.message || 'Invalid employee data');
        } else {
          console.warn(`[employees] Proxy cloud create returned HTTP ${resp.status}, caching locally.`);
        }
      } catch (proxyErr: any) {
        if (proxyErr?.status === 409 || proxyErr?.status === 400) throw proxyErr;
        console.warn('[employees] Proxy cloud create unavailable (offline), caching locally:', proxyErr?.message || proxyErr);
      }
    }
  }

  // Save/cache locally in SQLite when running in offline mode
  if (isOffline) {
    const db = getDb();
    db.run(
      `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         email = excluded.email,
         full_name = excluded.full_name,
         role = excluded.role,
         password_hash = excluded.password_hash,
         tenant_id = excluded.tenant_id,
         synced = excluded.synced,
         synced_at = excluded.synced_at`,
      [userId, cleanEmail, resolvedFullName, role, passwordHash, tenantId, cloudSynced ? 1 : 0, cloudSynced ? new Date().toISOString() : null]
    );
    if (!cloudSynced) {
      try {
        db.run(
          `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('users', ?, 'INSERT', ?)`,
          [userId, JSON.stringify({ email: cleanEmail, full_name: resolvedFullName, role, tenant_id: tenantId })]
        );
      } catch { }
    }
    saveDatabase();
  }

  emitTenantEvent(tenantId, 'session.updated', { action: 'employee_created', employeeId: userId });
  if (!cloudSynced) triggerImmediateSync();

  res.status(201).json({ id: userId, email: cleanEmail, full_name: resolvedFullName, role });
}

/**
 * PATCH /api/employees/:id
 * Update an existing employee (Admin only).
 * Verifies tenant ownership BEFORE performing any Supabase Auth admin mutation.
 */
export async function updateEmployee(req: Request, res: Response) {
  const { id } = req.params;
  const { full_name, role, password } = req.body;
  const tenantId = req.user?.tenant_id;

  if (!tenantId) {
    throw badRequest('Cannot update employee: your account has no tenant association');
  }

  const isOffline = process.env.OFFLINE_MODE === 'true';

  // SECURITY (IDOR Fix): Verify the target employee belongs to the caller's tenant FIRST
  const { data: existingEmp, error: lookupErr } = await supabase
    .from('users')
    .select('id, email, full_name, role, tenant_id')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (lookupErr) throw badRequest(lookupErr.message);
  if (!existingEmp) throw notFound('Employee not found or access denied');

  const cloudPatch: Record<string, unknown> = {};
  if (full_name !== undefined) cloudPatch.full_name = full_name;
  if (role !== undefined) cloudPatch.role = role;

  if (cloudSupabase) {
    try {
      // Double-check cloud tenant ownership before mutating auth.users
      const { data: cloudTarget } = await cloudSupabase
        .from('users')
        .select('id, tenant_id')
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (cloudTarget) {
        if (password) {
          await cloudSupabase.auth.admin.updateUserById(id, { password });
        }
        if (Object.keys(cloudPatch).length > 0) {
          await cloudSupabase.from('users').update(cloudPatch).eq('id', id).eq('tenant_id', tenantId);
        }
      } else if (!isOffline) {
        throw notFound('Employee not found or access denied');
      }
    } catch (err: any) {
      if (err?.status === 404) throw err;
      if (!isOffline) throw badRequest(err.message || 'Cloud update failed');
      console.warn('[employees] Cloud update failed:', err.message);
    }
  } else if (isOffline && !isCloudSyncDisabled()) {
    const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
    const cfg = getActiveTenantConfig(getDb());
    if (cloudApiUrl && cfg?.sync_token && !process.env.VITEST) {
      try {
        await fetch(`${cloudApiUrl}/api/employees/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.sync_token}`,
          },
          body: JSON.stringify({ ...(full_name !== undefined ? { full_name } : {}), ...(role !== undefined ? { role } : {}), ...(password ? { password } : {}) }),
          signal: AbortSignal.timeout(10000),
        });
      } catch (proxyErr: any) {
        console.warn('[employees] Proxy cloud update skipped (offline):', proxyErr?.message || proxyErr);
      }
    }
  }

  if (!isOffline && cloudSupabase) {
    const { data: updatedCloud, error: fetchErr } = await cloudSupabase
      .from('users')
      .select('id, email, full_name, role, tenant_id, created_at')
      .eq('id', id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (fetchErr) throw badRequest(fetchErr.message);
    if (!updatedCloud) throw notFound('Employee not found or access denied');
    emitTenantEvent(tenantId, 'session.updated', { action: 'employee_updated', employeeId: id });
    res.json(updatedCloud);
    return;
  }

  // Update locally in SQLite
  const patch: Record<string, unknown> = { ...cloudPatch };
  if (password) {
    patch.password_hash = hashPassword(password);
  }

  const { data, error } = await localDb
    .from('users')
    .update(patch)
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .select('id, email, full_name, role, tenant_id, created_at')
    .maybeSingle();

  if (error) throw badRequest(error.message);
  if (!data) throw notFound('Employee not found or access denied');
  saveDatabase();
  emitTenantEvent(tenantId, 'session.updated', { action: 'employee_updated', employeeId: id });
  triggerImmediateSync();
  res.json(data);
}

/**
 * DELETE /api/employees/:id
 * Delete an employee (Admin only).
 * Verifies tenant ownership BEFORE calling Supabase Auth deleteUser.
 */
export async function deleteEmployee(req: Request, res: Response) {
  const { id } = req.params;
  const tenantId = req.user?.tenant_id;

  if (!tenantId) {
    throw badRequest('Cannot delete employee: your account has no tenant association');
  }

  if (id === req.user?.id) {
    throw badRequest('You cannot delete your own account');
  }

  const isOffline = process.env.OFFLINE_MODE === 'true';

  // SECURITY (IDOR Fix): Verify target employee belongs to caller's tenant BEFORE deleting
  const { data: existingEmp, error: lookupErr } = await supabase
    .from('users')
    .select('id, tenant_id')
    .eq('id', id)
    .eq('tenant_id', tenantId)
    .maybeSingle();

  if (lookupErr) throw badRequest(lookupErr.message);
  if (!existingEmp) throw notFound('Employee not found or access denied');

  if (cloudSupabase) {
    try {
      const { data: cloudTarget } = await cloudSupabase
        .from('users')
        .select('id')
        .eq('id', id)
        .eq('tenant_id', tenantId)
        .maybeSingle();

      if (cloudTarget) {
        await cloudSupabase.from('users').delete().eq('id', id).eq('tenant_id', tenantId);
        await cloudSupabase.auth.admin.deleteUser(id);
        console.log(`[employees] Employee ${id} deleted from Supabase Cloud.`);
      }
    } catch (err: any) {
      if (!isOffline) throw badRequest(err.message || 'Cloud delete failed');
      console.warn('[employees] Cloud delete warning:', err.message);
    }
  } else if (isOffline && !isCloudSyncDisabled()) {
    const cloudApiUrl = process.env.CLOUD_API_URL?.trim().replace(/\/+$/, '');
    const cfg = getActiveTenantConfig(getDb());
    if (cloudApiUrl && cfg?.sync_token && !process.env.VITEST) {
      try {
        await fetch(`${cloudApiUrl}/api/employees/${encodeURIComponent(id)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${cfg.sync_token}` },
          signal: AbortSignal.timeout(10000),
        });
      } catch (proxyErr: any) {
        console.warn('[employees] Proxy cloud delete skipped (offline):', proxyErr?.message || proxyErr);
      }
    }
  }

  // Delete locally from SQLite when in offline mode
  if (isOffline) {
    const { error } = await localDb.from('users').delete().eq('id', id).eq('tenant_id', tenantId);
    if (error) throw badRequest(error.message);
    saveDatabase();
  }

  emitTenantEvent(tenantId, 'session.updated', { action: 'employee_deleted', employeeId: id });
  triggerImmediateSync();
  res.json({ message: 'Employee deleted successfully' });
}

/**
 * GET /api/auth/employees-public
 * Public list of registered employees for login dropdown.
 *
 * Returns local SQLite data immediately so the login dropdown works
 * even when offline. Cloud sync runs in the background (fire-and-forget).
 */
export async function listEmployeesPublic(req: Request, res: Response) {
  const db = getDb();
  const tenantId = getActiveTenantId(db);

  if (!tenantId) {
    res.json({ users: [] });
    return;
  }

  // 2. Return local data immediately (scoped to local active tenant)
  const { data: users, error } = await localDb
    .from('users')
    .select('id, email, full_name, role')
    .eq('tenant_id', tenantId);

  if (error) throw badRequest(error.message);
  res.json({ users: users || [] });

  // 3. Fire-and-forget: sync employees from cloud in the background
  if (cloudSupabase && tenantId) {
    syncEmployeesFromCloud(db, tenantId).catch((err) => {
      console.warn('[employees-public] Background cloud sync failed:', err.message);
    });
  }
}

/** Background helper: pull employees from Supabase Cloud and cache locally. */
async function syncEmployeesFromCloud(db: ReturnType<typeof getDb>, tenantId: string) {
  if (!cloudSupabase) return;

  // Use a 3-second timeout via AbortController so we don't hang when offline
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  try {
    const { data: cloudUsers, error: cloudErr } = await cloudSupabase
      .from('users')
      .select('id, email, full_name, role, tenant_id')
      .eq('tenant_id', tenantId)
      .abortSignal(controller.signal);

    clearTimeout(timer);

    // FIX: Guard against empty result due to network errors, RLS misconfigurations,
    // or temporary cloud issues. If cloud returns null or an error, skip the sync
    // entirely to prevent deleting all local users.
    if (cloudErr) {
      console.warn('[employees-public] Cloud sync skipped due to error:', cloudErr.message);
      return;
    }

    if (cloudUsers === null) {
      console.warn('[employees-public] Cloud returned null users list. Skipping sync to prevent data loss.');
      return;
    }

    // FIX: If cloud returns an EMPTY array, this could mean:
    // 1. RLS policy is blocking the query (returns 0 rows instead of error)
    // 2. All users were genuinely deleted from cloud
    // To be safe, we ONLY delete local users if cloud returned at least 1 user.
    // Deleting all local users when offline would lock everyone out.
    if (cloudUsers.length === 0) {
      console.warn(
        `[employees-public] Cloud returned 0 users for tenant ${tenantId}. ` +
        'Skipping local delete to prevent accidental lockout. ' +
        'If intentional, delete users manually from the admin panel.'
      );
      return;
    }

    // Merge and upsert cloud users into local database without deleting local offline users
    for (const cu of cloudUsers) {
      // Preserve existing local password_hash so the user can still log in offline
      const stmtCheck = db.prepare('SELECT password_hash FROM users WHERE id = ?');
      stmtCheck.bind([cu.id]);
      let existingHash: string | null = null;
      if (stmtCheck.step()) {
        existingHash = stmtCheck.getAsObject().password_hash as string;
      }
      stmtCheck.free();

      db.run(
        `INSERT INTO users (id, email, full_name, role, password_hash, tenant_id, synced, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET
           email = excluded.email,
           full_name = excluded.full_name,
           role = excluded.role,
           password_hash = COALESCE(excluded.password_hash, users.password_hash),
           tenant_id = excluded.tenant_id,
           synced = 1,
           synced_at = datetime('now')`,
        [cu.id, cu.email, cu.full_name || cu.email.split('@')[0], cu.role, existingHash || null, cu.tenant_id]
      );
    }

    saveDatabase();
    console.log(`[employees-public] Synced ${cloudUsers.length} user(s) from cloud.`);
  } catch (err: any) {
    clearTimeout(timer);
    console.warn('[employees-public] Cloud sync skipped:', err.message);
  }
}
