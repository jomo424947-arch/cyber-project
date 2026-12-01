import { cloudSupabase } from './cloud-supabase';
import { getCachedSetting, setCachedSetting } from './database';

export const DEFAULT_DISPOSABLE_EMAIL_DOMAINS: readonly string[] = [
  '10minutemail.com', '10minutemail.net', '20minutemail.com', '33mail.com',
  'anonbox.net', 'binkmail.com', 'burnermail.io', 'crazymailing.com',
  'discard.email', 'discardmail.com', 'dispostable.com', 'dropmail.me',
  'emailondeck.com', 'fakeinbox.com', 'filzmail.com', 'getairmail.com',
  'getnada.com', 'grr.la', 'guerrillamail.biz', 'guerrillamail.com',
  'guerrillamail.de', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamailblock.com',
  'harakirimail.com', 'inboxbear.com', 'jetable.org', 'mail7.io',
  'mailcatch.com', 'maildrop.cc', 'mailinator.com', 'mailnesia.com',
  'mailsac.com', 'mintemail.com', 'moakt.com', 'moakt.ws',
  'mohmal.com', 'mytemp.email', 'sharklasers.com', 'spam4.me',
  'spamgourmet.com', 'temp-mail.io', 'temp-mail.org', 'tempail.com',
  'tempinbox.com', 'tempmail.com', 'tempmail.net', 'tempr.email',
  'throwawaymail.com', 'tmail.ws', 'tmpmail.net', 'tmpmail.org',
  'trashmail.com', 'trashmail.de', 'trashmail.net', 'yopmail.com',
  'yopmail.fr', 'yopmail.net',
];

const ARABIC_INDIC_MAP: Record<string, string> = {
  '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
  '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
  '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
  '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
};

/** Converts Arabic-Indic / Eastern Arabic digits to ASCII 0-9. */
export function toAsciiDigits(input: string): string {
  return input.replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_MAP[ch] ?? ch);
}

export interface EgyptianPhoneResult {
  valid: boolean;
  original: string;
  normalized: string | null; // E.164: +201xxxxxxxxx
  whatsappDigits: string | null; // 201xxxxxxxxx (for wa.me links)
  errorEn?: string;
  errorAr?: string;
}

const EGYPT_LOCAL_RE = /^0(10|11|12|15)\d{8}$/;
const EGYPT_INTL_NO_PLUS_RE = /^20(10|11|12|15)\d{8}$/;
const EGYPT_INTL_PLUS_RE = /^\+20(10|11|12|15)\d{8}$/;
const EGYPT_INTL_00_RE = /^0020(10|11|12|15)\d{8}$/;

/**
 * Validates and normalizes an Egyptian mobile number to E.164 (+201xxxxxxxxx).
 * Accepts:
 *   - 010 / 011 / 012 / 015 + 8 digits (11 digits)
 *   - +2010 / +2011 / +2012 / +2015 + 8 digits
 *   - 002010 / 002011 / 002012 / 002015 + 8 digits
 *   - 2010 / 2011 / 2012 / 2015 + 8 digits
 * Strips spaces, hyphens, parentheses, dots, and converts Arabic digits.
 */
export function validateAndNormalizeEgyptianPhone(rawInput: string | null | undefined): EgyptianPhoneResult {
  const original = String(rawInput ?? '').trim();
  if (!original) {
    return {
      valid: false,
      original,
      normalized: null,
      whatsappDigits: null,
      errorEn: 'Mobile number is required.',
      errorAr: 'رقم الموبايل مطلوب.',
    };
  }

  const ascii = toAsciiDigits(original);
  // Keep leading + if present, strip spaces, dashes, parens, dots
  const cleaned = ascii.replace(/[\s\-().]/g, '');

  let national10: string | null = null; // 10xxxxxxxx (without leading 0)

  if (EGYPT_LOCAL_RE.test(cleaned)) {
    national10 = cleaned.slice(1);
  } else if (EGYPT_INTL_PLUS_RE.test(cleaned)) {
    national10 = cleaned.slice(3);
  } else if (EGYPT_INTL_00_RE.test(cleaned)) {
    national10 = cleaned.slice(4);
  } else if (EGYPT_INTL_NO_PLUS_RE.test(cleaned)) {
    national10 = cleaned.slice(2);
  }

  if (!national10) {
    return {
      valid: false,
      original,
      normalized: null,
      whatsappDigits: null,
      errorEn: 'Please enter a valid Egyptian mobile number starting with 010, 011, 012, or 015 (11 digits).',
      errorAr: 'يرجى إدخال رقم موبايل مصري صحيح يبدأ بـ 010 أو 011 أو 012 أو 015 (11 رقم).',
    };
  }

  return {
    valid: true,
    original,
    normalized: `+20${national10}`,
    whatsappDigits: `20${national10}`,
  };
}

