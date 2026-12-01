-- ============================================================================
-- CCMS — 021_verify_tenants.sql
-- Before/After verification script for Migration 021.
--
-- HOW TO USE:
--   Step 1 (BEFORE running 021): Run Section A to inspect suspended tenants
--          and capture an exact snapshot of every existing tenant.
--   Step 2: Apply 021_self_service_signup_trial_and_admin.sql.
--   Step 3 (AFTER running 021):  Run Section B. It compares EVERY existing
--          tenant before vs. after and RAISES AN EXCEPTION on any difference.
--   Step 4 (Cleanup):            Run Section C to drop the temporary snapshot.
-- ============================================================================

-- ============================================================================
-- SECTION A — RUN BEFORE MIGRATION 021
-- ============================================================================

-- A1. List all existing 'suspended' tenants (these will remain 'blocked' in tenant_licenses)
SELECT
  id,
  name,
  owner_email,
  status,
  plan,
  expires_at,
  created_at
FROM public.tenants
WHERE status = 'suspended'
ORDER BY created_at DESC;

-- A2. Capture pre-migration snapshot of EVERY tenant
DROP TABLE IF EXISTS public._migration_021_pre_snapshot;
CREATE TABLE public._migration_021_pre_snapshot AS
SELECT
  id,
  name,
  owner_email,
  status,
  plan,
  expires_at,
  created_at
FROM public.tenants;

SELECT
  count(*) AS total_tenants_snapshotted,
  count(*) FILTER (WHERE status = 'active')    AS active_count,
  count(*) FILTER (WHERE status = 'trial')     AS trial_count,
  count(*) FILTER (WHERE status = 'suspended') AS suspended_count
FROM public._migration_021_pre_snapshot;


-- ============================================================================
-- SECTION B — RUN AFTER MIGRATION 021 (FAILS LOUDLY ON ANY DIFFERENCE)
-- ============================================================================
/*
DO $$
DECLARE
  v_pre_count        integer;
  v_post_tenants     integer;
  v_post_licenses    integer;
  v_tenant_diffs     integer;
  v_license_diffs    integer;
  v_gf_diffs         integer;
  v_diff_sample      text;
BEGIN
  IF to_regclass('public._migration_021_pre_snapshot') IS NULL THEN
    RAISE EXCEPTION 'VERIFICATION ABORTED: Run Section A before applying migration 021.';
  END IF;

  SELECT count(*) INTO v_pre_count FROM public._migration_021_pre_snapshot;
  SELECT count(*) INTO v_post_tenants FROM public.tenants t
    JOIN public._migration_021_pre_snapshot pre ON pre.id = t.id;
  SELECT count(*) INTO v_post_licenses FROM public.tenant_licenses tl
    JOIN public._migration_021_pre_snapshot pre ON pre.id = tl.tenant_id;

  IF v_pre_count <> v_post_tenants THEN
    RAISE EXCEPTION 'VERIFICATION FAILED: Missing tenant rows! pre=%, post=%', v_pre_count, v_post_tenants;
  END IF;

  IF v_pre_count <> v_post_licenses THEN
    RAISE EXCEPTION 'VERIFICATION FAILED: Missing tenant_licenses rows! pre=%, post_licenses=%', v_pre_count, v_post_licenses;
  END IF;

  -- Check 1: public.tenants status, plan, expires_at must be 100% IDENTICAL to before
  SELECT count(*), string_agg(
    format('[%s: status %s->%s, plan %s->%s, exp %s->%s]',
      pre.id, pre.status, t.status, pre.plan, t.plan, pre.expires_at, t.expires_at),
    '; '
  )
  INTO v_tenant_diffs, v_diff_sample
  FROM public._migration_021_pre_snapshot pre
  JOIN public.tenants t ON t.id = pre.id
  WHERE t.status     IS DISTINCT FROM pre.status
     OR t.plan       IS DISTINCT FROM pre.plan
     OR t.expires_at IS DISTINCT FROM pre.expires_at;

  IF v_tenant_diffs > 0 THEN
    RAISE EXCEPTION 'VERIFICATION FAILED: % existing public.tenants row(s) changed: %', v_tenant_diffs, v_diff_sample;
  END IF;

  -- Check 2: public.tenant_licenses effective status & effective expiry must match identically
  SELECT count(*), string_agg(
    format('[%s: pre=%s/%s vs lic=%s/%s]',
      pre.id, pre.status, pre.expires_at, tl.status, COALESCE(tl.plan_ends_at, tl.trial_ends_at)),
    '; '
  )
  INTO v_license_diffs, v_diff_sample
  FROM public._migration_021_pre_snapshot pre
  JOIN public.tenant_licenses tl ON tl.tenant_id = pre.id
  WHERE tl.status IS DISTINCT FROM (
          CASE pre.status
            WHEN 'active'    THEN 'active'
            WHEN 'trial'     THEN 'trial'
            WHEN 'suspended' THEN 'blocked'
            ELSE pre.status
          END
        )
     OR COALESCE(tl.plan_ends_at, tl.trial_ends_at) IS DISTINCT FROM pre.expires_at;

  IF v_license_diffs > 0 THEN
    RAISE EXCEPTION 'VERIFICATION FAILED: % tenant_licenses row(s) have mismatched effective status/expiry: %', v_license_diffs, v_diff_sample;
  END IF;

  -- Check 3: Every previously active tenant must be marked is_grandfathered = true
  SELECT count(*)
  INTO v_gf_diffs
  FROM public._migration_021_pre_snapshot pre
  JOIN public.tenant_licenses tl ON tl.tenant_id = pre.id
  WHERE pre.status = 'active' AND tl.is_grandfathered IS NOT TRUE;

  IF v_gf_diffs > 0 THEN
    RAISE EXCEPTION 'VERIFICATION FAILED: % previously active tenant(s) were NOT marked grandfathered!', v_gf_diffs;
  END IF;

  RAISE NOTICE 'VERIFICATION PASSED: All % existing tenant(s) have 100%% identical effective status and expiry before & after migration 021.', v_pre_count;
END $$;
*/

-- ============================================================================
-- SECTION C — CLEANUP (RUN ONLY AFTER SECTION B PASSES)
-- ============================================================================
-- DROP TABLE IF EXISTS public._migration_021_pre_snapshot;
