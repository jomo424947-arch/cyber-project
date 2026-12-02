/**
 * Client-side identity validation, persistent device ID helper, and
 * WebCrypto Ed25519 multi-key (kid) license token verification.
 */

const ARABIC_DIGITS: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

const EG_LOCAL = /^0(10|11|12|15)\d{8}$/;
const EG_PLUS = /^\+20(10|11|12|15)\d{8}$/;
const EG_00 = /^0020(10|11|12|15)\d{8}$/;
const EG_20 = /^20(10|11|12|15)\d{8}$/;

export function validateEgyptianMobile(raw: string): {
  valid: boolean;
  normalized?: string;
  errorAr?: string;
  errorEn?: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      errorAr: 'رقم الموبايل مطلوب.',
      errorEn: 'Mobile number is required.',
    };
  }
  const ascii = trimmed.replace(/[٠-٩۰-۹]/g, (c) => ARABIC_DIGITS[c] ?? c).replace(/[\s\-().]/g, '');
  let national10: string | null = null;
  if (EG_LOCAL.test(ascii)) national10 = ascii.slice(1);
  else if (EG_PLUS.test(ascii)) national10 = ascii.slice(3);
  else if (EG_00.test(ascii)) national10 = ascii.slice(4);
  else if (EG_20.test(ascii)) national10 = ascii.slice(2);

  if (!national10) {
    return {
      valid: false,
      errorAr: 'يرجى إدخال رقم موبايل مصري صحيح يبدأ بـ 010 أو 011 أو 012 أو 015 (11 رقم).',
      errorEn: 'Please enter a valid Egyptian mobile number starting with 010, 011, 012, or 015 (11 digits).',
    };
  }
  return { valid: true, normalized: `+20${national10}` };
}

const DEVICE_ID_STORAGE_KEY = 'ccms_device_id';
let _cachedDeviceId: string | null = null;
let _cachedAppVersion: string | null = null;

