-- ============================================================================
-- CCMS — 021_self_service_signup_trial_and_admin.sql
-- Adds self-service signup OTP verification, tenant_licenses, license history,
-- trial_usage_registry, activity_logs, tenant_admin_notes, system_settings,
-- additive columns on tenants/users, strict RLS policies, grandfathered
-- backfill for existing tenants, and atomic verified-signup RPC.
--
-- PURELY ADDITIVE & IDEMPOTENT (safe to re-run).
-- Preserves existing public.tenants status/plan/expires_at values identically
-- so all v1.5.0 desktop & APK clients continue operating with zero disruption.
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ─── 0. Helper: Email Normalization for Trial Abuse Detection ────────────────
-- Strips whitespace, lowercases, removes +aliases, and strips Gmail dots
-- (canonicalizing googlemail.com -> gmail.com).
CREATE OR REPLACE FUNCTION public.normalize_email_for_trial(p_email text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_clean  text;
  v_local  text;
  v_domain text;
  v_at_pos integer;
BEGIN
  IF p_email IS NULL THEN
    RETURN NULL;
  END IF;

  v_clean := lower(trim(p_email));
  v_at_pos := position('@' IN v_clean);
  IF v_at_pos <= 1 THEN
    RETURN v_clean;
  END IF;

  v_local  := substring(v_clean FROM 1 FOR v_at_pos - 1);
  v_domain := substring(v_clean FROM v_at_pos + 1);

  IF v_domain = 'googlemail.com' THEN
    v_domain := 'gmail.com';
  END IF;

  -- Strip +alias suffix (e.g. user+test@gmail.com -> user@gmail.com)
  v_local := split_part(v_local, '+', 1);

  -- Strip dots in Gmail local part (e.g. j.o.h.n@gmail.com -> john@gmail.com)
  IF v_domain = 'gmail.com' THEN
    v_local := replace(v_local, '.', '');
  END IF;

  RETURN v_local || '@' || v_domain;
END;
$$;

-- ─── 1. Additive Columns on public.tenants & public.users ───────────────────
-- Never alters existing status, plan, or expires_at values of pre-existing rows.

ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'monthly_full';
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS owner_user_id uuid REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS phone_normalized text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS signup_source text NOT NULL DEFAULT 'manual';
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS is_grandfathered boolean NOT NULL DEFAULT false;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS last_sync_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS last_app_version text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS first_session_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS first_invoice_at timestamptz;

-- Expand tenants.status CHECK constraint safely to include 'expired' and 'blocked'
-- while preserving legacy 'suspended', 'active', and 'trial'.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'tenants'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.tenants DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_status_check
  CHECK (status IN ('active', 'suspended', 'trial', 'expired', 'blocked'));

CREATE INDEX IF NOT EXISTS idx_tenants_phone_normalized ON public.tenants(phone_normalized);
CREATE INDEX IF NOT EXISTS idx_tenants_created_at       ON public.tenants(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tenants_status           ON public.tenants(status);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

-- ─── 2. public.tenant_licenses (Authoritative License Table) ────────────────
CREATE TABLE IF NOT EXISTS public.tenant_licenses (
  tenant_id        uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  status           text NOT NULL DEFAULT 'trial'
                     CHECK (status IN ('trial', 'active', 'expired', 'blocked')),
  trial_started_at timestamptz,
  trial_ends_at    timestamptz,
  plan             text NOT NULL DEFAULT 'trial',
  plan_started_at  timestamptz,
  plan_ends_at     timestamptz,
  is_grandfathered boolean NOT NULL DEFAULT false,
  activated_by     text,
  blocked_reason   text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_licenses_status     ON public.tenant_licenses(status);
CREATE INDEX IF NOT EXISTS idx_tenant_licenses_trial_ends ON public.tenant_licenses(trial_ends_at);
CREATE INDEX IF NOT EXISTS idx_tenant_licenses_plan_ends  ON public.tenant_licenses(plan_ends_at);

DROP TRIGGER IF EXISTS trg_tenant_licenses_updated_at ON public.tenant_licenses;
CREATE TRIGGER trg_tenant_licenses_updated_at
  BEFORE UPDATE ON public.tenant_licenses
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.tenant_licenses ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant read own license" ON public.tenant_licenses;
CREATE POLICY "tenant read own license"
  ON public.tenant_licenses FOR SELECT TO authenticated
  USING ( tenant_id = public.current_tenant_id() );

-- ─── 3. public.tenant_license_history (License Audit Trail) ─────────────────
CREATE TABLE IF NOT EXISTS public.tenant_license_history (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  action           text NOT NULL,
  previous_status  text,
  new_status       text,
  previous_plan    text,
  new_plan         text,
  previous_ends_at timestamptz,
  new_ends_at      timestamptz,
  actor            text NOT NULL DEFAULT 'system',
  note             text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_license_history_tenant
  ON public.tenant_license_history(tenant_id, created_at DESC);

ALTER TABLE public.tenant_license_history ENABLE ROW LEVEL SECURITY;
-- Service role only: zero policies for anon/authenticated.

-- ─── 4. public.trial_usage_registry (Persistent Trial Abuse Registry) ───────
CREATE TABLE IF NOT EXISTS public.trial_usage_registry (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_normalized   text,
  phone_normalized   text,
  device_fingerprint text,
  first_tenant_id    uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_trial_registry_email
  ON public.trial_usage_registry(email_normalized)
  WHERE email_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_trial_registry_phone
  ON public.trial_usage_registry(phone_normalized)
  WHERE phone_normalized IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_trial_registry_device
  ON public.trial_usage_registry(device_fingerprint)
  WHERE device_fingerprint IS NOT NULL;

ALTER TABLE public.trial_usage_registry ENABLE ROW LEVEL SECURITY;
-- Service role only: zero policies for anon/authenticated.

-- ─── 5. public.signup_verifications (OTP Verification for New Signups) ──────
-- Never stores plain OTP codes; code_hash holds HMAC-SHA256 digest only.
CREATE TABLE IF NOT EXISTS public.signup_verifications (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email              text NOT NULL,
  email_normalized   text NOT NULL,
  full_name          text NOT NULL,
  cafe_name          text NOT NULL,
  phone              text NOT NULL,
  phone_normalized   text NOT NULL,
  device_fingerprint text,
  code_hash          text NOT NULL,
  expires_at         timestamptz NOT NULL,
  attempts           integer NOT NULL DEFAULT 0,
  send_count_hour    integer NOT NULL DEFAULT 1,
  send_window_start  timestamptz NOT NULL DEFAULT now(),
  last_sent_at       timestamptz NOT NULL DEFAULT now(),
  verified_at        timestamptz,
  signup_ip          text,
  app_version        text,
  device_info        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_signup_verifications_email_norm
  ON public.signup_verifications(email_normalized);
CREATE INDEX IF NOT EXISTS idx_signup_verifications_user_id
  ON public.signup_verifications(user_id);
CREATE INDEX IF NOT EXISTS idx_signup_verifications_created_at
  ON public.signup_verifications(created_at);

DROP TRIGGER IF EXISTS trg_signup_verifications_updated_at ON public.signup_verifications;
CREATE TRIGGER trg_signup_verifications_updated_at
  BEFORE UPDATE ON public.signup_verifications
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.signup_verifications ENABLE ROW LEVEL SECURITY;
-- Service role only: zero policies for anon/authenticated.

-- ─── 6. public.activity_logs (Audit & Telemetry Events) ─────────────────────
CREATE TABLE IF NOT EXISTS public.activity_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid REFERENCES public.tenants(id) ON DELETE SET NULL,
  user_id     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  event_type  text NOT NULL,
  metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip          text,
  app_version text,
  device_info text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_activity_logs_tenant_time
  ON public.activity_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_event_time
  ON public.activity_logs(event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created_at
  ON public.activity_logs(created_at DESC);

ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

-- Tenants may ONLY insert events for their own tenant_id.
-- No SELECT/UPDATE/DELETE policies for authenticated/anon; Super Admin reads via backend service_role.
DROP POLICY IF EXISTS "tenant insert own activity_logs" ON public.activity_logs;
CREATE POLICY "tenant insert own activity_logs"
  ON public.activity_logs FOR INSERT TO authenticated
  WITH CHECK ( tenant_id IS NOT NULL AND tenant_id = public.current_tenant_id() );

-- ─── 7. public.tenant_admin_notes (Super Admin Internal Notes) ──────────────
CREATE TABLE IF NOT EXISTS public.tenant_admin_notes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  note       text NOT NULL CHECK (char_length(trim(note)) BETWEEN 1 AND 2000),
  created_by text NOT NULL DEFAULT 'super_admin',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tenant_admin_notes_tenant
  ON public.tenant_admin_notes(tenant_id, created_at DESC);

ALTER TABLE public.tenant_admin_notes ENABLE ROW LEVEL SECURITY;
-- Service role only: zero policies for anon/authenticated.

-- ─── 8. public.system_settings (Dynamic Pricing, WhatsApp, Licensing Config) ─
CREATE TABLE IF NOT EXISTS public.system_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  is_public  boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_system_settings_updated_at ON public.system_settings;
CREATE TRIGGER trg_system_settings_updated_at
  BEFORE UPDATE ON public.system_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.system_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "public read public system_settings" ON public.system_settings;
CREATE POLICY "public read public system_settings"
  ON public.system_settings FOR SELECT TO anon, authenticated
  USING ( is_public = true );

-- Seed default settings idempotently (ON CONFLICT DO NOTHING preserves admin edits on re-run)
INSERT INTO public.system_settings (key, value, is_public)
VALUES (
  'licensing_config',
  '{
    "trial_days": 2,
    "max_offline_days": 14,
    "max_offline_days_permanent": 30,
    "max_offline_days_grandfathered": 30,
    "clock_rollback_tolerance_minutes": 5,
    "block_duplicate_device_trial": true,
    "block_duplicate_phone_trial": false
  }'::jsonb,
  false
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.system_settings (key, value, is_public)
VALUES (
  'commercial_config',
  '{
    "currency": "EGP",
    "currency_ar": "ج.م",
    "trial_days": 2,
    "whatsapp_numbers": [
      {
        "label": "المبيعات والدعم 1",
        "label_en": "Sales & Support 1",
        "phone": "01032778056",
        "wa": "201032778056"
      },
      {
        "label": "المبيعات والدعم 2",
        "label_en": "Sales & Support 2",
        "phone": "01098213323",
        "wa": "201098213323"
      }
    ],
    "plans": [
      {
        "id": "monthly",
        "name_ar": "الباقة الشهرية",
        "name_en": "Monthly Plan",
        "price": 299,
        "duration_days": 30,
        "is_popular": true,
        "is_best_value": false,
        "is_permanent": false
      },
      {
        "id": "quarterly",
        "name_ar": "باقة 3 شهور",
        "name_en": "3 Months Plan",
        "price": 799,
        "duration_days": 90,
        "is_popular": false,
        "is_best_value": false,
        "is_permanent": false
      },
      {
        "id": "yearly",
        "name_ar": "الباقة السنوية",
        "name_en": "Yearly Plan",
        "price": 2299,
        "duration_days": 365,
        "is_popular": false,
        "is_best_value": true,
        "is_permanent": false
      },
      {
        "id": "permanent",
        "name_ar": "ترخيص دائم",
        "name_en": "Permanent License",
        "price": 4500,
        "duration_days": null,
        "is_popular": false,
        "is_best_value": false,
        "is_permanent": true
      }
    ]
  }'::jsonb,
  true
)
ON CONFLICT (key) DO NOTHING;

INSERT INTO public.system_settings (key, value, is_public)
VALUES (
  'disposable_email_domains',
  '[
    "10minutemail.com", "10minutemail.net", "20minutemail.com", "33mail.com",
    "anonbox.net", "binkmail.com", "burnermail.io", "crazymailing.com",
    "discard.email", "discardmail.com", "dispostable.com", "dropmail.me",
    "emailondeck.com", "fakeinbox.com", "filzmail.com", "getairmail.com",
    "getnada.com", "grr.la", "guerrillamail.biz", "guerrillamail.com",
    "guerrillamail.de", "guerrillamail.net", "guerrillamail.org", "guerrillamailblock.com",
    "harakirimail.com", "inboxbear.com", "jetable.org", "mail7.io",
    "mailcatch.com", "maildrop.cc", "mailinator.com", "mailnesia.com",
    "mailsac.com", "mintemail.com", "moakt.com", "moakt.ws",
    "mohmal.com", "mytemp.email", "sharklasers.com", "spam4.me",
    "spamgourmet.com", "temp-mail.io", "temp-mail.org", "tempail.com",
    "tempinbox.com", "tempmail.com", "tempmail.net", "tempr.email",
    "throwawaymail.com", "tmail.ws", "tmpmail.net", "tmpmail.org",
    "trashmail.com", "trashmail.de", "trashmail.net", "yopmail.com",
    "yopmail.fr", "yopmail.net"
  ]'::jsonb,
  false
)
ON CONFLICT (key) DO NOTHING;

-- ─── 9. Grandfather & Backfill Existing Tenants (Zero Effective Change) ─────
-- Runs BEFORE attaching the mirror trigger so existing tenants.status / plan /
-- expires_at rows remain 100% untouched.

-- 9a. Populate tenant_licenses for every existing tenant without changing its effective status or expiry
INSERT INTO public.tenant_licenses (
  tenant_id,
  status,
  trial_started_at,
  trial_ends_at,
  plan,
  plan_started_at,
  plan_ends_at,
  is_grandfathered,
  activated_by,
  blocked_reason,
  created_at,
  updated_at
)
SELECT
  t.id,
  CASE
    WHEN t.status = 'active'    THEN 'active'
    WHEN t.status = 'trial'     THEN 'trial'
    WHEN t.status = 'expired'   THEN 'expired'
    ELSE 'blocked' -- existing 'suspended' (or 'blocked') stays 'blocked'
  END AS status,
  CASE WHEN t.status = 'trial' THEN t.created_at ELSE NULL END AS trial_started_at,
  CASE WHEN t.status = 'trial' THEN t.expires_at ELSE NULL END AS trial_ends_at,
  COALESCE(NULLIF(trim(t.plan), ''), CASE WHEN t.status = 'trial' THEN 'trial' ELSE 'grandfathered' END) AS plan,
  CASE WHEN t.status = 'active' THEN t.created_at ELSE NULL END AS plan_started_at,
  CASE WHEN t.status <> 'trial' THEN t.expires_at ELSE NULL END AS plan_ends_at,
  (t.status = 'active') AS is_grandfathered,
  CASE WHEN t.status = 'active' THEN 'migration_021_grandfather' ELSE NULL END AS activated_by,
  CASE WHEN t.status = 'suspended' THEN 'Migrated from suspended status' ELSE NULL END AS blocked_reason,
  t.created_at,
  COALESCE(t.updated_at, t.created_at)
FROM public.tenants t
ON CONFLICT (tenant_id) DO NOTHING;

-- 9b. Mark grandfathered flag & backfill owner_user_id on existing tenants
UPDATE public.tenants t
SET is_grandfathered = true
FROM public.tenant_licenses tl
WHERE tl.tenant_id = t.id
  AND tl.is_grandfathered = true
  AND t.is_grandfathered = false;

UPDATE public.tenants t
SET owner_user_id = u.id
FROM (
  SELECT DISTINCT ON (tenant_id) tenant_id, id
  FROM public.users
  WHERE tenant_id IS NOT NULL
  ORDER BY tenant_id, (CASE WHEN role = 'admin' THEN 0 ELSE 1 END), created_at ASC
) u
WHERE t.id = u.tenant_id
  AND t.owner_user_id IS NULL;

-- 9c. Record initial baseline history entries once (idempotent)
INSERT INTO public.tenant_license_history (
  tenant_id, action, previous_status, new_status, previous_plan, new_plan,
  previous_ends_at, new_ends_at, actor, note
)
SELECT
  tl.tenant_id,
  CASE WHEN tl.is_grandfathered THEN 'grandfathered' ELSE 'migrated_baseline' END,
  NULL,
  tl.status,
  NULL,
  tl.plan,
  NULL,
  COALESCE(tl.plan_ends_at, tl.trial_ends_at),
  'migration_021',
  CASE
    WHEN tl.is_grandfathered THEN 'Existing active tenant grandfathered by migration 021'
    WHEN tl.status = 'blocked' THEN 'Existing suspended tenant migrated as blocked'
    ELSE 'Existing tenant license migrated by migration 021'
  END
FROM public.tenant_licenses tl
WHERE NOT EXISTS (
  SELECT 1 FROM public.tenant_license_history h WHERE h.tenant_id = tl.tenant_id
);

-- 9d. Seed trial_usage_registry with existing tenant owner emails (idempotent)
INSERT INTO public.trial_usage_registry (email_normalized, phone_normalized, first_tenant_id)
SELECT
  public.normalize_email_for_trial(t.owner_email),
  t.phone_normalized,
  t.id
FROM public.tenants t
WHERE t.owner_email IS NOT NULL
ON CONFLICT (email_normalized) WHERE email_normalized IS NOT NULL DO NOTHING;

-- ─── 10. Mirror Trigger: tenant_licenses -> public.tenants (v1.5.0 Compat) ──
-- Keeps public.tenants.status / plan / expires_at synced on future license
-- updates so v1.5.0 desktop clients continue working without forced updates.
CREATE OR REPLACE FUNCTION public.sync_tenant_license_to_tenants()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_legacy_status text;
  v_effective_exp timestamptz;
BEGIN
  v_legacy_status := CASE NEW.status
    WHEN 'active'  THEN 'active'
    WHEN 'trial'   THEN 'trial'
    WHEN 'blocked' THEN 'suspended' -- v1.5.0 clients recognize 'suspended' as locked
    WHEN 'expired' THEN 'expired'
    ELSE 'suspended'
  END;

  IF NEW.status = 'trial' THEN
    v_effective_exp := NEW.trial_ends_at;
  ELSIF NEW.status = 'active' THEN
    v_effective_exp := NEW.plan_ends_at;
  ELSIF NEW.status = 'expired' THEN
    v_effective_exp := COALESCE(NEW.plan_ends_at, NEW.trial_ends_at, now() - interval '1 second');
  ELSE
    v_effective_exp := COALESCE(NEW.plan_ends_at, NEW.trial_ends_at);
  END IF;

  UPDATE public.tenants
  SET
    status           = v_legacy_status,
    plan             = NEW.plan,
    expires_at       = v_effective_exp,
    is_grandfathered = NEW.is_grandfathered,
    updated_at       = now()
  WHERE id = NEW.tenant_id
    AND (
      status IS DISTINCT FROM v_legacy_status
      OR plan IS DISTINCT FROM NEW.plan
      OR expires_at IS DISTINCT FROM v_effective_exp
      OR is_grandfathered IS DISTINCT FROM NEW.is_grandfathered
    );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_license_to_tenants ON public.tenant_licenses;
CREATE TRIGGER trg_sync_license_to_tenants
  AFTER UPDATE ON public.tenant_licenses
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_tenant_license_to_tenants();

-- ─── 11. Atomic Verified-Signup RPC (service_role only) ─────────────────────
-- Called ONLY after successful OTP verification. Creates tenant, license,
-- owner admin profile, trial registry entry, history, and activity logs in a
-- single PostgreSQL transaction (no half-created tenants).
CREATE OR REPLACE FUNCTION public.complete_verified_signup_atomic(
  p_user_id                uuid,
  p_email                  text,
  p_email_normalized       text,
  p_full_name              text,
  p_cafe_name              text,
  p_phone                  text,
  p_phone_normalized       text,
  p_device_fingerprint     text DEFAULT NULL,
  p_trial_days             integer DEFAULT 2,
  p_block_duplicate_device boolean DEFAULT true,
  p_block_duplicate_phone  boolean DEFAULT false,
  p_ip                     text DEFAULT NULL,
  p_app_version            text DEFAULT NULL,
  p_device_info            text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_tenant_id uuid;
  v_existing_license   public.tenant_licenses%ROWTYPE;
  v_tenant_id          uuid;
  v_email_dup          boolean := false;
  v_phone_dup          boolean := false;
  v_device_dup         boolean := false;
  v_signals            text[]  := ARRAY[]::text[];
  v_trial_blocked      boolean := false;
  v_status             text;
  v_trial_start        timestamptz;
  v_trial_end          timestamptz;
  v_clean_device       text;
  v_trial_days_safe    integer;
BEGIN
  -- Security guard: only callable via backend service_role (auth.uid() IS NULL)
  IF auth.uid() IS NOT NULL THEN
    RAISE EXCEPTION 'Forbidden: complete_verified_signup_atomic is restricted to service_role';
  END IF;

  -- Idempotency check: if user already owns a tenant, return it cleanly
  SELECT tenant_id INTO v_existing_tenant_id
  FROM public.users
  WHERE id = p_user_id AND tenant_id IS NOT NULL;

  IF v_existing_tenant_id IS NOT NULL THEN
    SELECT * INTO v_existing_license
    FROM public.tenant_licenses
    WHERE tenant_id = v_existing_tenant_id;

    RETURN jsonb_build_object(
      'tenant_id', v_existing_tenant_id,
      'status', COALESCE(v_existing_license.status, 'trial'),
      'plan', COALESCE(v_existing_license.plan, 'trial'),
      'trial_started_at', v_existing_license.trial_started_at,
      'trial_ends_at', v_existing_license.trial_ends_at,
      'plan_ends_at', v_existing_license.plan_ends_at,
      'trial_blocked', (COALESCE(v_existing_license.status, 'trial') = 'expired'),
      'duplicate_signals', '[]'::jsonb,
      'already_completed', true
    );
  END IF;

  v_clean_device := NULLIF(trim(COALESCE(p_device_fingerprint, '')), '');
  v_trial_days_safe := GREATEST(1, LEAST(COALESCE(p_trial_days, 2), 90));

  -- 1. Check duplicate trial signals
  SELECT EXISTS (
    SELECT 1 FROM public.trial_usage_registry
    WHERE email_normalized = p_email_normalized
  ) INTO v_email_dup;

  SELECT EXISTS (
    SELECT 1 FROM public.trial_usage_registry
    WHERE phone_normalized = p_phone_normalized
  ) OR EXISTS (
    SELECT 1 FROM public.tenants
    WHERE phone_normalized = p_phone_normalized
  ) INTO v_phone_dup;

  IF v_clean_device IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.trial_usage_registry
      WHERE device_fingerprint = v_clean_device
    ) INTO v_device_dup;
  END IF;

  IF v_email_dup  THEN v_signals := array_append(v_signals, 'email'); END IF;
  IF v_phone_dup  THEN v_signals := array_append(v_signals, 'phone'); END IF;
  IF v_device_dup THEN v_signals := array_append(v_signals, 'device'); END IF;

  -- Email duplicate always blocks free trial; device duplicate blocks when setting enabled (default ON);
  -- phone duplicate is a soft signal by default (configurable via p_block_duplicate_phone).
  v_trial_blocked := v_email_dup
    OR (v_device_dup AND COALESCE(p_block_duplicate_device, true))
    OR (v_phone_dup  AND COALESCE(p_block_duplicate_phone, false));

  IF v_trial_blocked THEN
    v_status      := 'expired';
    v_trial_start := NULL;
    v_trial_end   := NULL;
  ELSE
    v_status      := 'trial';
    v_trial_start := now();
    v_trial_end   := now() + make_interval(days => v_trial_days_safe);
  END IF;

  -- 2. Create tenant
  INSERT INTO public.tenants (
    name,
    owner_email,
    status,
    plan,
    expires_at,
    phone,
    phone_normalized,
    signup_source,
    is_grandfathered,
    last_login_at,
    last_seen_at,
    last_app_version
  )
  VALUES (
    trim(p_cafe_name),
    lower(trim(p_email)),
    v_status,
    'trial',
    COALESCE(v_trial_end, now() - interval '1 second'),
    trim(p_phone),
    p_phone_normalized,
    'self_service',
    false,
    now(),
    now(),
    p_app_version
  )
  RETURNING id INTO v_tenant_id;

  -- 3. Upsert owner admin user in public.users
  INSERT INTO public.users (id, email, full_name, role, tenant_id, phone, last_login_at)
  VALUES (
    p_user_id,
    lower(trim(p_email)),
    trim(p_full_name),
    'admin',
    v_tenant_id,
    trim(p_phone),
    now()
  )
  ON CONFLICT (id) DO UPDATE SET
    email         = EXCLUDED.email,
    full_name     = EXCLUDED.full_name,
    role          = 'admin',
    tenant_id     = v_tenant_id,
    phone         = EXCLUDED.phone,
    last_login_at = now(),
    updated_at    = now();

  UPDATE public.tenants
  SET owner_user_id = p_user_id
  WHERE id = v_tenant_id;

  -- 4. Create authoritative tenant_licenses record
  INSERT INTO public.tenant_licenses (
    tenant_id,
    status,
    trial_started_at,
    trial_ends_at,
    plan,
    plan_started_at,
    plan_ends_at,
    is_grandfathered
  )
  VALUES (
    v_tenant_id,
    v_status,
    v_trial_start,
    v_trial_end,
    'trial',
    NULL,
    NULL,
    false
  );

  -- 5. Register email/phone/device in trial_usage_registry ONLY after verification
  INSERT INTO public.trial_usage_registry (
    email_normalized, phone_normalized, device_fingerprint, first_tenant_id
  )
  VALUES (
    p_email_normalized, p_phone_normalized, v_clean_device, v_tenant_id
  )
  ON CONFLICT (email_normalized) WHERE email_normalized IS NOT NULL DO NOTHING;

  -- 6. Write license history
  INSERT INTO public.tenant_license_history (
    tenant_id, action, previous_status, new_status, previous_plan, new_plan,
    previous_ends_at, new_ends_at, actor, note
  )
  VALUES (
    v_tenant_id,
    CASE WHEN v_trial_blocked THEN 'trial_blocked_duplicate' ELSE 'trial_started' END,
    NULL,
    v_status,
    NULL,
    'trial',
    NULL,
    v_trial_end,
    'system',
    CASE
      WHEN v_trial_blocked THEN 'Duplicate trial detected: ' || array_to_string(v_signals, ', ')
      WHEN array_length(v_signals, 1) > 0 THEN 'Trial started with soft duplicate signal(s): ' || array_to_string(v_signals, ', ')
      ELSE format('Self-service %s-day trial started', v_trial_days_safe)
    END
  );

  -- 7. Write activity logs (signup, email_verified, trial_started/trial_blocked_duplicate)
  INSERT INTO public.activity_logs (tenant_id, user_id, event_type, metadata, ip, app_version, device_info)
  VALUES
    (
      v_tenant_id, p_user_id, 'signup',
      jsonb_build_object(
        'cafe_name', trim(p_cafe_name),
        'phone_normalized', p_phone_normalized,
        'signup_source', 'self_service'
      ),
      p_ip, p_app_version, p_device_info
    ),
    (
      v_tenant_id, p_user_id, 'email_verified',
      jsonb_build_object('method', 'otp'),
      p_ip, p_app_version, p_device_info
    );

  IF v_trial_blocked THEN
    INSERT INTO public.activity_logs (tenant_id, user_id, event_type, metadata, ip, app_version, device_info)
    VALUES (
      v_tenant_id, p_user_id, 'trial_blocked_duplicate',
      jsonb_build_object(
        'signals', to_jsonb(v_signals),
        'email_duplicate', v_email_dup,
        'phone_duplicate', v_phone_dup,
        'device_duplicate', v_device_dup,
        'blocked', true
      ),
      p_ip, p_app_version, p_device_info
    );
  ELSE
    INSERT INTO public.activity_logs (tenant_id, user_id, event_type, metadata, ip, app_version, device_info)
    VALUES (
      v_tenant_id, p_user_id, 'trial_started',
      jsonb_build_object(
        'trial_days', v_trial_days_safe,
        'trial_ends_at', v_trial_end,
        'soft_signals', to_jsonb(v_signals)
      ),
      p_ip, p_app_version, p_device_info
    );

    -- Log soft duplicate signals (e.g. shared phone or device when device-block toggle is off)
    IF array_length(v_signals, 1) > 0 THEN
      INSERT INTO public.activity_logs (tenant_id, user_id, event_type, metadata, ip, app_version, device_info)
      VALUES (
        v_tenant_id, p_user_id, 'trial_duplicate_signal',
        jsonb_build_object(
          'signals', to_jsonb(v_signals),
          'email_duplicate', v_email_dup,
          'phone_duplicate', v_phone_dup,
          'device_duplicate', v_device_dup,
          'blocked', false
        ),
        p_ip, p_app_version, p_device_info
      );
    END IF;
  END IF;

  -- 8. Mark OTP verification complete
  UPDATE public.signup_verifications
  SET verified_at = now(), updated_at = now()
  WHERE user_id = p_user_id;

  RETURN jsonb_build_object(
    'tenant_id', v_tenant_id,
    'status', v_status,
    'plan', 'trial',
    'trial_started_at', v_trial_start,
    'trial_ends_at', v_trial_end,
    'plan_ends_at', NULL,
    'trial_blocked', v_trial_blocked,
    'duplicate_signals', to_jsonb(v_signals),
    'already_completed', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_verified_signup_atomic(
  uuid, text, text, text, text, text, text, text, integer, boolean, boolean, text, text, text
) FROM PUBLIC, anon, authenticated;

COMMIT;
