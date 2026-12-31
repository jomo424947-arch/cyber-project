import { Request, Response } from 'express';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { startOfDay } from 'date-fns';
import { cloudSupabase } from '../lib/cloud-supabase';
import { badRequest, notFound } from '../lib/errors';
import { invalidateTenantStatusCache } from '../middleware/auth';
import { getActiveTenantId, updateActiveTenantStatus } from '../lib/database';
import { logActivity } from '../lib/activity-log';
import {
  getCommercialConfig,
  getLicensingConfig,
  invalidateSettingsCache,
  normalizePlanId,
  getPlanDurationDays,
} from '../lib/settings-service';
import {
  getDisposableEmailDomains,
  invalidateDisposableDomainCache,
} from '../lib/identity-normalize';
import { resolveEffectiveLicense, type LicenseStatus, type TenantLicenseRecord } from '../lib/license-service';

function requireCloud() {
  if (!cloudSupabase) {
    throw badRequest('Supabase cloud connection not configured in server/.env');
  }
  return cloudSupabase;
}

function buildWhatsAppUrl(phoneNormalized?: string | null, phoneRaw?: string | null): string | null {
  const digits = (phoneNormalized || phoneRaw || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('01') && digits.length === 11) {
    return `https://wa.me/2${digits}`;
  }
  return `https://wa.me/${digits}`;
}

function buildFallbackLicense(tenant: any): TenantLicenseRecord {
  const status: LicenseStatus =
    tenant.status === 'active'
      ? 'active'
      : tenant.status === 'trial'
        ? 'trial'
        : tenant.status === 'expired'
          ? 'expired'
          : 'blocked';
  return {
    tenant_id: tenant.id,
    status,
    trial_started_at: status === 'trial' ? tenant.created_at ?? null : null,
    trial_ends_at: status === 'trial' ? tenant.expires_at ?? null : null,
    plan: tenant.plan || (status === 'trial' ? 'trial' : 'monthly'),
    plan_started_at: status === 'active' ? tenant.created_at ?? null : null,
    plan_ends_at: status !== 'trial' ? tenant.expires_at ?? null : null,
    is_grandfathered: Boolean(tenant.is_grandfathered),
    activated_by: null,
    blocked_reason: null,
  };
}

// ─── GET /api/super-admin/overview ──────────────────────────────────────────

