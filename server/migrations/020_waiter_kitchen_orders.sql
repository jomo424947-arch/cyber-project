-- ============================================================================
-- CCMS — 020_waiter_kitchen_orders.sql
-- Adds Waiter & Kitchen roles, dynamic admin-managed product categories,
-- kitchen order workflow (kitchen_orders + kitchen_order_items),
-- session_orders linkage, strict multi-tenant RLS, and atomic RPC functions.
--
-- SAFE TO RUN ON EXISTING MULTI-TENANT PRODUCTION DATABASES (idempotent).
-- TAKE A FULL BACKUP BEFORE EXECUTING IN PRODUCTION.
-- ============================================================================

BEGIN;

-- ─── 1. Expand user roles to include 'waiter' and 'kitchen' ─────────────────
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
      AND t.relname = 'users'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%role%'
  LOOP
    EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'staff', 'waiter', 'kitchen'));

-- ─── 2. Tighten RLS helper functions for role separation ────────────────────
-- is_staff() now strictly matches admin & cashier/staff operators.
-- is_tenant_member() matches any authenticated employee in public.users.
CREATE OR REPLACE FUNCTION public.is_staff()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = auth.uid() AND role IN ('admin', 'staff')
  );
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_member()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users
    WHERE id = auth.uid() AND role IN ('admin', 'staff', 'waiter', 'kitchen')
  );
$$;

-- ─── 3. Dynamic Product Categories (admin-managed per tenant) ───────────────
CREATE TABLE IF NOT EXISTS public.product_categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (char_length(trim(name)) BETWEEN 1 AND 40),
  icon        text NOT NULL DEFAULT 'restaurant',
  color       text DEFAULT '#00C2FF',
  sort_order  integer NOT NULL DEFAULT 0,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_product_categories_tenant
  ON public.product_categories(tenant_id, sort_order);

CREATE UNIQUE INDEX IF NOT EXISTS uq_product_categories_tenant_name
  ON public.product_categories(tenant_id, lower(trim(name)));

DROP TRIGGER IF EXISTS trg_product_categories_updated_at ON public.product_categories;
CREATE TRIGGER trg_product_categories_updated_at
  BEFORE UPDATE ON public.product_categories
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.product_categories ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "members read product_categories" ON public.product_categories;
CREATE POLICY "members read product_categories"
  ON public.product_categories FOR SELECT TO authenticated
  USING ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() );

DROP POLICY IF EXISTS "admin write product_categories" ON public.product_categories;
CREATE POLICY "admin write product_categories"
  ON public.product_categories FOR ALL TO authenticated
  USING ( public.is_admin() AND tenant_id = public.current_tenant_id() )
  WITH CHECK ( public.is_admin() AND tenant_id = public.current_tenant_id() );

-- Seed default categories (أكل / مشروبات / بار) for every existing tenant
INSERT INTO public.product_categories (tenant_id, name, icon, color, sort_order)
SELECT t.id, c.name, c.icon, c.color, c.sort_order
FROM public.tenants t
CROSS JOIN (
  VALUES
    ('أكل', 'restaurant', '#FF7A00', 1),
    ('مشروبات', 'local_cafe', '#00C2FF', 2),
    ('بار', 'local_bar', '#8B5CF6', 3)
) AS c(name, icon, color, sort_order)
ON CONFLICT DO NOTHING;

-- Auto-seed default categories whenever a new tenant is created
CREATE OR REPLACE FUNCTION public.seed_default_product_categories()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  INSERT INTO public.product_categories (tenant_id, name, icon, color, sort_order)
  VALUES
    (NEW.id, 'أكل', 'restaurant', '#FF7A00', 1),
    (NEW.id, 'مشروبات', 'local_cafe', '#00C2FF', 2),
    (NEW.id, 'بار', 'local_bar', '#8B5CF6', 3)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_tenants_seed_categories ON public.tenants;
CREATE TRIGGER trg_tenants_seed_categories
  AFTER INSERT ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.seed_default_product_categories();

-- ─── 4. Link products to categories & availability flag ─────────────────────
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS category_id uuid REFERENCES public.product_categories(id) ON DELETE SET NULL;

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS is_available boolean NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS idx_products_tenant_category
  ON public.products(tenant_id, category_id);

