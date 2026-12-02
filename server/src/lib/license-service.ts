import crypto from 'crypto';
import { cloudSupabase } from './cloud-supabase';
import { type TenantConfig } from './database';
import { getLicensingConfig, normalizePlanId, type LicensingConfig } from './settings-service';
import { logActivity } from './activity-log';

export type LicenseStatus = 'trial' | 'active' | 'expired' | 'blocked';

export interface TenantLicenseRecord {
  tenant_id: string;
  status: LicenseStatus;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  plan: string;
  plan_started_at: string | null;
  plan_ends_at: string | null;
  is_grandfathered: boolean;
  activated_by?: string | null;
  blocked_reason?: string | null;
  updated_at?: string | null;
}

export interface ResolvedLicense extends TenantLicenseRecord {
  effective_status: LicenseStatus;
  effective_ends_at: string | null;
  max_offline_days: number;
  days_remaining: number | null;
}

export interface SignedLicenseHeader {
  alg: 'Ed25519';
  typ: 'CCMS-LIC';
  kid: string;
}

export interface SignedLicensePayload {
  v: 1;
  kid: string;
  tenant_id: string;
  status: LicenseStatus;
  plan: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  plan_ends_at: string | null;
  is_grandfathered: boolean;
  max_offline_days: number;
  issued_server_at: string;
}

// ─── Ed25519 Keypair & Multi-Key Rotation Management ─────────────────────────

function unescapePem(raw: string): string {
  return raw.trim().replace(/\\n/g, '\n');
}

// In-memory crypto caches (auto-keyed by PEM / env value so key rotation & tests stay 100% reactive)
let _cachedActiveKeyEnv = '';
let _cachedActiveKeyVal: { kid: string; privateKey: crypto.KeyObject } | null = null;
let _cachedPublicMapEnv = '';
let _cachedPublicMapVal: Record<string, string> | null = null;
const _publicKeyObjectCache = new Map<string, crypto.KeyObject>();
const _verifiedTokenCache = new Map<string, VerifyTokenResult>();
const MAX_VERIFIED_TOKEN_CACHE = 64;

function getOrCreatePublicKeyObject(pem: string): crypto.KeyObject {
  const cached = _publicKeyObjectCache.get(pem);
  if (cached) return cached;
  const keyObj = crypto.createPublicKey(unescapePem(pem));
  if (_publicKeyObjectCache.size >= 32) {
    _publicKeyObjectCache.clear();
  }
  _publicKeyObjectCache.set(pem, keyObj);
  return keyObj;
}

/** Generates a fresh Ed25519 keypair in PEM format (for provisioning & tests). */
export function generateEd25519KeyPair(kid = 'k1'): {
  kid: string;
  privateKeyPem: string;
  publicKeyPem: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    kid,
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

/** Returns the active Ed25519 signing key from environment (Cloud backend ONLY). */
export function getActiveSigningKey(): { kid: string; privateKey: crypto.KeyObject } | null {
  const rawPrivate = process.env.LICENSE_SIGNING_PRIVATE_KEY?.trim() || '';
  const kid = process.env.LICENSE_SIGNING_KEY_ID?.trim() || 'k1';
  const envSig = `${kid}\0${rawPrivate}`;
  if (envSig === _cachedActiveKeyEnv) {
    return _cachedActiveKeyVal;
  }

  if (!rawPrivate) {
    _cachedActiveKeyEnv = envSig;
    _cachedActiveKeyVal = null;
    return null;
  }

  try {
    const privateKey = crypto.createPrivateKey(unescapePem(rawPrivate));
    _cachedActiveKeyEnv = envSig;
    _cachedActiveKeyVal = { kid, privateKey };
    return _cachedActiveKeyVal;
  } catch (err: any) {
    console.error('[license-service] Invalid LICENSE_SIGNING_PRIVATE_KEY:', err?.message || err);
    return null;
  }
}

/**
 * Returns the map of trusted Ed25519 public keys keyed by `kid`.
 * Supports holding multiple public keys simultaneously for zero-downtime rotation.
 * Automatically includes the derived public key of LICENSE_SIGNING_PRIVATE_KEY if set.
 */
export function getPublicKeyMap(): Record<string, string> {
  const rawJson = process.env.LICENSE_SIGNING_PUBLIC_KEYS?.trim() || '';
  const rawPrivate = process.env.LICENSE_SIGNING_PRIVATE_KEY?.trim() || '';
  const rawKid = process.env.LICENSE_SIGNING_KEY_ID?.trim() || 'k1';
  const envSig = `${rawJson}\0${rawKid}\0${rawPrivate}`;

  if (_cachedPublicMapVal && envSig === _cachedPublicMapEnv) {
    return _cachedPublicMapVal;
  }

  const result: Record<string, string> = {};

  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            result[k.trim()] = unescapePem(v);
          }
        }
      }
    } catch (err: any) {
      console.warn('[license-service] Failed to parse LICENSE_SIGNING_PUBLIC_KEYS:', err?.message || err);
    }
  }

  // Also derive public key from active signing key so cloud backend always self-verifies
  const active = getActiveSigningKey();
  if (active && !result[active.kid]) {
    try {
      const pubObj = crypto.createPublicKey(active.privateKey);
      result[active.kid] = pubObj.export({ type: 'spki', format: 'pem' }).toString();
    } catch {
      // ignore
    }
  }

  _cachedPublicMapEnv = envSig;
  _cachedPublicMapVal = result;
  return result;
}