export async function getSuperAdminOverview(_req: Request, res: Response) {
  const sb = requireCloud();
  const licensingCfg = await getLicensingConfig();

  const [tenantsRes, licensesRes, pendingRes] = await Promise.all([
    sb.from('tenants').select('id, status, plan, expires_at, created_at, signup_source, is_grandfathered'),
    sb.from('tenant_licenses').select('*'),
    sb.from('signup_verifications').select('id', { count: 'exact', head: true }).is('verified_at', null),
  ]);

  if (tenantsRes.error) throw badRequest(tenantsRes.error.message);

  const tenants = tenantsRes.data || [];
  const licenseMap = new Map<string, TenantLicenseRecord>();
  if (!licensesRes.error && licensesRes.data) {
    for (const lic of licensesRes.data) {
      licenseMap.set(lic.tenant_id, lic as TenantLicenseRecord);
    }
  }

  const nowMs = Date.now();
  const tz = process.env.REPORT_TIMEZONE || 'Africa/Cairo';
  const todayMs = fromZonedTime(startOfDay(toZonedTime(new Date(nowMs), tz)), tz).getTime();
  const sevenDaysMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const thirtyDaysMs = nowMs - 30 * 24 * 60 * 60 * 1000;

  let signupsToday = 0;
  let signups7d = 0;
  let signups30d = 0;
  let activeTrials = 0;
  let expiredTrials = 0;
  let payingCustomers = 0;
  let grandfatheredActive = 0;
  let blockedAccounts = 0;
  let convertedFromTrial = 0;
  let totalTrialCohort = 0;

  for (const t of tenants) {
    const createdMs = t.created_at ? new Date(t.created_at).getTime() : 0;
    if (createdMs >= todayMs) signupsToday++;
    if (createdMs >= sevenDaysMs) signups7d++;
    if (createdMs >= thirtyDaysMs) signups30d++;

    const rawLic = licenseMap.get(t.id) || buildFallbackLicense(t);
    const resolved = resolveEffectiveLicense(rawLic, licensingCfg, nowMs);

    const startedAsTrial =
      t.signup_source === 'self_service' ||
      Boolean(rawLic.trial_started_at) ||
      normalizePlanId(rawLic.plan) === 'trial';

    if (startedAsTrial) {
      totalTrialCohort++;
    }

    if (resolved.effective_status === 'trial') {
      activeTrials++;
    } else if (resolved.effective_status === 'expired') {
      expiredTrials++;
    } else if (resolved.effective_status === 'blocked') {
      blockedAccounts++;
    } else if (resolved.effective_status === 'active') {
      payingCustomers++;
      if (resolved.is_grandfathered) {
        grandfatheredActive++;
      }
      if (startedAsTrial) {
        convertedFromTrial++;
      }
    }
  }

  const conversionBase = totalTrialCohort > 0 ? totalTrialCohort : tenants.length;
  const conversionNumerator = totalTrialCohort > 0 ? convertedFromTrial : payingCustomers;
  const conversionRate =
    conversionBase > 0 ? Math.round((conversionNumerator / conversionBase) * 1000) / 10 : 0;

  res.json({
    success: true,
    overview: {
      total_tenants: tenants.length,
      signups_today: signupsToday,
      signups_7d: signups7d,
      signups_30d: signups30d,
      active_trials: activeTrials,
      expired_trials: expiredTrials,
      paying_customers: payingCustomers,
      grandfathered_active: grandfatheredActive,
      blocked_accounts: blockedAccounts,
      conversion_rate: conversionRate,
      pending_unverified_signups: pendingRes.count || 0,
    },
  });
}

// ─── GET /api/super-admin/tenants ───────────────────────────────────────────