-- ─── 5. kitchen_orders (Order Header) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.kitchen_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  session_id        uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  order_number      integer NOT NULL CHECK (order_number > 0),
  business_date     date NOT NULL,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'preparing', 'ready', 'delivered', 'cancelled')),
  location_label    text,
  notes             text,
  total_amount      numeric(10,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  client_request_id uuid,
  created_by        uuid REFERENCES public.users(id) ON DELETE SET NULL,
  preparing_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  ready_by          uuid REFERENCES public.users(id) ON DELETE SET NULL,
  delivered_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  cancelled_by      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  cancel_reason     text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  preparing_at      timestamptz,
  ready_at          timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_number
  ON public.kitchen_orders(tenant_id, business_date, order_number);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kitchen_orders_client_req
  ON public.kitchen_orders(tenant_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kitchen_orders_active
  ON public.kitchen_orders(tenant_id, status)
  WHERE status IN ('pending', 'preparing', 'ready');

CREATE INDEX IF NOT EXISTS idx_kitchen_orders_session
  ON public.kitchen_orders(session_id);

CREATE INDEX IF NOT EXISTS idx_kitchen_orders_tenant_date
  ON public.kitchen_orders(tenant_id, business_date DESC, created_at DESC);

DROP TRIGGER IF EXISTS trg_kitchen_orders_updated_at ON public.kitchen_orders;
CREATE TRIGGER trg_kitchen_orders_updated_at
  BEFORE UPDATE ON public.kitchen_orders
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.kitchen_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "members read kitchen_orders" ON public.kitchen_orders;
CREATE POLICY "members read kitchen_orders"
  ON public.kitchen_orders FOR SELECT TO authenticated
  USING ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() );

DROP POLICY IF EXISTS "members write kitchen_orders" ON public.kitchen_orders;
CREATE POLICY "members write kitchen_orders"
  ON public.kitchen_orders FOR ALL TO authenticated
  USING ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() )
  WITH CHECK ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() );

-- ─── 6. kitchen_order_items (Order Line Snapshots) ──────────────────────────
CREATE TABLE IF NOT EXISTS public.kitchen_order_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL REFERENCES public.kitchen_orders(id) ON DELETE CASCADE,
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  product_id    uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  product_name  text NOT NULL,
  category_id   uuid,
  category_name text,
  quantity      integer NOT NULL CHECK (quantity > 0 AND quantity <= 99),
  unit_price    numeric(10,2) NOT NULL CHECK (unit_price >= 0),
  total_price   numeric(10,2) NOT NULL CHECK (total_price >= 0),
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_order
  ON public.kitchen_order_items(order_id);

CREATE INDEX IF NOT EXISTS idx_kitchen_order_items_tenant
  ON public.kitchen_order_items(tenant_id);

ALTER TABLE public.kitchen_order_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "members read kitchen_order_items" ON public.kitchen_order_items;
CREATE POLICY "members read kitchen_order_items"
  ON public.kitchen_order_items FOR SELECT TO authenticated
  USING ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() );

DROP POLICY IF EXISTS "members write kitchen_order_items" ON public.kitchen_order_items;
CREATE POLICY "members write kitchen_order_items"
  ON public.kitchen_order_items FOR ALL TO authenticated
  USING ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() )
  WITH CHECK ( public.is_tenant_member() AND tenant_id = public.current_tenant_id() );

