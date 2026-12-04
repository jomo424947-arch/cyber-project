import { useCallback, useEffect, useState } from 'react';
import { dataService } from '../services';
import type { TenantSettings } from '../types';

export const DEFAULT_TENANT_SETTINGS: TenantSettings = {
  staff_can_adjust_invoice: false,
  staff_can_round_invoice: true,
  updated_at: null,
};

let cachedSettings: TenantSettings = { ...DEFAULT_TENANT_SETTINGS };
const listeners = new Set<(next: TenantSettings) => void>();

function broadcastSettings(next: TenantSettings) {
  cachedSettings = next;
  listeners.forEach((fn) => fn(next));
}

/**
 * Loads and subscribes to server-side per-tenant operational settings
 * (`staff_can_adjust_invoice` & `staff_can_round_invoice`).
 * Always performs a fresh fetch when mounted so staff checkout modals immediately
 * reflect any setting toggle made by an admin on another device.
 */
export function useTenantSettings(enabled = true) {
  const [settings, setSettings] = useState<TenantSettings>(cachedSettings);
  const [loading, setLoading] = useState<boolean>(enabled);
  const [saving, setSaving] = useState<boolean>(false);

  const refresh = useCallback(async () => {
    if (!enabled) return cachedSettings;
    setLoading(true);
    try {
      const fresh = await dataService.getTenantSettings();
      if (fresh) {
        broadcastSettings(fresh);
        return fresh;
      }
      return cachedSettings;
    } catch {
      return cachedSettings;
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    listeners.add(setSettings);
    return () => {
      listeners.delete(setSettings);
    };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [enabled, refresh]);

  const updateSettings = useCallback(
    async (patch: Partial<Pick<TenantSettings, 'staff_can_adjust_invoice' | 'staff_can_round_invoice'>>) => {
      setSaving(true);
      try {
        const updated = await dataService.updateTenantSettings(patch);
        broadcastSettings(updated);
        return updated;
      } finally {
        setSaving(false);
      }
    },
    []
  );

  return {
    settings,
    loading,
    saving,
    refresh,
    updateSettings,
  };
}
