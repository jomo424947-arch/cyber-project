-- ============================================================================
-- CCMS — 022_tenant_settings.sql
-- 1. Adds per-tenant staff invoice permission settings (public.tenant_settings):
--      - staff_can_adjust_invoice (default true):  allow staff discount / service fee
--      - staff_can_round_invoice  (default true):  allow staff rounding to nearest 5
-- 2. Snapshots final segment play_mode & hourly_rate on public.invoices so
--    historical invoice breakdowns remain 100% accurate even after device rate changes.
--
-- PURELY ADDITIVE & IDEMPOTENT (safe to re-run).
-- ============================================================================

BEGIN;

-- ─── 1. public.tenant_settings ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.tenant_settings (
  id                       uuid PRIMARY KEY,
  tenant_id                uuid NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  staff_can_adjust_invoice boolean NOT NULL DEFAULT true,
  staff_can_round_invoice  boolean NOT NULL DEFAULT true,
  updated_by               uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.tenant_settings
  ALTER COLUMN staff_can_adjust_invoice SET DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_tenant_settings_tenant
  ON public.tenant_settings(tenant_id);

DROP TRIGGER IF EXISTS trg_tenant_settings_updated_at ON public.tenant_settings;
CREATE TRIGGER trg_tenant_settings_updated_at
  BEFORE UPDATE ON public.tenant_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant read own settings" ON public.tenant_settings;
CREATE POLICY "tenant read own settings"
  ON public.tenant_settings FOR SELECT TO authenticated
  USING ( tenant_id = public.current_tenant_id() );

DROP POLICY IF EXISTS "tenant manage own settings" ON public.tenant_settings;
CREATE POLICY "tenant manage own settings"
  ON public.tenant_settings FOR ALL TO authenticated
  USING ( tenant_id = public.current_tenant_id() )
  WITH CHECK ( tenant_id = public.current_tenant_id() );

-- ─── 2. Snapshot final segment play_mode & hourly_rate on public.invoices ───
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS final_play_mode text
    CHECK (final_play_mode IS NULL OR final_play_mode IN ('single', 'multiplayer'));

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS final_hourly_rate numeric(10, 2);

COMMIT;