export async function listSuperAdminTenants(req: Request, res: Response) {
  const sb = requireCloud();
  const licensingCfg = await getLicensingConfig();

  const search = String(req.query.search || '').trim().toLowerCase();
  const statusFilter = String(req.query.status || 'all').trim().toLowerCase();
  const planFilter = String(req.query.plan || 'all').trim().toLowerCase();
  const dateFrom = typeof req.query.from === 'string' && req.query.from ? new Date(req.query.from).getTime() : null;
  const dateTo = typeof req.query.to === 'string' && req.query.to ? new Date(req.query.to).getTime() : null;
  const sortBy = String(req.query.sortBy || 'created_at');
  const sortDir = String(req.query.sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));

  const [tenantsRes, licensesRes, usersRes, dupSignalsRes] = await Promise.all([
    sb.from('tenants').select('*').order('created_at', { ascending: false }),
    sb.from('tenant_licenses').select('*'),
    sb.from('users').select('id, email, full_name, role, tenant_id, phone, last_login_at').eq('role', 'admin'),
    sb
      .from('activity_logs')
      .select('tenant_id, event_type')
      .in('event_type', ['trial_blocked_duplicate', 'trial_duplicate_signal']),
  ]);

  if (tenantsRes.error) throw badRequest(tenantsRes.error.message);

  const licenseMap = new Map<string, TenantLicenseRecord>();
  if (!licensesRes.error && licensesRes.data) {
    for (const lic of licensesRes.data) {
      licenseMap.set(lic.tenant_id, lic as TenantLicenseRecord);
    }
  }

  const ownerByTenant = new Map<string, any>();
  if (!usersRes.error && usersRes.data) {
    for (const u of usersRes.data) {
      if (u.tenant_id && !ownerByTenant.has(u.tenant_id)) {
        ownerByTenant.set(u.tenant_id, u);
      }
    }
  }

  const duplicateSignalTenants = new Set<string>();
  if (!dupSignalsRes.error && dupSignalsRes.data) {
    for (const row of dupSignalsRes.data) {
      if (row.tenant_id) duplicateSignalTenants.add(row.tenant_id);
    }
  }

  const nowMs = Date.now();
  let enriched = (tenantsRes.data || []).map((t: any) => {
    const owner = ownerByTenant.get(t.id);
    const rawLic = licenseMap.get(t.id) || buildFallbackLicense(t);
    const resolved = resolveEffectiveLicense(rawLic, licensingCfg, nowMs);
    const phone = t.phone || owner?.phone || null;

    return {
      id: t.id,
      name: t.name,
      owner_email: t.owner_email,
      owner_full_name: owner?.full_name || t.owner_email?.split('@')[0] || '',
      phone,
      phone_normalized: t.phone_normalized || null,
      whatsapp_url: buildWhatsAppUrl(t.phone_normalized, phone),
      signup_source: t.signup_source || 'manual',
      created_at: t.created_at,
      status: resolved.effective_status,
      raw_status: resolved.status,
      plan: normalizePlanId(resolved.plan),
      raw_plan: resolved.plan,
      trial_started_at: resolved.trial_started_at,
      trial_ends_at: resolved.trial_ends_at,
      plan_started_at: resolved.plan_started_at,
      plan_ends_at: resolved.plan_ends_at,
      expires_at: resolved.effective_ends_at,
      days_remaining: resolved.days_remaining,
      is_grandfathered: resolved.is_grandfathered,
      blocked_reason: resolved.blocked_reason || null,
      last_login_at: t.last_login_at || owner?.last_login_at || null,
      last_seen_at: t.last_seen_at || null,
      last_sync_at: t.last_sync_at || null,
      last_app_version: t.last_app_version || null,
      first_session_at: t.first_session_at || null,
      first_invoice_at: t.first_invoice_at || null,
      has_duplicate_signal: duplicateSignalTenants.has(t.id),
    };
  });

  // Filtering
  if (search) {
    enriched = enriched.filter((t) =>
      (t.name || '').toLowerCase().includes(search) ||
      (t.owner_email || '').toLowerCase().includes(search) ||
      (t.owner_full_name || '').toLowerCase().includes(search) ||
      (t.phone || '').toLowerCase().includes(search) ||
      (t.phone_normalized || '').toLowerCase().includes(search) ||
      (t.id || '').toLowerCase().includes(search)
    );
  }

  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'expiring') {
      enriched = enriched.filter(
        (t) =>
          (t.status === 'active' || t.status === 'trial') &&
          t.days_remaining !== null &&
          t.days_remaining <= 5
      );
    } else if (statusFilter === 'suspended') {
      enriched = enriched.filter((t) => t.status === 'blocked');
    } else {
      enriched = enriched.filter((t) => t.status === statusFilter);
    }
  }

  if (planFilter && planFilter !== 'all') {
    const normFilter = normalizePlanId(planFilter);
    enriched = enriched.filter((t) => t.plan === normFilter);
  }

  if (dateFrom && !Number.isNaN(dateFrom)) {
    enriched = enriched.filter((t) => new Date(t.created_at).getTime() >= dateFrom);
  }
  if (dateTo && !Number.isNaN(dateTo)) {
    // Include entire end day when YYYY-MM-DD is supplied
    const endOfDay = dateTo + 24 * 60 * 60 * 1000 - 1;
    enriched = enriched.filter((t) => new Date(t.created_at).getTime() <= endOfDay);
  }

  // Sorting
  enriched.sort((a: any, b: any) => {
    if (sortBy === 'name') {
      return (a.name || '').localeCompare(b.name || '') * sortDir;
    }
    const valA = a[sortBy] ? new Date(a[sortBy]).getTime() : 0;
    const valB = b[sortBy] ? new Date(b[sortBy]).getTime() : 0;
    return (valA - valB) * sortDir;
  });

  const total = enriched.length;
  const start = (page - 1) * pageSize;
  const paged = enriched.slice(start, start + pageSize);

  res.json({
    success: true,
    tenants: paged,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  });
}

