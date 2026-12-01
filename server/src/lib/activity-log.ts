import crypto from 'crypto';
import type { Request } from 'express';
import { cloudSupabase } from './cloud-supabase';
import { localDb } from './local-db';
import { getDb, saveDatabase } from './database';

export type ActivityEventType =
  | 'signup'
  | 'signup_otp_sent'
  | 'signup_otp_failed'
  | 'email_verified'
  | 'login_success'
  | 'login_failed'
  | 'trial_started'
  | 'trial_expired'
  | 'trial_blocked_duplicate'
  | 'trial_duplicate_signal'
  | 'license_check_failed'
  | 'plan_activated'
  | 'plan_extended'
  | 'account_blocked'
  | 'account_unblocked'
  | 'admin_note_added'
  | 'first_session_created'
  | 'first_invoice_created'
  | 'settings_updated';

const SENSITIVE_KEY_RE = /pass(word)?|secret|token|auth(orization)?|cookie|hash|otp|code_hash|private_?key|api_?key|jwt/i;

/**
 * Recursively removes or redacts any sensitive fields (passwords, OTP codes,
 * JWTs, secrets, cookies) so activity_logs NEVER store credentials or tokens.
 */
export function sanitizeActivityMetadata(value: unknown, depth = 0): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return sanitizeObject(value as Record<string, unknown>, depth);
}

function sanitizeValue(val: unknown, depth: number): unknown {
  if (depth > 5) return '[TRUNCATED]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    return val.length > 500 ? `${val.slice(0, 500)}…` : val;
  }
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    return sanitizeObject(val as Record<string, unknown>, depth + 1);
  }
  return String(val);
}

function sanitizeObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      continue; // Omit sensitive keys entirely rather than storing anything
    }
    out[key] = sanitizeValue(val, depth);
  }
  return out;
}

export interface RequestTelemetry {
  ip: string | null;
  appVersion: string | null;
  deviceInfo: string | null;
  deviceId: string | null;
}

export function extractRequestTelemetry(req?: Request): RequestTelemetry {
  if (!req) {
    return { ip: null, appVersion: null, deviceInfo: null, deviceId: null };
  }

  const xff = req.headers?.['x-forwarded-for'];
  const rawIp =
    (typeof xff === 'string' ? xff.split(',')[0]?.trim() : Array.isArray(xff) ? xff[0]?.trim() : null) ||
    req.ip ||
    req.socket?.remoteAddress ||
    null;

  const appVersionRaw = req.headers?.['x-app-version'];
  const appVersion = typeof appVersionRaw === 'string' && appVersionRaw.trim()
    ? appVersionRaw.trim().slice(0, 64)
    : null;

  const deviceIdRaw = req.headers?.['x-device-id'] || (req.body as any)?.deviceId;
  const deviceId = typeof deviceIdRaw === 'string' && deviceIdRaw.trim()
    ? deviceIdRaw.trim().slice(0, 128)
    : null;

  const explicitDeviceInfo = req.headers?.['x-device-info'];
  const userAgent = req.headers?.['user-agent'];
  const deviceParts: string[] = [];
  if (typeof explicitDeviceInfo === 'string' && explicitDeviceInfo.trim()) {
    deviceParts.push(explicitDeviceInfo.trim());
  } else if (typeof userAgent === 'string' && userAgent.trim()) {
    deviceParts.push(userAgent.trim());
  }
  if (deviceId) {
    deviceParts.push(`device:${deviceId}`);
  }
  const deviceInfo = deviceParts.length > 0 ? deviceParts.join(' | ').slice(0, 256) : null;

  return {
    ip: rawIp ? String(rawIp).slice(0, 64) : null,
    appVersion,
    deviceInfo,
    deviceId,
  };
}

export interface LogActivityParams {
  tenantId?: string | null;
  userId?: string | null;
  eventType: ActivityEventType;
  metadata?: Record<string, unknown>;
  req?: Request;
  ip?: string | null;
  appVersion?: string | null;
  deviceInfo?: string | null;
}

/**
 * Records an activity event into Supabase `activity_logs` (cloud mode) or
 * local SQLite `activity_logs` + `sync_queue` (offline desktop mode).
 *
 * Designed to be non-throwing so telemetry failures never disrupt café
 * operations or authentication.
 */
