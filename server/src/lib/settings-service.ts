import { cloudSupabase } from './cloud-supabase';
import { getCachedSetting, setCachedSetting } from './database';

export interface WhatsAppContact {
  label: string;
  label_en: string;
  phone: string;
  wa: string;
}

export interface CommercialPlan {
  id: string;
  name_ar: string;
  name_en: string;
  price: number;
  duration_days: number | null;
  is_popular?: boolean;
  is_best_value?: boolean;
  is_permanent?: boolean;
}

export interface CommercialConfig {
  currency: string;
  currency_ar: string;
  trial_days: number;
  whatsapp_numbers: WhatsAppContact[];
  plans: CommercialPlan[];
}

export interface LicensingConfig {
  trial_days: number;
  max_offline_days: number;
  max_offline_days_permanent: number;
  max_offline_days_grandfathered: number;
  clock_rollback_tolerance_minutes: number;
  block_duplicate_device_trial: boolean;
  block_duplicate_phone_trial: boolean;
}

export const DEFAULT_LICENSING_CONFIG: LicensingConfig = {
  trial_days: 2,
  max_offline_days: 14,
  max_offline_days_permanent: 30,
  max_offline_days_grandfathered: 30,
  clock_rollback_tolerance_minutes: 5,
  block_duplicate_device_trial: true,
  block_duplicate_phone_trial: false,
};

export const DEFAULT_COMMERCIAL_CONFIG: CommercialConfig = {
  currency: 'EGP',
  currency_ar: 'ج.م',
  trial_days: 2,
  whatsapp_numbers: [
    {
      label: 'المبيعات والدعم 1',
      label_en: 'Sales & Support 1',
      phone: '01032778056',
      wa: '201032778056',
    },
    {
      label: 'المبيعات والدعم 2',
      label_en: 'Sales & Support 2',
      phone: '01098213323',
      wa: '201098213323',
    },
  ],
  plans: [
    {
      id: 'monthly',
      name_ar: 'الباقة الشهرية',
      name_en: 'Monthly Plan',
      price: 299,
      duration_days: 30,
      is_popular: true,
      is_best_value: false,
      is_permanent: false,
    },
    {
      id: 'quarterly',
      name_ar: 'باقة 3 شهور',
      name_en: '3 Months Plan',
      price: 799,
      duration_days: 90,
      is_popular: false,
      is_best_value: false,
      is_permanent: false,
    },
    {
      id: 'yearly',
      name_ar: 'الباقة السنوية',
      name_en: 'Yearly Plan',
      price: 2299,
      duration_days: 365,
      is_popular: false,
      is_best_value: true,
      is_permanent: false,
    },
    {
      id: 'permanent',
      name_ar: 'ترخيص دائم',
      name_en: 'Permanent License',
      price: 4500,
      duration_days: null,
      is_popular: false,
      is_best_value: false,
      is_permanent: true,
    },
  ],
};

const CACHE_TTL_MS = 60 * 1000;
const memCache = new Map<string, { value: unknown; fetchedAt: number }>();

export function invalidateSettingsCache(key?: string): void {
  if (key) memCache.delete(key);
  else memCache.clear();
}

async function loadSetting<T>(key: string, fallback: T): Promise<T> {
  const hit = memCache.get(key);
  if (hit && Date.now() - hit.fetchedAt < CACHE_TTL_MS) {
    return hit.value as T;
  }

  if (cloudSupabase && process.env.OFFLINE_MODE !== 'true') {
    try {
      const { data } = await cloudSupabase
        .from('system_settings')
        .select('value')
        .eq('key', key)
        .maybeSingle();

      if (data?.value && typeof data.value === 'object') {
        const merged = Array.isArray(fallback)
          ? (data.value as T)
          : ({ ...(fallback as any), ...(data.value as any) } as T);
        memCache.set(key, { value: merged, fetchedAt: Date.now() });
        return merged;
      }
    } catch {
      // Fallback below
    }
  } else {
    // Offline mode: try SQLite cache first, then cloud if available
    const localCached = getCachedSetting<T>(key);
    if (localCached && typeof localCached === 'object') {
      const merged = Array.isArray(fallback)
        ? localCached
        : ({ ...(fallback as any), ...(localCached as any) } as T);
      memCache.set(key, { value: merged, fetchedAt: Date.now() });
      return merged;
    }

    if (cloudSupabase) {
      try {
        const { data } = await cloudSupabase
          .from('system_settings')
          .select('value')
          .eq('key', key)
          .maybeSingle();
        if (data?.value && typeof data.value === 'object') {
          const merged = Array.isArray(fallback)
            ? (data.value as T)
            : ({ ...(fallback as any), ...(data.value as any) } as T);
          setCachedSetting(key, merged);
          memCache.set(key, { value: merged, fetchedAt: Date.now() });
          return merged;
        }
      } catch {
        // Fallback below
      }
    }
  }

  memCache.set(key, { value: fallback, fetchedAt: Date.now() });
  return fallback;
}

export async function getLicensingConfig(): Promise<LicensingConfig> {
  return loadSetting<LicensingConfig>('licensing_config', DEFAULT_LICENSING_CONFIG);
}

export async function getCommercialConfig(): Promise<CommercialConfig> {
  const [commercial, licensing] = await Promise.all([
    loadSetting<CommercialConfig>('commercial_config', DEFAULT_COMMERCIAL_CONFIG),
    getLicensingConfig(),
  ]);
  return {
    ...commercial,
    trial_days: licensing.trial_days ?? commercial.trial_days ?? 2,
  };
}

export function normalizePlanId(plan?: string | null): string {
  const p = String(plan || '').trim().toLowerCase();
  if (p === 'monthly_full' || p === 'monthly_mobile' || p === 'monthly') return 'monthly';
  if (p === 'quarterly_full' || p === 'quarterly') return 'quarterly';
  if (p === 'yearly_full' || p === 'yearly') return 'yearly';
  if (p === 'permanent' || p === 'lifetime') return 'permanent';
  if (p === 'grandfathered') return 'grandfathered';
  if (p === 'trial') return 'trial';
  return p || 'monthly';
}

export function getPlanDurationDays(plan: string, trialDays = 2): number | null {
  const norm = normalizePlanId(plan);
  switch (norm) {
    case 'trial':
      return trialDays;
    case 'monthly':
      return 30;
    case 'quarterly':
      return 90;
    case 'yearly':
      return 365;
    case 'permanent':
    case 'grandfathered':
      return null;
    default:
      return 30;
  }
}