-- ─── 7. Link session_orders to delivered kitchen_order_items ────────────────
ALTER TABLE public.session_orders
  ADD COLUMN IF NOT EXISTS kitchen_order_item_id uuid
  REFERENCES public.kitchen_order_items(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_session_orders_kitchen_item
  ON public.session_orders(kitchen_order_item_id)
  WHERE kitchen_order_item_id IS NOT NULL;

-- ─── 8. Atomic RPCs for Kitchen Order Lifecycle ─────────────────────────────

-- 8a. create_kitchen_order: atomic validation, idempotency, sequential numbering,
--     stock decrement, stock audit logging, and line insertion.
CREATE OR REPLACE FUNCTION public.create_kitchen_order(
  p_tenant_id uuid,
  p_session_id uuid,
  p_user_id uuid,
  p_items jsonb,
  p_notes text DEFAULT NULL,
  p_location_label text DEFAULT NULL,
  p_client_request_id uuid DEFAULT NULL,
  p_business_date date DEFAULT CURRENT_DATE
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing      public.kitchen_orders%ROWTYPE;
  v_session       record;
  v_order         public.kitchen_orders%ROWTYPE;
  v_order_number  integer;
  v_item          jsonb;
  v_product_id    uuid;
  v_qty           integer;
  v_item_notes    text;
  v_prod          record;
  v_new_stock     integer;
  v_line_total    numeric(10,2);
  v_total_cents   bigint := 0;
  v_items_json    jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND (NOT public.is_tenant_member() OR p_tenant_id <> public.current_tenant_id()) THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'EMPTY_ITEMS';
  END IF;

  IF jsonb_array_length(p_items) > 30 THEN
    RAISE EXCEPTION 'TOO_MANY_ITEMS';
  END IF;

  -- Idempotency check
  IF p_client_request_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.kitchen_orders
    WHERE tenant_id = p_tenant_id AND client_request_id = p_client_request_id;

    IF FOUND THEN
      SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.created_at ASC), '[]'::jsonb)
      INTO v_items_json
      FROM public.kitchen_order_items i
      WHERE i.order_id = v_existing.id;

      RETURN jsonb_build_object(
        'order', to_jsonb(v_existing),
        'items', v_items_json,
        'duplicate', true
      );
    END IF;
  END IF;

  -- Verify session is active and belongs to tenant
  SELECT id, status INTO v_session
  FROM public.sessions
  WHERE id = p_session_id AND tenant_id = p_tenant_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SESSION_NOT_FOUND';
  END IF;

  IF v_session.status <> 'active' THEN
    RAISE EXCEPTION 'SESSION_ENDED';
  END IF;

  -- Lock all distinct products in deterministic order to avoid deadlocks
  PERFORM id
  FROM public.products
  WHERE tenant_id = p_tenant_id
    AND id IN (
      SELECT DISTINCT (elem->>'product_id')::uuid
      FROM jsonb_array_elements(p_items) AS elem
    )
  ORDER BY id
  FOR UPDATE;

  -- Transaction-scoped advisory lock per (tenant, business_date) for sequential daily numbering
  PERFORM pg_advisory_xact_lock(
    hashtext('kitchen_order:' || p_tenant_id::text || ':' || p_business_date::text)
  );

  SELECT COALESCE(MAX(order_number), 0) + 1
  INTO v_order_number
  FROM public.kitchen_orders
  WHERE tenant_id = p_tenant_id AND business_date = p_business_date;

  -- Create order header first with total_amount = 0 (updated after items)
  INSERT INTO public.kitchen_orders (
    tenant_id, session_id, order_number, business_date, status,
    location_label, notes, total_amount, client_request_id, created_by
  )
  VALUES (
    p_tenant_id, p_session_id, v_order_number, p_business_date, 'pending',
    p_location_label, NULLIF(trim(COALESCE(p_notes, '')), ''), 0, p_client_request_id, p_user_id
  )
  RETURNING * INTO v_order;

  -- Process each item: validate, atomically decrement stock, log stock, insert item
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_product_id := (v_item->>'product_id')::uuid;
    v_qty := (v_item->>'quantity')::integer;
    v_item_notes := NULLIF(trim(COALESCE(v_item->>'notes', '')), '');

    IF v_qty IS NULL OR v_qty <= 0 OR v_qty > 99 THEN
      RAISE EXCEPTION 'INVALID_QUANTITY';
    END IF;

    SELECT p.id, p.name, p.price, p.stock, p.is_available, p.category_id, c.name AS category_name
    INTO v_prod
    FROM public.products p
    LEFT JOIN public.product_categories c ON c.id = p.category_id
    WHERE p.id = v_product_id AND p.tenant_id = p_tenant_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'PRODUCT_NOT_FOUND|%', v_product_id;
    END IF;

    IF NOT COALESCE(v_prod.is_available, true) THEN
      RAISE EXCEPTION 'PRODUCT_UNAVAILABLE|%', v_prod.name;
    END IF;

    IF v_prod.stock < v_qty THEN
      RAISE EXCEPTION 'INSUFFICIENT_STOCK|%|%|%', v_prod.name, v_prod.stock, v_qty;
    END IF;

    UPDATE public.products
    SET stock = stock - v_qty
    WHERE id = v_product_id AND tenant_id = p_tenant_id
    RETURNING stock INTO v_new_stock;

    v_line_total := round((v_prod.price * v_qty)::numeric, 2);
    v_total_cents := v_total_cents + round(v_line_total * 100);

    INSERT INTO public.kitchen_order_items (
      order_id, tenant_id, product_id, product_name,
      category_id, category_name, quantity, unit_price, total_price, notes
    )
    VALUES (
      v_order.id, p_tenant_id, v_prod.id, v_prod.name,
      v_prod.category_id, v_prod.category_name, v_qty, v_prod.price, v_line_total, v_item_notes
    );

    INSERT INTO public.product_stock_logs (
      product_id, tenant_id, actor_id, change_type, delta, balance_after, reason
    )
    VALUES (
      v_prod.id, p_tenant_id, p_user_id, 'sale', -v_qty, v_new_stock,
      'Kitchen order #' || v_order_number
    );
  END LOOP;

  UPDATE public.kitchen_orders
  SET total_amount = round((v_total_cents / 100.0)::numeric, 2),
      updated_at = now()
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.created_at ASC), '[]'::jsonb)
  INTO v_items_json
  FROM public.kitchen_order_items i
  WHERE i.order_id = v_order.id;

  RETURN jsonb_build_object(
    'order', to_jsonb(v_order),
    'items', v_items_json,
    'duplicate', false
  );