/** Signs a license payload using Ed25519 and embeds the key id (`kid`). */
export function signLicensePayload(
  payloadWithoutKid: Omit<SignedLicensePayload, 'v' | 'kid'>,
  overrideKey?: { kid: string; privateKeyPem: string }
): { token: string; kid: string } | null {
  let kid: string;
  let privateKey: crypto.KeyObject;

  if (overrideKey) {
    kid = overrideKey.kid;
    privateKey = crypto.createPrivateKey(unescapePem(overrideKey.privateKeyPem));
  } else {
    const active = getActiveSigningKey();
    if (!active) return null;
    kid = active.kid;
    privateKey = active.privateKey;
  }

  const header: SignedLicenseHeader = { alg: 'Ed25519', typ: 'CCMS-LIC', kid };
  const payload: SignedLicensePayload = {
    v: 1,
    kid,
    ...payloadWithoutKid,
  };

  const headerB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
  const sigB64 = sig.toString('base64url');

  return { token: `${signingInput}.${sigB64}`, kid };
}

export type VerifyTokenResult =
  | { valid: true; payload: SignedLicensePayload; kid: string }
  | { valid: false; reason: string };

/**
 * Verifies an Ed25519-signed license token against the multi-key public key ring.
 * Rejects tampered payloads, unknown `kid`, mismatched header/payload `kid`, or bad signatures.
 * Caches verification results keyed by `(token, publicKeyPem)` so per-request middleware stays O(1).
 */
export function verifySignedLicenseToken(
  token: string,
  customPublicKeys?: Record<string, string>
): VerifyTokenResult {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'missing_token' };
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    return { valid: false, reason: 'malformed_token' };
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: SignedLicenseHeader;
  let payload: SignedLicensePayload;

  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'invalid_json' };
  }

  if (header?.alg !== 'Ed25519' || header?.typ !== 'CCMS-LIC' || !header?.kid) {
    return { valid: false, reason: 'invalid_header' };
  }
  if (payload?.v !== 1 || payload?.kid !== header.kid || !payload?.tenant_id) {
    return { valid: false, reason: 'invalid_payload' };
  }

  const keyRing = customPublicKeys ?? getPublicKeyMap();
  const publicKeyPem = keyRing[header.kid];
  if (!publicKeyPem) {
    return { valid: false, reason: `unknown_kid:${header.kid}` };
  }

  const cacheKey = `${token}\0${publicKeyPem}`;
  const cachedResult = _verifiedTokenCache.get(cacheKey);
  if (cachedResult) {
    return cachedResult;
  }

  try {
    const publicKey = getOrCreatePublicKeyObject(publicKeyPem);
    const sigBuf = Buffer.from(sigB64, 'base64url');
    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
    const ok = crypto.verify(null, signingInput, publicKey, sigBuf);
    const result: VerifyTokenResult = ok
      ? { valid: true, payload, kid: header.kid }
      : { valid: false, reason: 'invalid_signature' };
    if (_verifiedTokenCache.size >= MAX_VERIFIED_TOKEN_CACHE) {
      _verifiedTokenCache.clear();
    }
    _verifiedTokenCache.set(cacheKey, result);
    return result;
  } catch {
    return { valid: false, reason: 'verification_error' };
  }
}