/**
 * Normalizes an email address for trial abuse detection and OTP verification keys.
 * Matches PostgreSQL `public.normalize_email_for_trial(text)` exactly:
 * - Lowercases & trims
 * - Canonicalizes `googlemail.com` -> `gmail.com`
 * - Strips `+alias` suffixes from the local part
 * - Strips `.` characters from Gmail local parts
 */
export function normalizeEmailForTrial(email: string): string {
  const clean = email.trim().toLowerCase();
  const atIdx = clean.indexOf('@');
  if (atIdx <= 0) return clean;

  let local = clean.slice(0, atIdx);
  let domain = clean.slice(atIdx + 1);

  if (domain === 'googlemail.com') {
    domain = 'gmail.com';
  }

  const plusIdx = local.indexOf('+');
  if (plusIdx !== -1) {
    local = local.slice(0, plusIdx);
  }

  if (domain === 'gmail.com') {
    local = local.replace(/\./g, '');
  }

  return `${local}@${domain}`;
}

export function extractEmailDomain(email: string): string {
  const clean = email.trim().toLowerCase();
  const atIdx = clean.lastIndexOf('@');
  if (atIdx < 0) return '';
  return clean.slice(atIdx + 1);
}

// ─── Configurable Disposable Email Domain Blocklist ──────────────────────────

let _disposableCache: { domains: Set<string>; fetchedAt: number } | null = null;
const DISPOSABLE_CACHE_TTL_MS = 60 * 1000;

export function invalidateDisposableDomainCache(): void {
  _disposableCache = null;
}

export async function getDisposableEmailDomains(): Promise<Set<string>> {
  if (_disposableCache && Date.now() - _disposableCache.fetchedAt < DISPOSABLE_CACHE_TTL_MS) {
    return _disposableCache.domains;
  }

  let list: string[] | null = null;

  if (cloudSupabase) {
    try {
      const { data } = await cloudSupabase
        .from('system_settings')
        .select('value')
        .eq('key', 'disposable_email_domains')
        .maybeSingle();

      if (Array.isArray(data?.value)) {
        list = data.value.map((d: unknown) => String(d).trim().toLowerCase()).filter(Boolean);
        setCachedSetting('disposable_email_domains', list);
      }
    } catch {
      // Fallback below
    }
  }

  if (!list) {
    const cached = getCachedSetting<string[]>('disposable_email_domains');
    if (Array.isArray(cached) && cached.length > 0) {
      list = cached.map((d) => String(d).trim().toLowerCase()).filter(Boolean);
    }
  }

  const domains = new Set<string>(list ?? DEFAULT_DISPOSABLE_EMAIL_DOMAINS);
  _disposableCache = { domains, fetchedAt: Date.now() };
  return domains;
}

/**
 * Checks whether an email address belongs to a blocked disposable/temporary
 * email domain (exact domain or subdomain match).
 */
export async function isDisposableEmail(email: string, customSet?: Set<string>): Promise<boolean> {
  const domain = extractEmailDomain(email);
  if (!domain) return false;

  const blocklist = customSet ?? (await getDisposableEmailDomains());
  if (blocklist.has(domain)) return true;

  // Subdomain match (e.g. foo.mailinator.com -> mailinator.com)
  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i++) {
    const parent = parts.slice(i).join('.');
    if (blocklist.has(parent)) return true;
  }
  return false;
}