// ─── GET /api/super-admin/tenants/:id ───────────────────────────────────────

export async function getSuperAdminTenantDetail(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const eventTypeFilter = typeof req.query.eventType === 'string' && req.query.eventType !== 'all'
    ? req.query.eventType.trim()
    : null;

  const { data: tenant, error: tenantErr } = await sb
    .from('tenants')
    .select('*')
    .eq('id', tenantId)
    .maybeSingle();

  if (tenantErr) throw badRequest(tenantErr.message);
  if (!tenant) throw notFound('Tenant not found');

  const licensingCfg = await getLicensingConfig();

  let actQuery = sb
    .from('activity_logs')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: false })
    .limit(100);
  if (eventTypeFilter) {
    actQuery = actQuery.eq('event_type', eventTypeFilter);
  }

  const [
    licenseRes,
    usersRes,
    historyRes,
    notesRes,
    activityRes,
    devicesCountRes,
    sessionsCountRes,
    invoicesCountRes,
    shiftsCountRes,
    productsCountRes,
  ] = await Promise.all([
    sb.from('tenant_licenses').select('*').eq('tenant_id', tenantId).maybeSingle(),
    sb.from('users').select('id, email, full_name, role, phone, last_login_at, created_at').eq('tenant_id', tenantId).order('created_at', { ascending: true }),
    sb.from('tenant_license_history').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(50),
    sb.from('tenant_admin_notes').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(50),
    actQuery,
    sb.from('devices').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
    sb.from('sessions').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
    sb.from('invoices').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
    sb.from('shifts').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
    sb.from('products').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId),
  ]);

  const rawLic: TenantLicenseRecord = licenseRes.data
    ? (licenseRes.data as TenantLicenseRecord)
    : buildFallbackLicense(tenant);
  const resolvedLicense = resolveEffectiveLicense(rawLic, licensingCfg);

  const users = usersRes.data || [];
  const owner = users.find((u: any) => u.id === tenant.owner_user_id) || users.find((u: any) => u.role === 'admin') || users[0] || null;
  const phone = tenant.phone || owner?.phone || null;

  res.json({
    success: true,
    tenant: {
      ...tenant,
      owner_full_name: owner?.full_name || tenant.owner_email?.split('@')[0] || '',
      phone,
      whatsapp_url: buildWhatsAppUrl(tenant.phone_normalized, phone),
    },
    license: resolvedLicense,
    users,
    usage: {
      devices: devicesCountRes.count || 0,
      sessions: sessionsCountRes.count || 0,
      invoices: invoicesCountRes.count || 0,
      shifts: shiftsCountRes.count || 0,
      employees: users.length,
      products: productsCountRes.count || 0,
    },
    license_history: historyRes.data || [],
    notes: notesRes.data || [],
    activity_logs: activityRes.data || [],
  });
}

// ─── POST /api/super-admin/tenants/:id/activate-plan ────────────────────────

