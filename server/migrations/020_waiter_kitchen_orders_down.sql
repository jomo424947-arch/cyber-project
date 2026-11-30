-- ============================================================================
-- CCMS — 020_waiter_kitchen_orders_down.sql
-- Rollback script for migration 020.
-- WARNING: Will fail if any users still have role IN ('waiter', 'kitchen').
-- Reassign or delete waiter/kitchen accounts before running this rollback.
-- ============================================================================

BEGIN;

-- Drop RPCs
DROP FUNCTION IF EXISTS public.cancel_kitchen_order(uuid, uuid, uuid, text);
DROP FUNCTION IF EXISTS public.deliver_kitchen_order(uuid, uuid, uuid, boolean);
DROP FUNCTION IF EXISTS public.transition_kitchen_order(uuid, uuid, uuid, text, text);
DROP FUNCTION IF EXISTS public.create_kitchen_order(uuid, uuid, uuid, jsonb, text, text, uuid, date);

-- Drop tenant category seed trigger
DROP TRIGGER IF EXISTS trg_tenants_seed_categories ON public.tenants;
DROP FUNCTION IF EXISTS public.seed_default_product_categories();

-- Remove linkage from session_orders
DROP INDEX IF EXISTS public.uq_session_orders_kitchen_item;
ALTER TABLE public.session_orders DROP COLUMN IF EXISTS kitchen_order_item_id;

-- Drop kitchen tables
DROP TABLE IF EXISTS public.kitchen_order_items;
DROP TABLE IF EXISTS public.kitchen_orders;

-- Remove category & availability columns from products
DROP INDEX IF EXISTS public.idx_products_tenant_category;
ALTER TABLE public.products DROP COLUMN IF EXISTS category_id;
ALTER TABLE public.products DROP COLUMN IF EXISTS is_available;

-- Drop product_categories
DROP TABLE IF EXISTS public.product_categories;

-- Restore is_staff() and drop is_tenant_member()
CREATE OR REPLACE FUNCTION public.is_staff()
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.users WHERE id = auth.uid()
  );
$$;
DROP FUNCTION IF EXISTS public.is_tenant_member();

-- Restore original role constraint (fails safely if waiter/kitchen users exist)
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE public.users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'staff'));

COMMIT;
