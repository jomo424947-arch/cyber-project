-- ============================================================================
-- CCMS — 019_security_and_rls_hardening.sql
-- Comprehensive PostgreSQL RLS, Trigger, and RPC security hardening.
-- Safe to run idempotently on existing Supabase projects.
-- ============================================================================

-- ─── 1. tenants: Ensure plan/expires_at columns & strict tenant isolation ────
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'monthly_full';
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "tenant owner access" ON public.tenants;
DROP POLICY IF EXISTS "tenant read own"     ON public.tenants;

CREATE POLICY "tenant read own"
  ON public.tenants FOR SELECT TO authenticated
  USING ( id = public.current_tenant_id() );

-- ─── 2. users: Prevent self-privilege escalation & cross-tenant moves ───────
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users update self or admin updates all" ON public.users;
DROP POLICY IF EXISTS "users update same tenant"               ON public.users;

CREATE POLICY "users update same tenant"
  ON public.users FOR UPDATE TO authenticated
  USING (
    auth.uid() = id
    OR (
      public.is_admin()
      AND tenant_id = public.current_tenant_id()
    )
  )
  WITH CHECK (
    (
      auth.uid() = id
      AND tenant_id IS NOT DISTINCT FROM public.current_tenant_id()
    )
    OR (
      public.is_admin()
      AND tenant_id = public.current_tenant_id()
    )
  );

-- Column-level guard trigger: blocks authenticated users from altering tenant_id
-- or escalating role; allows service_role (auth.uid() IS NULL) full control.
CREATE OR REPLACE FUNCTION public.prevent_user_privilege_escalation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
      RAISE EXCEPTION 'Forbidden: cannot modify tenant_id';
    END IF;
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      IF NOT public.is_admin() OR OLD.tenant_id IS DISTINCT FROM public.current_tenant_id() THEN
        RAISE EXCEPTION 'Forbidden: only tenant admins can change user roles';
      END IF;
      IF auth.uid() = OLD.id THEN
        RAISE EXCEPTION 'Forbidden: cannot change your own role';
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_users_prevent_privilege_escalation ON public.users;
CREATE TRIGGER trg_users_prevent_privilege_escalation
  BEFORE UPDATE ON public.users
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_user_privilege_escalation();

-- Hardened handle_new_user(): never trust client-supplied raw_user_meta_data->>'role'
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.users (id, email, full_name, role)
  VALUES (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)),
    'staff'
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN new;
END;
$$;

-- ─── 3. cafe_tables: Enforce tenant_id isolation ────────────────────────────
DO $$
BEGIN
  IF to_regclass('public.cafe_tables') IS NOT NULL THEN
    ALTER TABLE public.cafe_tables ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "staff read cafe_tables"  ON public.cafe_tables;
    DROP POLICY IF EXISTS "admin write cafe_tables" ON public.cafe_tables;

    CREATE POLICY "staff read cafe_tables"
      ON public.cafe_tables FOR SELECT TO authenticated
      USING ( public.is_staff() AND tenant_id = public.current_tenant_id() );

    CREATE POLICY "admin write cafe_tables"
      ON public.cafe_tables FOR ALL TO authenticated
      USING ( public.is_admin() AND tenant_id = public.current_tenant_id() )
      WITH CHECK ( public.is_admin() AND tenant_id = public.current_tenant_id() );
  END IF;
END $$;

-- ─── 4. monthly_closings: Enforce admin-only + tenant_id isolation ──────────
DO $$
BEGIN
  IF to_regclass('public.monthly_closings') IS NOT NULL THEN
    ALTER TABLE public.monthly_closings ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "staff read monthly_closings"  ON public.monthly_closings;
    DROP POLICY IF EXISTS "admin read monthly_closings"  ON public.monthly_closings;
    DROP POLICY IF EXISTS "admin write monthly_closings" ON public.monthly_closings;

    CREATE POLICY "admin read monthly_closings"
      ON public.monthly_closings FOR SELECT TO authenticated
      USING ( public.is_admin() AND tenant_id = public.current_tenant_id() );

    CREATE POLICY "admin write monthly_closings"
      ON public.monthly_closings FOR ALL TO authenticated
      USING ( public.is_admin() AND tenant_id = public.current_tenant_id() )
      WITH CHECK ( public.is_admin() AND tenant_id = public.current_tenant_id() );
  END IF;