export async function activateTenantPlan(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const { plan = 'monthly', endsAt, note } = req.body as {
    plan?: string;
    endsAt?: string | null;
    note?: string;
  };

  const normPlan = normalizePlanId(plan);
  if (!['monthly', 'quarterly', 'yearly', 'permanent'].includes(normPlan)) {
    throw badRequest('Invalid plan. Must be monthly, quarterly, yearly, or permanent.');
  }

  const { data: tenant } = await sb.from('tenants').select('id, status, plan, expires_at').eq('id', tenantId).maybeSingle();
  if (!tenant) throw notFound('Tenant not found');

  const { data: existingLic } = await sb
    .from('tenant_licenses')
    .select('*')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  const now = new Date();
  let planEndsAt: string | null = null;
  if (normPlan === 'permanent') {
    planEndsAt = null;
  } else if (endsAt) {
    const parsed = new Date(endsAt);
    if (Number.isNaN(parsed.getTime())) throw badRequest('Invalid endsAt timestamp');
    planEndsAt = parsed.toISOString();
  } else {
    const days = getPlanDurationDays(normPlan) ?? 30;
    const baseMs =
      existingLic?.plan_ends_at && new Date(existingLic.plan_ends_at).getTime() > now.getTime()
        ? new Date(existingLic.plan_ends_at).getTime()
        : now.getTime();
    planEndsAt = new Date(baseMs + days * 24 * 60 * 60 * 1000).toISOString();
  }

  const nowIso = now.toISOString();
  const upsertPayload = {
    tenant_id: tenantId,
    status: 'active',
    plan: normPlan,
    plan_started_at: nowIso,
    plan_ends_at: planEndsAt,
    trial_started_at: existingLic?.trial_started_at ?? null,
    trial_ends_at: existingLic?.trial_ends_at ?? null,
    is_grandfathered: existingLic?.is_grandfathered ?? false,
    activated_by: 'super_admin',
    blocked_reason: null,
    updated_at: nowIso,
  };

  const { data: savedLic, error: licErr } = await sb
    .from('tenant_licenses')
    .upsert(upsertPayload, { onConflict: 'tenant_id' })
    .select()
    .single();

  if (licErr) throw badRequest(licErr.message);

  // Also explicitly sync tenants table (in case row was newly inserted into tenant_licenses)
  await sb
    .from('tenants')
    .update({ status: 'active', plan: normPlan, expires_at: planEndsAt, updated_at: nowIso })
    .eq('id', tenantId);

  await sb.from('tenant_license_history').insert({
    tenant_id: tenantId,
    action: 'plan_activated',
    previous_status: existingLic?.status ?? tenant.status,
    new_status: 'active',
    previous_plan: existingLic?.plan ?? tenant.plan,
    new_plan: normPlan,
    previous_ends_at: existingLic?.plan_ends_at ?? existingLic?.trial_ends_at ?? tenant.expires_at ?? null,
    new_ends_at: planEndsAt,
    actor: 'super_admin',
    note: note?.trim() || `Activated ${normPlan} plan`,
  });

  await logActivity({
    tenantId,
    eventType: 'plan_activated',
    metadata: { plan: normPlan, plan_ends_at: planEndsAt, note: note?.trim() || null },
    req,
  });

  invalidateTenantStatusCache(tenantId);
  try {
    if (getActiveTenantId() === tenantId) {
      updateActiveTenantStatus('active', undefined, normPlan, planEndsAt);
    }
  } catch { }

  res.json({
    success: true,
    message: 'Plan activated successfully',
    license: savedLic,
  });
}

// ─── POST /api/super-admin/tenants/:id/extend-trial ─────────────────────────