// ─── Authoritative License Resolution ────────────────────────────────────────

export function resolveMaxOfflineDays(
  plan: string | null | undefined,
  isGrandfathered: boolean,
  cfg: LicensingConfig
): number {
  if (isGrandfathered) {
    return cfg.max_offline_days_grandfathered ?? 30;
  }
  if (normalizePlanId(plan) === 'permanent') {
    return cfg.max_offline_days_permanent ?? 30;
  }
  return cfg.max_offline_days ?? 14;
}

export function resolveEffectiveLicense(
  record: TenantLicenseRecord,
  cfg: LicensingConfig,
  nowMs = Date.now()
): ResolvedLicense {
  const normPlan = normalizePlanId(record.plan);
  const maxOfflineDays = resolveMaxOfflineDays(normPlan, record.is_grandfathered, cfg);

  let effectiveStatus: LicenseStatus = record.status;
  let effectiveEndsAt: string | null = null;

  if (record.status === 'blocked') {
    effectiveStatus = 'blocked';
    effectiveEndsAt = record.plan_ends_at || record.trial_ends_at;
  } else if (record.status === 'expired') {
    effectiveStatus = 'expired';
    effectiveEndsAt = record.plan_ends_at || record.trial_ends_at;
  } else if (record.status === 'trial') {
    effectiveEndsAt = record.trial_ends_at;
    if (effectiveEndsAt) {
      const endTs = new Date(effectiveEndsAt).getTime();
      if (!Number.isNaN(endTs) && endTs < nowMs) {
        effectiveStatus = 'expired';
      }
    }
  } else {
    // status === 'active'
    effectiveEndsAt = normPlan === 'permanent' ? null : record.plan_ends_at;
    if (effectiveEndsAt) {
      const endTs = new Date(effectiveEndsAt).getTime();
      if (!Number.isNaN(endTs) && endTs < nowMs) {
        effectiveStatus = 'expired';
      }
    }
  }

  let daysRemaining: number | null = null;
  if (effectiveEndsAt) {
    const endTs = new Date(effectiveEndsAt).getTime();
    if (!Number.isNaN(endTs)) {
      daysRemaining = Math.max(0, Math.ceil((endTs - nowMs) / (24 * 60 * 60 * 1000)));
    }
  }

  return {
    ...record,
    effective_status: effectiveStatus,
    effective_ends_at: effectiveEndsAt,
    max_offline_days: maxOfflineDays,
    days_remaining: daysRemaining,
  };
}

/**
 * Fetches a tenant's authoritative license from `tenant_licenses` (falling back
 * gracefully to `tenants` if migration 021 hasn't been applied yet).
 * Lazily persists `trial` -> `expired` transition + logs `trial_expired` once.
 */