export async function logActivity(params: LogActivityParams): Promise<void> {
  const telemetry = extractRequestTelemetry(params.req);
  const ip = params.ip !== undefined ? params.ip : telemetry.ip;
  const appVersion = params.appVersion !== undefined ? params.appVersion : telemetry.appVersion;
  const deviceInfo = params.deviceInfo !== undefined ? params.deviceInfo : telemetry.deviceInfo;
  const cleanMeta = sanitizeActivityMetadata(params.metadata);

  const isOffline = process.env.OFFLINE_MODE === 'true';

  if (!isOffline && cloudSupabase) {
    try {
      const { error } = await cloudSupabase.from('activity_logs').insert({
        tenant_id: params.tenantId ?? null,
        user_id: params.userId ?? null,
        event_type: params.eventType,
        metadata: cleanMeta,
        ip,
        app_version: appVersion,
        device_info: deviceInfo,
      });
      if (error) {
        console.warn('[activity-log] Cloud insert failed:', error.message);
      }
      return;
    } catch (err: any) {
      console.warn('[activity-log] Cloud insert error:', err?.message || err);
      return;
    }
  }

  // Offline desktop mode: persist in SQLite and enqueue for upstream sync
  try {
    const db = getDb();
    const id = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const metaJson = JSON.stringify(cleanMeta);

    db.run(
      `INSERT INTO activity_logs (id, tenant_id, user_id, event_type, metadata, ip, app_version, device_info, created_at, synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      [
        id,
        params.tenantId ?? null,
        params.userId ?? null,
        params.eventType,
        metaJson,
        ip,
        appVersion,
        deviceInfo,
        nowIso,
      ]
    );

    // Queue for upstream sync only when tied to a tenant (RLS requires tenant_id)
    if (params.tenantId) {
      db.run(
        `INSERT INTO sync_queue (table_name, record_id, operation, payload) VALUES ('activity_logs', ?, 'INSERT', ?)`,
        [
          id,
          JSON.stringify({
            id,
            tenant_id: params.tenantId,
            user_id: params.userId ?? null,
            event_type: params.eventType,
            metadata: cleanMeta,
            ip,
            app_version: appVersion,
            device_info: deviceInfo,
            created_at: nowIso,
          }),
        ]
      );
    }
    saveDatabase();
  } catch {
    // SQLite may not be initialized in pure unit tests without DB — ignore safely
  }
}

// ─── First-Milestone Tracking (first_session_created / first_invoice_created) ─

const _recordedMilestones = new Set<string>();

export function resetMilestoneCacheForTest(): void {
  _recordedMilestones.clear();
}

/**
 * Emits `first_session_created` or `first_invoice_created` at most once per
 * tenant without adding latency to steady-state operations.
 */
export async function recordFirstMilestone(
  tenantId: string | null | undefined,
  userId: string | null | undefined,
  milestone: 'first_session_created' | 'first_invoice_created',
  metadata: Record<string, unknown>,
  req?: Request
): Promise<void> {
  if (!tenantId) return;
  const cacheKey = `${tenantId}:${milestone}`;
  if (_recordedMilestones.has(cacheKey)) return;

  const isOffline = process.env.OFFLINE_MODE === 'true';

  try {
    if (!isOffline && cloudSupabase) {
      const col = milestone === 'first_session_created' ? 'first_session_at' : 'first_invoice_at';
      // Atomic compare-and-set: only matches if timestamp was NULL
      const { data, error } = await cloudSupabase
        .from('tenants')
        .update({ [col]: new Date().toISOString() })
        .eq('id', tenantId)
        .is(col, null)
        .select('id');

      if (!error) {
        _recordedMilestones.add(cacheKey);
        if (data && data.length > 0) {
          await logActivity({
            tenantId,
            userId,
            eventType: milestone,
            metadata,
            req,
          });
        }
      }
      return;
    }

    // Offline SQLite check: only emit if no prior activity_logs entry exists locally for this milestone
    const { data: existing } = await localDb
      .from('activity_logs')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('event_type', milestone)
      .limit(1);

    _recordedMilestones.add(cacheKey);
    if (!existing || existing.length === 0) {
      await logActivity({
        tenantId,
        userId,
        eventType: milestone,
        metadata,
        req,
      });
    }
  } catch (err: any) {
    console.warn(`[activity-log] Milestone check (${milestone}) failed:`, err?.message || err);
  }
}

/** Updates last_login_at / last_seen_at / last_app_version on tenant & user (best-effort). */
export async function touchTenantUserActivity(
  tenantId: string | null | undefined,
  userId: string | null | undefined,
  opts: { isLogin?: boolean; isSync?: boolean; req?: Request }
): Promise<void> {
  if (!cloudSupabase || process.env.OFFLINE_MODE === 'true') return;
  const nowIso = new Date().toISOString();
  const telemetry = extractRequestTelemetry(opts.req);

  try {
    if (tenantId) {
      const tenantPatch: Record<string, unknown> = { last_seen_at: nowIso };
      if (opts.isLogin) tenantPatch.last_login_at = nowIso;
      if (opts.isSync) tenantPatch.last_sync_at = nowIso;
      if (telemetry.appVersion) tenantPatch.last_app_version = telemetry.appVersion;
      await cloudSupabase.from('tenants').update(tenantPatch).eq('id', tenantId);
    }
    if (userId && opts.isLogin) {
      await cloudSupabase.from('users').update({ last_login_at: nowIso }).eq('id', userId);
    }
  } catch {
    // Non-blocking telemetry
  }
}