export async function extendTenantTrial(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const { days, endsAt, note } = req.body as {
    days?: number;
    endsAt?: string;
    note?: string;
  };

  const { data: tenant } = await sb.from('tenants').select('id, status, plan, expires_at').eq('id', tenantId).maybeSingle();
  if (!tenant) throw notFound('Tenant not found');

  const { data: existingLic } = await sb
    .from('tenant_licenses')
    .select('*')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  const now = new Date();
  let newTrialEnd: string;
  if (endsAt) {
    const parsed = new Date(endsAt);
    if (Number.isNaN(parsed.getTime())) throw badRequest('Invalid endsAt timestamp');
    newTrialEnd = parsed.toISOString();
  } else {
    const addDays = Math.max(1, Math.min(365, Number(days) || 2));
    const currentEndMs = existingLic?.trial_ends_at ? new Date(existingLic.trial_ends_at).getTime() : 0;
    const baseMs = currentEndMs > now.getTime() ? currentEndMs : now.getTime();
    newTrialEnd = new Date(baseMs + addDays * 24 * 60 * 60 * 1000).toISOString();
  }

  const nowIso = now.toISOString();
  const { data: savedLic, error: licErr } = await sb
    .from('tenant_licenses')
    .upsert(
      {
        tenant_id: tenantId,
        status: 'trial',
        plan: 'trial',
        trial_started_at: existingLic?.trial_started_at ?? nowIso,
        trial_ends_at: newTrialEnd,
        plan_started_at: existingLic?.plan_started_at ?? null,
        plan_ends_at: null,
        is_grandfathered: false,
        blocked_reason: null,
        updated_at: nowIso,
      },
      { onConflict: 'tenant_id' }
    )
    .select()
    .single();

  if (licErr) throw badRequest(licErr.message);

  await sb
    .from('tenants')
    .update({ status: 'trial', plan: 'trial', expires_at: newTrialEnd, updated_at: nowIso })
    .eq('id', tenantId);

  await sb.from('tenant_license_history').insert({
    tenant_id: tenantId,
    action: 'trial_extended',
    previous_status: existingLic?.status ?? tenant.status,
    new_status: 'trial',
    previous_plan: existingLic?.plan ?? tenant.plan,
    new_plan: 'trial',
    previous_ends_at: existingLic?.trial_ends_at ?? existingLic?.plan_ends_at ?? tenant.expires_at ?? null,
    new_ends_at: newTrialEnd,
    actor: 'super_admin',
    note: note?.trim() || `Trial extended to ${newTrialEnd}`,
  });

  await logActivity({
    tenantId,
    eventType: 'plan_extended',
    metadata: { kind: 'trial', days: days ?? null, new_ends_at: newTrialEnd, note: note?.trim() || null },
    req,
  });

  invalidateTenantStatusCache(tenantId);
  try {
    if (getActiveTenantId() === tenantId) {
      updateActiveTenantStatus('trial', undefined, 'trial', newTrialEnd);
    }
  } catch { }

  res.json({
    success: true,
    message: 'Trial extended successfully',
    license: savedLic,
  });
}

// ─── POST /api/super-admin/tenants/:id/block ────────────────────────────────

export async function blockTenantAccount(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const { reason } = req.body as { reason?: string };

  const { data: tenant } = await sb.from('tenants').select('id, status, plan, expires_at').eq('id', tenantId).maybeSingle();
  if (!tenant) throw notFound('Tenant not found');

  const { data: existingLic } = await sb
    .from('tenant_licenses')
    .select('*')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  const nowIso = new Date().toISOString();
  const cleanReason = reason?.trim() || 'Blocked by Super Admin';

  const { data: savedLic, error: licErr } = await sb
    .from('tenant_licenses')
    .upsert(
      {
        tenant_id: tenantId,
        status: 'blocked',
        plan: existingLic?.plan ?? tenant.plan ?? 'trial',
        trial_started_at: existingLic?.trial_started_at ?? null,
        trial_ends_at: existingLic?.trial_ends_at ?? null,
        plan_started_at: existingLic?.plan_started_at ?? null,
        plan_ends_at: existingLic?.plan_ends_at ?? tenant.expires_at ?? null,
        is_grandfathered: existingLic?.is_grandfathered ?? false,
        blocked_reason: cleanReason,
        updated_at: nowIso,
      },
      { onConflict: 'tenant_id' }
    )
    .select()
    .single();

  if (licErr) throw badRequest(licErr.message);

  // Mirror 'suspended' to tenants.status for v1.5.0 desktop client compatibility
  await sb
    .from('tenants')
    .update({ status: 'suspended', updated_at: nowIso })
    .eq('id', tenantId);

  await sb.from('tenant_license_history').insert({
    tenant_id: tenantId,
    action: 'blocked',
    previous_status: existingLic?.status ?? tenant.status,
    new_status: 'blocked',
    previous_plan: existingLic?.plan ?? tenant.plan,
    new_plan: savedLic.plan,
    previous_ends_at: existingLic?.plan_ends_at ?? existingLic?.trial_ends_at ?? tenant.expires_at ?? null,
    new_ends_at: existingLic?.plan_ends_at ?? existingLic?.trial_ends_at ?? tenant.expires_at ?? null,
    actor: 'super_admin',
    note: cleanReason,
  });

  await logActivity({
    tenantId,
    eventType: 'account_blocked',
    metadata: { reason: cleanReason },
    req,
  });

  invalidateTenantStatusCache(tenantId);
  try {
    if (getActiveTenantId() === tenantId) {
      updateActiveTenantStatus('suspended');
    }
  } catch { }

  res.json({
    success: true,
    message: 'Account blocked successfully',
    license: savedLic,
  });
}