export async function fetchTenantLicense(tenantId: string): Promise<ResolvedLicense | null> {
  if (!cloudSupabase || !tenantId) return null;

  const cfg = await getLicensingConfig();
  let raw: TenantLicenseRecord | null = null;
  let fromLicenseTable = false;

  try {
    const { data, error } = await cloudSupabase
      .from('tenant_licenses')
      .select('*')
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (!error && data) {
      raw = {
        tenant_id: data.tenant_id,
        status: data.status as LicenseStatus,
        trial_started_at: data.trial_started_at ?? null,
        trial_ends_at: data.trial_ends_at ?? null,
        plan: data.plan || 'trial',
        plan_started_at: data.plan_started_at ?? null,
        plan_ends_at: data.plan_ends_at ?? null,
        is_grandfathered: Boolean(data.is_grandfathered),
        activated_by: data.activated_by ?? null,
        blocked_reason: data.blocked_reason ?? null,
        updated_at: data.updated_at ?? null,
      };
      fromLicenseTable = true;
    }
  } catch {
    // Fallback below
  }

  if (!raw) {
    const { data: legacyTenant } = await cloudSupabase
      .from('tenants')
      .select('id, status, plan, expires_at, created_at')
      .eq('id', tenantId)
      .maybeSingle();

    if (!legacyTenant) return null;

    const mappedStatus: LicenseStatus =
      legacyTenant.status === 'active'
        ? 'active'
        : legacyTenant.status === 'trial'
          ? 'trial'
          : legacyTenant.status === 'expired'
            ? 'expired'
            : 'blocked';

    raw = {
      tenant_id: legacyTenant.id,
      status: mappedStatus,
      trial_started_at: mappedStatus === 'trial' ? legacyTenant.created_at ?? null : null,
      trial_ends_at: mappedStatus === 'trial' ? legacyTenant.expires_at ?? null : null,
      plan: legacyTenant.plan || (mappedStatus === 'trial' ? 'trial' : 'monthly_full'),
      plan_started_at: mappedStatus === 'active' ? legacyTenant.created_at ?? null : null,
      plan_ends_at: mappedStatus !== 'trial' ? legacyTenant.expires_at ?? null : null,
      is_grandfathered: mappedStatus === 'active',
    };
  }

  const resolved = resolveEffectiveLicense(raw, cfg);

  // Lazy DB transition: if a trial has just expired, persist status='expired' & log `trial_expired`
  if (fromLicenseTable && raw.status === 'trial' && resolved.effective_status === 'expired') {
    try {
      const { data: transitioned } = await cloudSupabase
        .from('tenant_licenses')
        .update({ status: 'expired', updated_at: new Date().toISOString() })
        .eq('tenant_id', tenantId)
        .eq('status', 'trial')
        .select('tenant_id');

      if (transitioned && transitioned.length > 0) {
        await cloudSupabase.from('tenant_license_history').insert({
          tenant_id: tenantId,
          action: 'expired',
          previous_status: 'trial',
          new_status: 'expired',
          previous_plan: raw.plan,
          new_plan: raw.plan,
          previous_ends_at: raw.trial_ends_at,
          new_ends_at: raw.trial_ends_at,
          actor: 'system',
          note: 'Automatic trial expiry',
        });
        void logActivity({
          tenantId,
          eventType: 'trial_expired',
          metadata: { trial_ends_at: raw.trial_ends_at },
        });
      }
    } catch (err: any) {
      console.warn('[license-service] Failed lazy trial expiry update:', err?.message || err);
    }
  }

  return resolved;
}

/** Fetches the tenant's license and mints a fresh Ed25519-signed token for offline caching. */
export async function issueSignedLicenseForTenant(tenantId: string): Promise<{
  license: ResolvedLicense;
  signedLicenseToken: string | null;
  licenseKeyId: string | null;
  serverTime: string;
} | null> {
  const license = await fetchTenantLicense(tenantId);
  if (!license) return null;

  const serverTime = new Date().toISOString();
  const signed = signLicensePayload({
    tenant_id: license.tenant_id,
    status: license.effective_status,
    plan: license.plan,
    trial_started_at: license.trial_started_at,
    trial_ends_at: license.trial_ends_at,
    plan_ends_at: license.plan_ends_at,
    is_grandfathered: license.is_grandfathered,
    max_offline_days: license.max_offline_days,
    issued_server_at: serverTime,
  });

  return {
    license,
    signedLicenseToken: signed?.token ?? null,
    licenseKeyId: signed?.kid ?? null,
    serverTime,
  };
}

// ─── Offline Local License Evaluation (Tamper, Clock Rollback & Offline Window) ──

export type LocalLicenseEvaluationStatus =
  | 'trial'
  | 'active'
  | 'expired'
  | 'blocked'
  | 'unactivated'
  | 'sync_required'
  | 'clock_tampered'
  | 'signature_invalid';

export interface LocalLicenseEvaluation {
  status: LocalLicenseEvaluationStatus;
  readOnly: boolean;
  blockedAll: boolean;
  code?: string;
  message?: string;
  plan?: string;
  expiresAt?: string | null;
  daysRemaining?: number | null;
  maxOfflineDays?: number;
  offlineDaysUsed?: number;
  usedSignedToken: boolean;
  shouldAdvanceWatermark?: boolean;
  shouldFlagTamper?: boolean;
}

