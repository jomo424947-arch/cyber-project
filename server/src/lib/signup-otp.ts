import crypto from 'crypto';
import { constantTimeEqual } from './local-auth';
import { cloudSupabase } from './cloud-supabase';

export const OTP_EXPIRY_MINUTES = 10;
export const OTP_EXPIRY_MS = OTP_EXPIRY_MINUTES * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_SECONDS = 60;
export const OTP_RESEND_COOLDOWN_MS = OTP_RESEND_COOLDOWN_SECONDS * 1000;
export const OTP_MAX_SENDS_PER_HOUR = 5;
export const UNVERIFIED_SIGNUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function getOtpHmacSecret(): string {
  const secret = process.env.OTP_HMAC_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('FATAL: Neither OTP_HMAC_SECRET nor JWT_SECRET is set.');
  }
  return secret;
}

/** Generates a cryptographically strong 6-digit numeric OTP (100000–999999). */
export function generateOtpCode(): string {
  return String(crypto.randomInt(100000, 1000000));
}

/** Computes a salted HMAC-SHA256 digest of the OTP bound to the normalized email. */
export function hashOtpCode(emailNormalized: string, code: string): string {
  return crypto
    .createHmac('sha256', getOtpHmacSecret())
    .update(`${emailNormalized}:${code.trim()}`)
    .digest('hex');
}

/** Constant-time verification of a 6-digit OTP against a stored hash. */
export function verifyOtpCodeHash(emailNormalized: string, candidateCode: string, storedHash: string): boolean {
  if (!candidateCode || !storedHash) return false;
  const computed = hashOtpCode(emailNormalized, candidateCode);
  return constantTimeEqual(computed, storedHash);
}

// ─── Per-IP Hourly OTP Send Tracker (max 5 codes per IP per hour) ────────────

const ipSendLog = new Map<string, number[]>();
const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_TRACKED_IPS = 10_000;

export function resetIpOtpLimiterForTest(): void {
  ipSendLog.clear();
}

/**
 * Checks whether an IP has reached the 5 OTP emails/hour cap.
 * Does not record a send yet — call `recordIpOtpSend(ip)` right before/after sending.
 */
export function isIpOtpRateLimited(ip: string | null | undefined, nowMs = Date.now()): boolean {
  if (!ip) return false;
  const timestamps = ipSendLog.get(ip);
  if (!timestamps) return false;
  const recent = timestamps.filter((t) => nowMs - t < ONE_HOUR_MS);
  if (recent.length !== timestamps.length) {
    if (recent.length === 0) ipSendLog.delete(ip);
    else ipSendLog.set(ip, recent);
  }
  return recent.length >= OTP_MAX_SENDS_PER_HOUR;
}

export function recordIpOtpSend(ip: string | null | undefined, nowMs = Date.now()): void {
  if (!ip) return;
  if (ipSendLog.size >= MAX_TRACKED_IPS && !ipSendLog.has(ip)) {
    // Evict oldest entry to prevent unbounded memory growth
    const oldestKey = ipSendLog.keys().next().value;
    if (oldestKey) ipSendLog.delete(oldestKey);
  }
  const existing = (ipSendLog.get(ip) || []).filter((t) => nowMs - t < ONE_HOUR_MS);
  existing.push(nowMs);
  ipSendLog.set(ip, existing);
}

/**
 * Evaluates per-email cooldown (60s) and per-email hourly cap (5/hr) based on
 * the existing `signup_verifications` row.
 */
export function evaluateEmailOtpThrottle(
  row: { last_sent_at?: string | null; send_count_hour?: number | null; send_window_start?: string | null } | null,
  nowMs = Date.now()
): {
  allowed: boolean;
  reason?: 'cooldown' | 'hourly_limit';
  retryAfterSeconds?: number;
  nextSendCount: number;
  nextWindowStartIso: string;
} {
  if (!row) {
    return {
      allowed: true,
      nextSendCount: 1,
      nextWindowStartIso: new Date(nowMs).toISOString(),
    };
  }

  const lastSentMs = row.last_sent_at ? new Date(row.last_sent_at).getTime() : 0;
  if (lastSentMs > 0 && nowMs - lastSentMs < OTP_RESEND_COOLDOWN_MS) {
    const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - (nowMs - lastSentMs)) / 1000);
    return {
      allowed: false,
      reason: 'cooldown',
      retryAfterSeconds,
      nextSendCount: row.send_count_hour || 1,
      nextWindowStartIso: row.send_window_start || new Date(nowMs).toISOString(),
    };
  }

  const windowStartMs = row.send_window_start ? new Date(row.send_window_start).getTime() : 0;
  const withinHour = windowStartMs > 0 && nowMs - windowStartMs < ONE_HOUR_MS;
  const currentCount = withinHour ? (row.send_count_hour || 0) : 0;

  if (withinHour && currentCount >= OTP_MAX_SENDS_PER_HOUR) {
    const retryAfterSeconds = Math.ceil((ONE_HOUR_MS - (nowMs - windowStartMs)) / 1000);
    return {
      allowed: false,
      reason: 'hourly_limit',
      retryAfterSeconds,
      nextSendCount: currentCount,
      nextWindowStartIso: row.send_window_start!,
    };
  }

  return {
    allowed: true,
    nextSendCount: currentCount + 1,
    nextWindowStartIso: withinHour && row.send_window_start
      ? row.send_window_start
      : new Date(nowMs).toISOString(),
  };
}

// ─── 24-Hour Cleanup of Unverified Pending Accounts ──────────────────────────

let _lastCleanupMs = 0;

/**
 * Deletes unverified pending signup records older than 24 hours along with
 * their unconfirmed Supabase Auth accounts. Non-throwing.
 */
export async function cleanupStaleUnverifiedSignups(force = false): Promise<number> {
  if (!cloudSupabase) return 0;
  const nowMs = Date.now();
  if (!force && nowMs - _lastCleanupMs < 15 * 60 * 1000) {
    return 0; // Run at most every 15 minutes opportunistically
  }
  _lastCleanupMs = nowMs;

  try {
    const cutoffIso = new Date(nowMs - UNVERIFIED_SIGNUP_TTL_MS).toISOString();
    const { data: staleRows, error } = await cloudSupabase
      .from('signup_verifications')
      .select('id, user_id')
      .is('verified_at', null)
      .lt('created_at', cutoffIso)
      .limit(100);

    if (error || !staleRows || staleRows.length === 0) return 0;

    let deleted = 0;
    for (const row of staleRows) {
      try {
        // Safety double-check: never delete a user who already owns a tenant
        const { data: profile } = await cloudSupabase
          .from('users')
          .select('tenant_id')
          .eq('id', row.user_id)
          .maybeSingle();

        if (!profile?.tenant_id) {
          await cloudSupabase.auth.admin.deleteUser(row.user_id);
        }
        await cloudSupabase.from('signup_verifications').delete().eq('id', row.id);
        deleted++;
      } catch (err: any) {
        console.warn('[signup-cleanup] Failed to clean stale user:', row.user_id, err?.message || err);
      }
    }
    return deleted;
  } catch (err: any) {
    console.warn('[signup-cleanup] Cleanup query failed:', err?.message || err);
    return 0;
  }
}