// ─── POST /api/super-admin/tenants/:id/unblock ──────────────────────────────

export async function unblockTenantAccount(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const { restoreStatus, note } = req.body as {
    restoreStatus?: 'active' | 'trial' | 'expired';
    note?: string;
  };

  const { data: tenant } = await sb.from('tenants').select('id, status, plan, expires_at').eq('id', tenantId).maybeSingle();
  if (!tenant) throw notFound('Tenant not found');

  const { data: existingLic } = await sb
    .from('tenant_licenses')
    .select('*')
    .eq('tenant_id', tenantId)
    .maybeSingle();

  const nowMs = Date.now();
  let targetStatus: 'active' | 'trial' | 'expired';
  if (restoreStatus && ['active', 'trial', 'expired'].includes(restoreStatus)) {
    targetStatus = restoreStatus;
  } else {
    const planNorm = normalizePlanId(existingLic?.plan ?? tenant.plan);
    const planEndMs = existingLic?.plan_ends_at ? new Date(existingLic.plan_ends_at).getTime() : null;
    const trialEndMs = existingLic?.trial_ends_at ? new Date(existingLic.trial_ends_at).getTime() : null;

    if (planNorm === 'permanent' || (existingLic?.plan_started_at && (!planEndMs || planEndMs > nowMs))) {
      targetStatus = 'active';
    } else if (trialEndMs && trialEndMs > nowMs) {
      targetStatus = 'trial';
    } else {
      targetStatus = 'expired';
    }
  }

  const nowIso = new Date().toISOString();
  const { data: savedLic, error: licErr } = await sb
    .from('tenant_licenses')
    .upsert(
      {
        tenant_id: tenantId,
        status: targetStatus,
        plan: existingLic?.plan ?? tenant.plan ?? 'trial',
        trial_started_at: existingLic?.trial_started_at ?? null,
        trial_ends_at: existingLic?.trial_ends_at ?? null,
        plan_started_at: existingLic?.plan_started_at ?? null,
        plan_ends_at: existingLic?.plan_ends_at ?? null,
        is_grandfathered: existingLic?.is_grandfathered ?? false,
        blocked_reason: null,
        updated_at: nowIso,
      },
      { onConflict: 'tenant_id' }
    )
    .select()
    .single();

  if (licErr) throw badRequest(licErr.message);

  await sb
    .from('tenants')
    .update({ status: targetStatus, updated_at: nowIso })
    .eq('id', tenantId);

  await sb.from('tenant_license_history').insert({
    tenant_id: tenantId,
    action: 'unblocked',
    previous_status: existingLic?.status ?? tenant.status,
    new_status: targetStatus,
    previous_plan: existingLic?.plan ?? tenant.plan,
    new_plan: savedLic.plan,
    previous_ends_at: existingLic?.plan_ends_at ?? existingLic?.trial_ends_at ?? null,
    new_ends_at: existingLic?.plan_ends_at ?? existingLic?.trial_ends_at ?? null,
    actor: 'super_admin',
    note: note?.trim() || `Unblocked and restored to ${targetStatus}`,
  });

  await logActivity({
    tenantId,
    eventType: 'account_unblocked',
    metadata: { restored_status: targetStatus, note: note?.trim() || null },
    req,
  });

  invalidateTenantStatusCache(tenantId);
  try {
    if (getActiveTenantId() === tenantId) {
      updateActiveTenantStatus(targetStatus);
    }
  } catch { }

  res.json({
    success: true,
    message: 'Account unblocked successfully',
    license: savedLic,
  });
}