/**
 * Pure evaluator for local SQLite `tenant_config` used when `LICENSE_ENFORCEMENT_V2=true`.
 *
 * NON-NEGOTIABLE GUARANTEES:
 * - Grandfathered tenants WITHOUT a signed_license_token (older installs before
 *   their first signed sync) are NEVER locked by offline-window or clock-rollback rules.
 * - Pre-upgrade non-grandfathered installs without a signed token are evaluated
 *   gracefully using cached status/expires_at until their first cloud sync writes a signed token.
 */
export function evaluateLocalOfflineLicense(
  config: TenantConfig | null,
  cfg: LicensingConfig,
  opts: { nowMs?: number; publicKeys?: Record<string, string> } = {}
): LocalLicenseEvaluation {
  if (!config) {
    return {
      status: 'unactivated',
      readOnly: false,
      blockedAll: true,
      code: 'LICENSE_REQUIRED',
      message: 'Application not activated. Please sign in or activate your license.',
      usedSignedToken: false,
    };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const toleranceMs = (cfg.clock_rollback_tolerance_minutes ?? 5) * 60 * 1000;
  const hasSignedToken = Boolean(config.signed_license_token);
  const isGrandfatheredRow = Boolean(config.is_grandfathered);

  // Legacy / pre-upgrade path: no signed token yet (e.g. upgraded existing customer before first sync)
  if (!hasSignedToken) {
    const rawStatus = (config.status || 'unactivated').toLowerCase();
    if (rawStatus === 'blocked' || rawStatus === 'suspended') {
      return {
        status: 'blocked',
        readOnly: false,
        blockedAll: true,
        code: 'ACCOUNT_BLOCKED',
        message: 'This account has been blocked. Please contact support.',
        plan: config.plan,
        expiresAt: config.expires_at ?? null,
        usedSignedToken: false,
      };
    }

    const legacyExp = config.plan_ends_at ?? config.trial_ends_at ?? config.expires_at ?? null;
    const isExp =
      rawStatus === 'expired' ||
      (Boolean(legacyExp) && !Number.isNaN(new Date(legacyExp!).getTime()) && new Date(legacyExp!).getTime() < nowMs);

    if (isExp) {
      return {
        status: 'expired',
        readOnly: true,
        blockedAll: false,
        code: 'LICENSE_EXPIRED',
        message: 'Your trial or subscription has expired. Existing data is read-only until you subscribe.',
        plan: config.plan,
        expiresAt: legacyExp,
        daysRemaining: 0,
        usedSignedToken: false,
      };
    }

    const daysRem = legacyExp
      ? Math.max(0, Math.ceil((new Date(legacyExp).getTime() - nowMs) / (24 * 60 * 60 * 1000)))
      : null;

    return {
      status: rawStatus === 'trial' ? 'trial' : 'active',
      readOnly: false,
      blockedAll: false,
      plan: config.plan,
      expiresAt: legacyExp,
      daysRemaining: daysRem,
      maxOfflineDays: resolveMaxOfflineDays(config.plan, isGrandfatheredRow, cfg),
      usedSignedToken: false,
    };
  }

  // Signed token path: verify Ed25519 signature against multi-key ring
  const verified = verifySignedLicenseToken(config.signed_license_token!, opts.publicKeys);
  if (!verified.valid) {
    return {
      status: 'signature_invalid',
      readOnly: true,
      blockedAll: false,
      code: 'LICENSE_SIGNATURE_INVALID',
      message: 'Local license token could not be verified. Please connect to the internet and sync.',
      usedSignedToken: true,
    };
  }

  const p = verified.payload;
  if (p.tenant_id !== config.tenant_id) {
    return {
      status: 'signature_invalid',
      readOnly: true,
      blockedAll: false,
      code: 'LICENSE_TENANT_MISMATCH',
      message: 'Local license tenant mismatch. Please connect to the internet and sync.',
      usedSignedToken: true,
    };
  }

  // 1. Blocked check
  if (p.status === 'blocked') {
    return {
      status: 'blocked',
      readOnly: false,
      blockedAll: true,
      code: 'ACCOUNT_BLOCKED',
      message: 'This account has been blocked. Please contact support.',
      plan: p.plan,
      expiresAt: p.plan_ends_at || p.trial_ends_at,
      usedSignedToken: true,
    };
  }

  // 2. Clock rollback tamper detection
  const watermarkCandidates = [
    p.issued_server_at,
    config.last_server_time_at,
    config.last_local_check_at,
  ]
    .filter((v): v is string => Boolean(v))
    .map((v) => new Date(v).getTime())
    .filter((t) => !Number.isNaN(t));

  const highWaterMs = watermarkCandidates.length > 0 ? Math.max(...watermarkCandidates) : 0;

  if (config.clock_tampered || (highWaterMs > 0 && nowMs + toleranceMs < highWaterMs)) {
    return {
      status: 'clock_tampered',
      readOnly: true,
      blockedAll: false,
      code: 'CLOCK_TAMPERED',
      message: 'System clock rollback detected. Please restore the system clock and sync online to continue.',
      plan: p.plan,
      expiresAt: p.plan_ends_at || p.trial_ends_at,
      usedSignedToken: true,
      shouldFlagTamper: !config.clock_tampered,
    };
  }

  // 3. Evaluate license status & end date
  const effectiveEndsAt =
    p.status === 'trial'
      ? p.trial_ends_at
      : normalizePlanId(p.plan) === 'permanent'
        ? null
        : p.plan_ends_at;

  const isExpired =
    p.status === 'expired' ||
    (Boolean(effectiveEndsAt) &&
      !Number.isNaN(new Date(effectiveEndsAt!).getTime()) &&
      new Date(effectiveEndsAt!).getTime() < nowMs);

  if (isExpired) {
    return {
      status: 'expired',
      readOnly: true,
      blockedAll: false,
      code: 'LICENSE_EXPIRED',
      message: 'Your trial or subscription has expired. Existing data remains visible read-only.',
      plan: p.plan,
      expiresAt: effectiveEndsAt,
      daysRemaining: 0,
      maxOfflineDays: p.max_offline_days,
      usedSignedToken: true,
      shouldAdvanceWatermark: nowMs > highWaterMs,
    };
  }

  // 4. Max offline days check (requires periodic online sync)
  const maxOfflineDays = p.max_offline_days || resolveMaxOfflineDays(p.plan, p.is_grandfathered, cfg);
  const lastSyncStr = config.last_successful_sync_at || p.issued_server_at;
  const lastSyncMs = lastSyncStr ? new Date(lastSyncStr).getTime() : NaN;
  const offlineMs = !Number.isNaN(lastSyncMs) ? Math.max(0, nowMs - lastSyncMs) : 0;
  const offlineDaysUsed = Math.floor(offlineMs / (24 * 60 * 60 * 1000));

  if (!Number.isNaN(lastSyncMs) && offlineMs > maxOfflineDays * 24 * 60 * 60 * 1000) {
    return {
      status: 'sync_required',
      readOnly: true,
      blockedAll: false,
      code: 'SYNC_REQUIRED',
      message: `Offline limit of ${maxOfflineDays} days reached. Please connect to the internet and sync to verify your license.`,
      plan: p.plan,
      expiresAt: effectiveEndsAt,
      maxOfflineDays,
      offlineDaysUsed,
      usedSignedToken: true,
      shouldAdvanceWatermark: nowMs > highWaterMs,
    };
  }

  const daysRemaining = effectiveEndsAt
    ? Math.max(0, Math.ceil((new Date(effectiveEndsAt).getTime() - nowMs) / (24 * 60 * 60 * 1000)))
    : null;

  return {
    status: p.status === 'trial' ? 'trial' : 'active',
    readOnly: false,
    blockedAll: false,
    plan: p.plan,
    expiresAt: effectiveEndsAt,
    daysRemaining,
    maxOfflineDays,
    offlineDaysUsed,
    usedSignedToken: true,
    shouldAdvanceWatermark: nowMs > highWaterMs,
  };
}