END;
$$;

-- 8b. transition_kitchen_order: conditional atomic state change (pending->preparing, preparing->ready)
CREATE OR REPLACE FUNCTION public.transition_kitchen_order(
  p_order_id uuid,
  p_tenant_id uuid,
  p_user_id uuid,
  p_from_status text,
  p_to_status text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order       public.kitchen_orders%ROWTYPE;
  v_current     text;
  v_items_json  jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND (NOT public.is_tenant_member() OR p_tenant_id <> public.current_tenant_id()) THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  IF NOT (
    (p_from_status = 'pending' AND p_to_status = 'preparing') OR
    (p_from_status = 'preparing' AND p_to_status = 'ready')
  ) THEN
    RAISE EXCEPTION 'INVALID_TRANSITION';
  END IF;

  UPDATE public.kitchen_orders
  SET status       = p_to_status,
      preparing_by = CASE WHEN p_to_status = 'preparing' THEN p_user_id ELSE preparing_by END,
      preparing_at = CASE WHEN p_to_status = 'preparing' THEN now()     ELSE preparing_at END,
      ready_by     = CASE WHEN p_to_status = 'ready'     THEN p_user_id ELSE ready_by END,
      ready_at     = CASE WHEN p_to_status = 'ready'     THEN now()     ELSE ready_at END,
      updated_at   = now()
  WHERE id = p_order_id
    AND tenant_id = p_tenant_id
    AND status = p_from_status
  RETURNING * INTO v_order;

  IF NOT FOUND THEN
    SELECT status INTO v_current
    FROM public.kitchen_orders
    WHERE id = p_order_id AND tenant_id = p_tenant_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'ORDER_NOT_FOUND';
    END IF;
    RAISE EXCEPTION 'INVALID_STATE|%', v_current;
  END IF;

  SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.created_at ASC), '[]'::jsonb)
  INTO v_items_json
  FROM public.kitchen_order_items i
  WHERE i.order_id = v_order.id;

  RETURN jsonb_build_object('order', to_jsonb(v_order), 'items', v_items_json);
END;
$$;

-- 8c. deliver_kitchen_order: marks delivered & appends lines to session_orders (invoice)
--     WITHOUT decrementing stock again (stock was already decremented at order creation).
CREATE OR REPLACE FUNCTION public.deliver_kitchen_order(
  p_order_id uuid,
  p_tenant_id uuid,
  p_user_id uuid,
  p_allow_from_any_active boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order       public.kitchen_orders%ROWTYPE;
  v_session     record;
  v_items_json  jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND (NOT public.is_tenant_member() OR p_tenant_id <> public.current_tenant_id()) THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  SELECT * INTO v_order
  FROM public.kitchen_orders
  WHERE id = p_order_id AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF p_allow_from_any_active THEN
    IF v_order.status NOT IN ('pending', 'preparing', 'ready') THEN
      RAISE EXCEPTION 'INVALID_STATE|%', v_order.status;
    END IF;
  ELSE
    IF v_order.status <> 'ready' THEN
      RAISE EXCEPTION 'INVALID_STATE|%', v_order.status;
    END IF;
  END IF;

  SELECT id, status INTO v_session
  FROM public.sessions
  WHERE id = v_order.session_id AND tenant_id = p_tenant_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SESSION_NOT_FOUND';
  END IF;

  IF v_session.status <> 'active' THEN
    RAISE EXCEPTION 'SESSION_ENDED';
  END IF;

  -- Insert delivered items into session_orders (idempotent via unique index on kitchen_order_item_id)
  INSERT INTO public.session_orders (
    session_id, product_id, quantity, unit_price, total_price, kitchen_order_item_id
  )
  SELECT
    v_order.session_id,
    i.product_id,
    i.quantity,
    i.unit_price,
    i.total_price,
    i.id
  FROM public.kitchen_order_items i
  WHERE i.order_id = v_order.id
  ON CONFLICT (kitchen_order_item_id) WHERE kitchen_order_item_id IS NOT NULL DO NOTHING;

  UPDATE public.kitchen_orders
  SET status       = 'delivered',
      delivered_by = p_user_id,
      delivered_at = now(),
      updated_at   = now()
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.created_at ASC), '[]'::jsonb)
  INTO v_items_json
  FROM public.kitchen_order_items i
  WHERE i.order_id = v_order.id;

  RETURN jsonb_build_object('order', to_jsonb(v_order), 'items', v_items_json);