END $$;

-- ─── 5. product_stock_logs: Make audit log append-only for staff ────────────
DO $$
BEGIN
  IF to_regclass('public.product_stock_logs') IS NOT NULL THEN
    DROP POLICY IF EXISTS "staff write stock logs"  ON public.product_stock_logs;
    DROP POLICY IF EXISTS "staff insert stock logs" ON public.product_stock_logs;

    CREATE POLICY "staff insert stock logs"
      ON public.product_stock_logs FOR INSERT TO authenticated
      WITH CHECK ( public.is_staff() AND tenant_id = public.current_tenant_id() );
  END IF;
END $$;

-- ─── 6. customers: Scope username uniqueness per tenant ─────────────────────
ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_username_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_tenant_username
  ON public.customers(tenant_id, username);

-- ─── 7. Atomic Stock & Shift RPCs: Enforce tenant check & sign bounds ───────
-- Note: (auth.uid() IS NULL) preserves backend service_role calls seamlessly
-- while blocking cross-tenant / unauthorized direct calls from authenticated JWTs.

CREATE OR REPLACE FUNCTION public.decrement_product_stock(
  p_product_id uuid,
  p_tenant_id uuid,
  p_qty integer
)
RETURNS SETOF public.products
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.products
  SET stock = stock - p_qty
  WHERE id = p_product_id
    AND tenant_id = p_tenant_id
    AND p_qty > 0
    AND stock >= p_qty
    AND (
      auth.uid() IS NULL
      OR (public.is_staff() AND p_tenant_id = public.current_tenant_id())
    )
  RETURNING *;
$$;

CREATE OR REPLACE FUNCTION public.adjust_product_stock(
  p_product_id uuid,
  p_tenant_id uuid,
  p_delta integer
)
RETURNS SETOF public.products
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.products
  SET stock = stock + p_delta
  WHERE id = p_product_id
    AND tenant_id = p_tenant_id
    AND stock + p_delta >= 0
    AND (
      auth.uid() IS NULL
      OR (public.is_admin() AND p_tenant_id = public.current_tenant_id())
    )
  RETURNING *;
$$;

CREATE OR REPLACE FUNCTION public.increment_shift_revenue(
  p_shift_id uuid,
  p_amount numeric,
  p_tenant_id uuid DEFAULT NULL
)
RETURNS SETOF public.shifts
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.shifts
  SET total_revenue = greatest(0, round((coalesce(total_revenue, 0) + p_amount)::numeric, 2))
  WHERE id = p_shift_id
    AND (
      (auth.uid() IS NULL AND (p_tenant_id IS NULL OR tenant_id = p_tenant_id))
      OR (public.is_staff() AND tenant_id = public.current_tenant_id() AND (p_tenant_id IS NULL OR p_tenant_id = public.current_tenant_id()))
    )
  RETURNING *;
$$;

CREATE OR REPLACE FUNCTION public.increment_shift_expenses(
  p_shift_id uuid,
  p_amount numeric,
  p_tenant_id uuid DEFAULT NULL
)
RETURNS SETOF public.shifts
LANGUAGE sql
SET search_path = public
AS $$
  UPDATE public.shifts
  SET total_expenses = greatest(0, round((coalesce(total_expenses, 0) + p_amount)::numeric, 2))
  WHERE id = p_shift_id
    AND (
      (auth.uid() IS NULL AND (p_tenant_id IS NULL OR tenant_id = p_tenant_id))
      OR (public.is_staff() AND tenant_id = public.current_tenant_id() AND (p_tenant_id IS NULL OR p_tenant_id = public.current_tenant_id()))
    )
  RETURNING *;
$$;

GRANT EXECUTE ON FUNCTION public.decrement_product_stock(uuid, uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_product_stock(uuid, uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.increment_shift_revenue(uuid, numeric, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.increment_shift_expenses(uuid, numeric, uuid) TO authenticated;

-- ============================================================================
-- End of migration 019
-- ============================================================================
