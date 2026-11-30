-- ============================================================================
-- CCMS — 021_self_service_signup_trial_and_admin_down.sql
-- Rollback script for migration 021.
-- Safe to run if rolling back before new tenants with 'expired'/'blocked'
-- status exist (maps any 'expired'/'blocked' statuses back to 'suspended'
-- before restoring the original CHECK constraint so rollback never leaves
-- the database stuck).
-- ============================================================================

BEGIN;

-- 1. Drop atomic signup RPC
DROP FUNCTION IF EXISTS public.complete_verified_signup_atomic(
  uuid, text, text, text, text, text, text, text, integer, boolean, boolean, text, text, text
);

-- 2. Drop mirror trigger & function
DROP TRIGGER IF EXISTS trg_sync_license_to_tenants ON public.tenant_licenses;
DROP FUNCTION IF EXISTS public.sync_tenant_license_to_tenants();

-- 3. Drop new tables (in dependency order)
DROP TABLE IF EXISTS public.tenant_admin_notes;
DROP TABLE IF EXISTS public.activity_logs;
DROP TABLE IF EXISTS public.signup_verifications;
DROP TABLE IF EXISTS public.trial_usage_registry;
DROP TABLE IF EXISTS public.tenant_license_history;
DROP TABLE IF EXISTS public.tenant_licenses;
DROP TABLE IF EXISTS public.system_settings;

-- 4. Drop additive columns on public.users
ALTER TABLE public.users DROP COLUMN IF EXISTS last_login_at;
ALTER TABLE public.users DROP COLUMN IF EXISTS phone;

-- 5. Restore original tenants.status constraint safely
UPDATE public.tenants
SET status = 'suspended'
WHERE status IN ('expired', 'blocked');

ALTER TABLE public.tenants DROP CONSTRAINT IF EXISTS tenants_status_check;
ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_status_check
  CHECK (status IN ('active', 'suspended', 'trial'));

-- 6. Drop additive indexes and columns on public.tenants
DROP INDEX IF EXISTS public.idx_tenants_phone_normalized;
DROP INDEX IF EXISTS public.idx_tenants_created_at;
DROP INDEX IF EXISTS public.idx_tenants_status;

ALTER TABLE public.tenants DROP COLUMN IF EXISTS first_invoice_at;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS first_session_at;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS last_app_version;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS last_sync_at;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS last_seen_at;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS last_login_at;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS is_grandfathered;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS signup_source;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS phone_normalized;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS phone;
ALTER TABLE public.tenants DROP COLUMN IF EXISTS owner_user_id;

-- 7. Drop helper function
DROP FUNCTION IF EXISTS public.normalize_email_for_trial(text);

COMMIT;