END;
$$;

-- 8d. cancel_kitchen_order: cancels active order, restores stock atomically, logs audit trail
CREATE OR REPLACE FUNCTION public.cancel_kitchen_order(
  p_order_id uuid,
  p_tenant_id uuid,
  p_user_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order       public.kitchen_orders%ROWTYPE;
  v_prev_status text;
  v_item        record;
  v_new_stock   integer;
  v_items_json  jsonb;
  v_clean_reason text;
BEGIN
  IF auth.uid() IS NOT NULL AND (NOT public.is_tenant_member() OR p_tenant_id <> public.current_tenant_id()) THEN
    RAISE EXCEPTION 'FORBIDDEN';
  END IF;

  SELECT * INTO v_order
  FROM public.kitchen_orders
  WHERE id = p_order_id AND tenant_id = p_tenant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND';
  END IF;

  IF v_order.status NOT IN ('pending', 'preparing', 'ready') THEN
    RAISE EXCEPTION 'INVALID_STATE|%', v_order.status;
  END IF;

  v_prev_status := v_order.status;
  v_clean_reason := NULLIF(trim(COALESCE(p_reason, '')), '');

  -- Restore stock for every line item in deterministic product order
  FOR v_item IN
    SELECT product_id, quantity, product_name
    FROM public.kitchen_order_items
    WHERE order_id = v_order.id
    ORDER BY product_id
  LOOP
    UPDATE public.products
    SET stock = stock + v_item.quantity
    WHERE id = v_item.product_id AND tenant_id = p_tenant_id
    RETURNING stock INTO v_new_stock;

    IF FOUND THEN
      INSERT INTO public.product_stock_logs (
        product_id, tenant_id, actor_id, change_type, delta, balance_after, reason
      )
      VALUES (
        v_item.product_id, p_tenant_id, p_user_id, 'void_order', v_item.quantity, v_new_stock,
        'Cancelled kitchen order #' || v_order.order_number || COALESCE(' (' || v_clean_reason || ')', '')
      );
    END IF;
  END LOOP;

  UPDATE public.kitchen_orders
  SET status        = 'cancelled',
      cancelled_by  = p_user_id,
      cancelled_at  = now(),
      cancel_reason = v_clean_reason,
      updated_at    = now()
  WHERE id = v_order.id
  RETURNING * INTO v_order;

  INSERT INTO public.session_audit_log (
    session_id, edited_by, field_changed, old_value, new_value
  )
  VALUES (
    v_order.session_id,
    p_user_id,
    'cancel_kitchen_order',
    '#' || v_order.order_number || ' (' || v_prev_status || ') - ' || v_order.total_amount,
    'cancelled' || COALESCE(': ' || v_clean_reason, '')
  );

  SELECT COALESCE(jsonb_agg(to_jsonb(i) ORDER BY i.created_at ASC), '[]'::jsonb)
  INTO v_items_json
  FROM public.kitchen_order_items i
  WHERE i.order_id = v_order.id;

  RETURN jsonb_build_object('order', to_jsonb(v_order), 'items', v_items_json);
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_kitchen_order(uuid, uuid, uuid, jsonb, text, text, uuid, date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.transition_kitchen_order(uuid, uuid, uuid, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.deliver_kitchen_order(uuid, uuid, uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_kitchen_order(uuid, uuid, uuid, text) TO authenticated;

-- Refresh PostgREST schema cache immediately on Supabase
NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- End of migration 020
-- ============================================================================