// ─── POST /api/super-admin/tenants/:id/notes ────────────────────────────────

export async function addTenantAdminNote(req: Request, res: Response) {
  const sb = requireCloud();
  const tenantId = req.params.id.trim();
  const note = String(req.body?.note || '').trim();

  if (!note || note.length > 2000) {
    throw badRequest('Note must be between 1 and 2000 characters');
  }

  const { data: tenant } = await sb.from('tenants').select('id').eq('id', tenantId).maybeSingle();
  if (!tenant) throw notFound('Tenant not found');

  const { data: inserted, error } = await sb
    .from('tenant_admin_notes')
    .insert({ tenant_id: tenantId, note, created_by: 'super_admin' })
    .select()
    .single();

  if (error) throw badRequest(error.message);

  await logActivity({
    tenantId,
    eventType: 'admin_note_added',
    metadata: { note_id: inserted.id, preview: note.slice(0, 120) },
    req,
  });

  res.status(201).json({
    success: true,
    note: inserted,
  });
}

// ─── GET & PUT /api/super-admin/settings ────────────────────────────────────

export async function getSuperAdminSettings(_req: Request, res: Response) {
  const [commercial, licensing, disposableSet] = await Promise.all([
    getCommercialConfig(),
    getLicensingConfig(),
    getDisposableEmailDomains(),
  ]);

  res.json({
    success: true,
    settings: {
      commercial_config: commercial,
      licensing_config: licensing,
      disposable_email_domains: Array.from(disposableSet).sort(),
    },
  });
}

export async function updateSuperAdminSettings(req: Request, res: Response) {
  const sb = requireCloud();
  const { commercial_config, licensing_config, disposable_email_domains } = req.body || {};
  const nowIso = new Date().toISOString();
  const updatedKeys: string[] = [];

  if (commercial_config && typeof commercial_config === 'object') {
    const { error } = await sb.from('system_settings').upsert(
      { key: 'commercial_config', value: commercial_config, is_public: true, updated_at: nowIso },
      { onConflict: 'key' }
    );
    if (error) throw badRequest(error.message);
    updatedKeys.push('commercial_config');
  }

  if (licensing_config && typeof licensing_config === 'object') {
    const { error } = await sb.from('system_settings').upsert(
      { key: 'licensing_config', value: licensing_config, is_public: false, updated_at: nowIso },
      { onConflict: 'key' }
    );
    if (error) throw badRequest(error.message);
    updatedKeys.push('licensing_config');
  }

  if (Array.isArray(disposable_email_domains)) {
    const cleaned = Array.from(
      new Set(
        disposable_email_domains
          .map((d: unknown) => String(d).trim().toLowerCase())
          .filter(Boolean)
      )
    ).sort();
    const { error } = await sb.from('system_settings').upsert(
      { key: 'disposable_email_domains', value: cleaned, is_public: false, updated_at: nowIso },
      { onConflict: 'key' }
    );
    if (error) throw badRequest(error.message);
    invalidateDisposableDomainCache();
    updatedKeys.push('disposable_email_domains');
  }

  invalidateSettingsCache();

  await logActivity({
    eventType: 'settings_updated',
    metadata: { updated_keys: updatedKeys },
    req,
  });

  res.json({
    success: true,
    message: 'Settings updated successfully',
    updatedKeys,
  });
}
