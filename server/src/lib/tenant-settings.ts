import { supabase } from './supabase';

export interface TenantSettings {
  staff_can_adjust_invoice: boolean;
  staff_can_round_invoice: boolean;
  updated_at?: string | null;
}

export const DEFAULT_TENANT_SETTINGS: TenantSettings = {
  staff_can_adjust_invoice: true,
  staff_can_round_invoice: true,
  updated_at: null,
};

/**
 * Loads per-tenant operational settings directly from the active DB (Supabase or SQLite).
 * Always falls back cleanly to DEFAULT_TENANT_SETTINGS if no row exists yet or the table
 * has not been migrated yet:
 *   - staff_can_adjust_invoice: true (enabled by default: staff can apply discounts/service fees unless admin disables it)
 *   - staff_can_round_invoice:  true (enabled by default: staff can round to nearest 5 unless admin disables it)
 */
export async function getTenantSettingsForTenant(tenantId: string | null | undefined): Promise<TenantSettings> {
  if (!tenantId) {
    return { ...DEFAULT_TENANT_SETTINGS };
  }

  try {
    const query = supabase
      .from('tenant_settings')
      .select('staff_can_adjust_invoice, staff_can_round_invoice, updated_at')
      .eq('tenant_id', tenantId);

    // Support both real Supabase/localDb (.maybeSingle) and minimal unit-test mocks
    const res = typeof (query as any).maybeSingle === 'function'
      ? await (query as any).maybeSingle()
      : await query;

    if (res?.error) {
      const code = String(res.error.code || '');
      const msg = String(res.error.message || '');
      if (code === 'PGRST205' || /no such table|does not exist/i.test(msg)) {
        return { ...DEFAULT_TENANT_SETTINGS };
      }
      console.warn('[tenant-settings] Failed to read tenant_settings, using defaults:', msg);
      return { ...DEFAULT_TENANT_SETTINGS };
    }

    const row = Array.isArray(res?.data) ? res.data[0] : res?.data;
    if (!row || typeof row !== 'object') {
      return { ...DEFAULT_TENANT_SETTINGS };
    }

    return {
      staff_can_adjust_invoice: row.staff_can_adjust_invoice === undefined || row.staff_can_adjust_invoice === null
        ? DEFAULT_TENANT_SETTINGS.staff_can_adjust_invoice
        : Boolean(row.staff_can_adjust_invoice),
      staff_can_round_invoice: row.staff_can_round_invoice === undefined || row.staff_can_round_invoice === null
        ? DEFAULT_TENANT_SETTINGS.staff_can_round_invoice
        : Boolean(row.staff_can_round_invoice),
      updated_at: row.updated_at ?? null,
    };
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (!/maybeSingle is not a function|no such table|does not exist/i.test(msg)) {
      console.warn('[tenant-settings] Unexpected read error, using defaults:', msg);
    }
    return { ...DEFAULT_TENANT_SETTINGS };
  }
}