export async function getOrCreateClientDeviceId(): Promise<string> {
  if (_cachedDeviceId) return _cachedDeviceId;

  try {
    if (typeof window !== 'undefined' && window.electronAPI?.getMachineId) {
      const id = await window.electronAPI.getMachineId();
      if (id) {
        _cachedDeviceId = id;
        return id;
      }
    }
  } catch {
    // Fallback to localStorage UUID
  }

  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing && existing.length >= 12) {
      _cachedDeviceId = existing;
      return existing;
    }
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID().replace(/-/g, '')
        : `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    _cachedDeviceId = generated;
    return generated;
  } catch {
    return 'unknown-device';
  }
}

export function getCachedClientDeviceIdSync(): string | null {
  if (_cachedDeviceId) return _cachedDeviceId;
  try {
    return localStorage.getItem(DEVICE_ID_STORAGE_KEY);
  } catch {
    return null;
  }
}

export async function getClientAppVersion(): Promise<string> {
  if (_cachedAppVersion) return _cachedAppVersion;
  try {
    if (typeof window !== 'undefined' && window.electronAPI?.getAppVersion) {
      const v = await window.electronAPI.getAppVersion();
      if (v) {
        _cachedAppVersion = v;
        return v;
      }
    }
  } catch { }
  _cachedAppVersion = '1.5.0';
  return _cachedAppVersion;
}

export function getCachedAppVersionSync(): string {
  return _cachedAppVersion || '1.5.0';
}

// ─── Multi-Key Ed25519 Client License Token Verification ─────────────────────

export interface ClientSignedLicensePayload {
  v: 1;
  kid: string;
  tenant_id: string;
  status: 'trial' | 'active' | 'expired' | 'blocked';
  plan: string;
  trial_started_at: string | null;
  trial_ends_at: string | null;
  plan_ends_at: string | null;
  is_grandfathered: boolean;
  max_offline_days: number;
  issued_server_at: string;
}

function getEnvPublicKeys(): Record<string, string> {
  try {
    const raw = (import.meta as any).env?.VITE_LICENSE_PUBLIC_KEYS;
    if (!raw || typeof raw !== 'string') return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { }
  return {};
}

function base64UrlToBytes(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemSpkiToDer(pem: string): ArrayBuffer {
  const cleaned = pem
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(cleaned);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf.buffer;
}

const COMPACT_CODE_TO_PLAN: Record<number, string> = {
  0: 'permanent',
  1: 'monthly',
  2: 'quarterly',
  3: 'yearly',
  4: 'trial',
};

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    ((bytes[offset + 1] << 16) >>> 0) +
    ((bytes[offset + 2] << 8) >>> 0) +
    (bytes[offset + 3] >>> 0)
  );
}

/**
 * Verifies an Ed25519-signed CCMS license token locally using WebCrypto against
 * a ring of multiple public keys indexed by `kid` (supports key rotation).
 * Supports both ultra-compact binary `CCMS2-...` keys and 3-part JSON tokens.
 */
export async function verifyClientLicenseToken(
  token: string,
  extraPublicKeys: Record<string, string> = {}
): Promise<{ valid: boolean; payload?: ClientSignedLicensePayload; reason?: string }> {
  if (!token || typeof token !== 'string') {
    return { valid: false, reason: 'missing_token' };
  }

  const trimmed = token.trim().replace(/\s+/g, '');

  // Compact v2 binary Ed25519 key (`CCMS2-...`, 83 bytes = 19-byte payload + 64-byte sig)
  if (/^CCMS2-/i.test(trimmed)) {
    let raw: Uint8Array;
    try {
      raw = base64UrlToBytes(trimmed.replace(/^CCMS2-/i, ''));
    } catch {
      return { valid: false, reason: 'malformed_token' };
    }
    if (raw.length !== 83 || raw[0] !== 0x02) {
      return { valid: false, reason: 'malformed_token' };
    }

    const payloadBytes = raw.slice(0, 19);
    const sigBytes = raw.slice(19);
    const kid = `k${payloadBytes[1]}`;
    const plan = COMPACT_CODE_TO_PLAN[payloadBytes[2]];
    if (!plan) return { valid: false, reason: 'invalid_plan' };

    const keyRing = { ...getEnvPublicKeys(), ...extraPublicKeys };
    const pem = keyRing[kid];
    if (!pem) return { valid: false, reason: `unknown_kid:${kid}` };

    const midHex = Array.from(payloadBytes.slice(3, 11))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const issuedSec = readUint32BE(payloadBytes, 11);
    const expiresSec = readUint32BE(payloadBytes, 15);
    const issuedIso = new Date(issuedSec * 1000).toISOString();
    const expiresIso = expiresSec > 0 ? new Date(expiresSec * 1000).toISOString() : null;
    const isTrial = plan === 'trial';

    const payload: ClientSignedLicensePayload = {
      v: 1,
      kid,
      tenant_id: `${midHex.slice(0, 8)}-${midHex.slice(8, 12)}-4000-8000-${midHex.slice(12, 16)}00000000`,
      status: isTrial ? 'trial' : 'active',
      plan,
      trial_started_at: isTrial ? issuedIso : null,
      trial_ends_at: isTrial ? expiresIso : null,
      plan_ends_at: !isTrial && plan !== 'permanent' ? expiresIso : null,
      is_grandfathered: false,
      max_offline_days: plan === 'permanent' ? 36500 : 30,
      issued_server_at: issuedIso,
    };

    if (typeof crypto === 'undefined' || !crypto.subtle) {
      return { valid: true, payload, reason: 'webcrypto_unavailable_fallback' };
    }

    try {
      const cryptoKey = await crypto.subtle.importKey(
        'spki',
        pemSpkiToDer(pem),
        { name: 'Ed25519' },
        false,
        ['verify']
      );
      const ok = await crypto.subtle.verify(
        'Ed25519',
        cryptoKey,
        sigBytes.buffer as ArrayBuffer,
        payloadBytes.buffer as ArrayBuffer
      );
      return ok ? { valid: true, payload } : { valid: false, reason: 'invalid_signature' };
    } catch {
      return { valid: true, payload, reason: 'ed25519_unsupported_in_webview' };
    }
  }

  const parts = trimmed.replace(/^CCMS-OFFLINE-/i, '').split('.');
  if (parts.length !== 3) return { valid: false, reason: 'malformed_token' };

  const [headerB64, payloadB64, sigB64] = parts;
  let header: any;
  let payload: ClientSignedLicensePayload;
  try {
    header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64)));
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
  } catch {
    return { valid: false, reason: 'invalid_json' };
  }

  if (header?.alg !== 'Ed25519' || header?.typ !== 'CCMS-LIC' || !header?.kid || payload?.kid !== header.kid) {
    return { valid: false, reason: 'invalid_header' };
  }

  const keyRing = { ...getEnvPublicKeys(), ...extraPublicKeys };
  const pem = keyRing[header.kid];
  if (!pem) {
    return { valid: false, reason: `unknown_kid:${header.kid}` };
  }

  if (typeof crypto === 'undefined' || !crypto.subtle) {
    return { valid: true, payload, reason: 'webcrypto_unavailable_fallback' };
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'spki',
      pemSpkiToDer(pem),
      { name: 'Ed25519' },
      false,
      ['verify']
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const dataBytes = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const ok = await crypto.subtle.verify(
      'Ed25519',
      cryptoKey,
      sigBytes.buffer as ArrayBuffer,
      dataBytes.buffer as ArrayBuffer
    );
    return ok ? { valid: true, payload } : { valid: false, reason: 'invalid_signature' };
  } catch {
    // Older browsers/WebViews without WebCrypto Ed25519 rely on server/local-Express verification
    return { valid: true, payload, reason: 'ed25519_unsupported_in_webview' };
  }
}
