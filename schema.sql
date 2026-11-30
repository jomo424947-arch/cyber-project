-- ============================================================================
-- CCMS — Cyber Café & Gaming Lounge Management System
-- Complete Database Schema (PostgreSQL / Supabase)
--
-- UPDATED to reflect ALL migrations (001 through 020) with strict multi-tenant
-- Row-Level Security (RLS), atomic RPCs, and privilege-escalation protection.
-- Run this in a fresh Supabase project to reproduce the full database.
-- For existing projects, run the individual migration files in /server/migrations/.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Extensions & helpers
-- ----------------------------------------------------------------------------
create extension if not exists "pgcrypto";   -- gen_random_uuid()

-- Generic updated_at trigger function
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Helper: is the current user an admin?
create or replace function public.is_admin()
returns boolean
language sql
security definer set search_path = public
as $$
  select exists (
    select 1 from public.users
    where id = auth.uid() and role = 'admin'
  );
$$;

-- Helper: is the current user authenticated staff/admin?
create or replace function public.is_staff()
returns boolean
language sql
security definer set search_path = public
as $$
  select exists (
    select 1 from public.users
    where id = auth.uid() and role in ('admin', 'staff')
  );
$$;

-- Helper: is the current user any tenant employee (admin/staff/waiter/kitchen)?
create or replace function public.is_tenant_member()
returns boolean
language sql
security definer set search_path = public
as $$
  select exists (
    select 1 from public.users
    where id = auth.uid() and role in ('admin', 'staff', 'waiter', 'kitchen')
  );
$$;

-- Helper: retrieve the current user's tenant_id
create or replace function public.current_tenant_id()
returns uuid
language sql stable security definer set search_path = public
as $$
  select tenant_id from public.users where id = auth.uid();
$$;

-- ----------------------------------------------------------------------------
-- 1. tenants — cyber café accounts (multi-tenant support)
-- ----------------------------------------------------------------------------
create table if not exists public.tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  owner_email text not null unique,
  status      text not null default 'active' check (status in ('active', 'suspended', 'trial')),
  plan        text not null default 'monthly_full',
  expires_at  timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.tenants enable row level security;

drop policy if exists "tenant owner access" on public.tenants;
drop policy if exists "tenant read own"     on public.tenants;
create policy "tenant read own"
  on public.tenants for select to authenticated
  using ( id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 2. users — mirrors auth.users (one row per staff/admin account)
-- ----------------------------------------------------------------------------
create table if not exists public.users (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null unique,
  full_name   text,
  role        text not null default 'staff'
              check (role in ('admin','staff','waiter','kitchen')),
  tenant_id   uuid references public.tenants(id) on delete cascade,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

drop trigger if exists trg_users_updated_at on public.users;
create trigger trg_users_updated_at
before update on public.users
for each row execute function public.set_updated_at();

-- Auto-create a public.users row when a new auth user signs up (always staff).
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.users (id, email, full_name, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email,'@',1)),
    'staff'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- Prevent authenticated users from escalating their role or switching tenant_id.
create or replace function public.prevent_user_privilege_escalation()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  if auth.uid() is not null then
    if new.tenant_id is distinct from old.tenant_id then
      raise exception 'Forbidden: cannot modify tenant_id';
    end if;
    if new.role is distinct from old.role then
      if not public.is_admin() or old.tenant_id is distinct from public.current_tenant_id() then
        raise exception 'Forbidden: only tenant admins can change user roles';
      end if;
      if auth.uid() = old.id then
        raise exception 'Forbidden: cannot change your own role';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_users_prevent_privilege_escalation on public.users;
create trigger trg_users_prevent_privilege_escalation
before update on public.users
for each row execute function public.prevent_user_privilege_escalation();

alter table public.users enable row level security;

drop policy if exists "users read same tenant" on public.users;
create policy "users read same tenant"
  on public.users for select to authenticated
  using (
    auth.uid() = id
    or (public.is_admin() and tenant_id = public.current_tenant_id())
  );

drop policy if exists "users update same tenant" on public.users;
create policy "users update same tenant"
  on public.users for update to authenticated
  using (
    auth.uid() = id
    or (public.is_admin() and tenant_id = public.current_tenant_id())
  )
  with check (
    (auth.uid() = id and tenant_id is not distinct from public.current_tenant_id())
    or (public.is_admin() and tenant_id = public.current_tenant_id())
  );

drop policy if exists "only admin deletes users in own tenant" on public.users;
create policy "only admin deletes users in own tenant"
  on public.users for delete to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() );

create index if not exists idx_users_tenant on public.users(tenant_id);

-- ----------------------------------------------------------------------------
-- 3. devices — every PC / console / VR / billiard table station
-- ----------------------------------------------------------------------------
create table if not exists public.devices (
  id                uuid primary key default gen_random_uuid(),
  name              text not null,
  type              text not null default 'pc'
                    check (type in ('pc','console','vr','table')),
  status            text not null default 'available'
                    check (status in ('available','in_use','reserved','offline')),
  specs             jsonb,
  hourly_rate       numeric(10,2) not null default 0 check (hourly_rate >= 0),
  hourly_rate_multi numeric(10,2) not null default 0 check (hourly_rate_multi >= 0),
  archived          boolean not null default false,
  tenant_id         uuid references public.tenants(id) on delete cascade,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

drop trigger if exists trg_devices_updated_at on public.devices;
create trigger trg_devices_updated_at
before update on public.devices
for each row execute function public.set_updated_at();

alter table public.devices enable row level security;

drop policy if exists "staff read devices" on public.devices;
create policy "staff read devices"
  on public.devices for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write devices" on public.devices;
create policy "admin write devices"
  on public.devices for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

create index if not exists idx_devices_tenant on public.devices(tenant_id);

-- ----------------------------------------------------------------------------
-- 4. customers — walk-in or registered customers (username unique per tenant)
-- ----------------------------------------------------------------------------
create table if not exists public.customers (
  id         uuid primary key default gen_random_uuid(),
  username   text not null check (username ~ '^[a-zA-Z0-9_]+$'),
  name       text not null,
  phone      text,
  email      text,
  tenant_id  uuid references public.tenants(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists idx_customers_tenant on public.customers(tenant_id);
create unique index if not exists idx_customers_tenant_username on public.customers(tenant_id, username);

alter table public.customers enable row level security;

drop policy if exists "staff read customers" on public.customers;
create policy "staff read customers"
  on public.customers for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write customers" on public.customers;
create policy "staff write customers"
  on public.customers for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 5. shifts — staff work shifts & cash drawer tracking (created before invoices)
-- ----------------------------------------------------------------------------
create table if not exists public.shifts (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  tenant_id      uuid references public.tenants(id) on delete cascade,
  started_at     timestamptz not null default now(),
  ended_at       timestamptz,
  opening_cash   numeric(10,2) not null default 0 check (opening_cash >= 0),
  closing_cash   numeric(10,2) check (closing_cash >= 0),
  total_revenue  numeric(10,2) not null default 0 check (total_revenue >= 0),
  total_expenses numeric(10,2) not null default 0 check (total_expenses >= 0),
  notes          text,
  status         text not null default 'active' check (status in ('active','closed')),
  created_at     timestamptz not null default now()
);

create index if not exists idx_shifts_user   on public.shifts(user_id);
create index if not exists idx_shifts_tenant on public.shifts(tenant_id);
create index if not exists idx_shifts_status on public.shifts(status);

create unique index if not exists idx_shifts_one_active_per_user
  on public.shifts(user_id) where status = 'active';

alter table public.shifts enable row level security;

drop policy if exists "staff read shifts" on public.shifts;
create policy "staff read shifts"
  on public.shifts for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write shifts" on public.shifts;
create policy "staff write shifts"
  on public.shifts for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 6. sessions — every device usage session
-- ----------------------------------------------------------------------------
create table if not exists public.sessions (
  id                   uuid primary key default gen_random_uuid(),
  device_id            uuid not null references public.devices(id) on delete restrict,
  customer_id          uuid references public.customers(id) on delete set null,
  started_at           timestamptz not null default now(),
  ended_at             timestamptz,
  duration_minutes     integer,
  total_cost           numeric(10,2),
  status               text not null default 'active'
                       check (status in ('active','ended')),
  session_type         text not null default 'open'
                       check (session_type in ('open','fixed')),
  play_mode            text not null default 'single'
                       check (play_mode in ('single','multiplayer')),
  scheduled_end        timestamptz,
  hourly_rate_override numeric(10,2) check (hourly_rate_override >= 0),
  grace_period_minutes integer not null default 0 check (grace_period_minutes >= 0),
  is_overtime          boolean not null default false,
  overtime_minutes     integer check (overtime_minutes >= 0),
  edited_start_at      boolean not null default false,
  is_paused            boolean not null default false,
  total_paused_minutes integer not null default 0 check (total_paused_minutes >= 0),
  created_by           uuid references public.users(id) on delete set null,
  tenant_id            uuid references public.tenants(id) on delete cascade,
  created_at           timestamptz not null default now()
);

create index if not exists idx_sessions_device   on public.sessions(device_id);
create index if not exists idx_sessions_customer on public.sessions(customer_id);
create index if not exists idx_sessions_status   on public.sessions(status);
create index if not exists idx_sessions_tenant   on public.sessions(tenant_id);

create unique index if not exists idx_sessions_one_active_per_device
  on public.sessions(device_id)
  where status = 'active';

alter table public.sessions enable row level security;

drop policy if exists "staff read sessions" on public.sessions;
create policy "staff read sessions"
  on public.sessions for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write sessions" on public.sessions;
create policy "staff write sessions"
  on public.sessions for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 7. invoices — billing records linked to sessions
-- ----------------------------------------------------------------------------
create table if not exists public.invoices (
  id              uuid primary key default gen_random_uuid(),
  session_id      uuid not null unique references public.sessions(id) on delete cascade,
  amount          numeric(10,2) not null check (amount >= 0),
  subtotal        numeric(10,2) default 0,
  discount_amount numeric(10,2) default 0,
  discount_type   text default 'none' check (discount_type in ('none','percentage','fixed')),
  discount_value  numeric(10,2) default 0,
  service_fee     numeric(10,2) default 0,
  service_rate    numeric(10,2) default 0,
  rounding_delta  numeric(10,2) default 0,
  notes           text,
  paid            boolean not null default false,
  payment_method  text default 'cash'
                  check (payment_method in ('cash','card','transfer','wallet')),
  shift_id        uuid references public.shifts(id) on delete set null,
  created_by      uuid references public.users(id) on delete set null,
  issued_at       timestamptz not null default now(),
  paid_at         timestamptz,
  tenant_id       uuid references public.tenants(id) on delete cascade
);

create index if not exists idx_invoices_session on public.invoices(session_id);
create index if not exists idx_invoices_paid    on public.invoices(paid);
create index if not exists idx_invoices_shift   on public.invoices(shift_id);
create index if not exists idx_invoices_creator on public.invoices(created_by);
create index if not exists idx_invoices_tenant  on public.invoices(tenant_id);

alter table public.invoices enable row level security;

drop policy if exists "staff read invoices" on public.invoices;
create policy "staff read invoices"
  on public.invoices for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write invoices" on public.invoices;
create policy "staff write invoices"
  on public.invoices for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 7b. session_transfers — device/room transfer history per session
-- ----------------------------------------------------------------------------
create table if not exists public.session_transfers (
  id                uuid primary key default gen_random_uuid(),
  session_id        uuid not null references public.sessions(id) on delete cascade,
  from_device_id    uuid not null references public.devices(id),
  to_device_id      uuid not null references public.devices(id),
  started_at        timestamptz not null,
  transferred_at    timestamptz not null default now(),
  duration_minutes  integer not null,
  hourly_rate       numeric(10,2) not null,
  play_mode         text not null default 'single' check (play_mode in ('single','multiplayer')),
  cost              numeric(10,2) not null default 0,
  transferred_by    uuid references public.users(id) on delete set null,
  tenant_id         uuid references public.tenants(id) on delete cascade,
  created_at        timestamptz not null default now()
);

create index if not exists idx_session_transfers_session on public.session_transfers(session_id);
create index if not exists idx_session_transfers_tenant  on public.session_transfers(tenant_id);

alter table public.session_transfers enable row level security;

drop policy if exists "staff read session_transfers" on public.session_transfers;
create policy "staff read session_transfers"
  on public.session_transfers for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write session_transfers" on public.session_transfers;
create policy "staff write session_transfers"
  on public.session_transfers for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 8. reservations — future device bookings
-- ----------------------------------------------------------------------------
create table if not exists public.reservations (
  id             uuid primary key default gen_random_uuid(),
  device_id      uuid not null references public.devices(id) on delete cascade,
  customer_id    uuid references public.customers(id) on delete set null,
  reserved_from  timestamptz not null,
  reserved_until timestamptz not null,
  status         text not null default 'pending'
                 check (status in ('pending','active','cancelled','completed')),
  notes          text,
  created_by     uuid references public.users(id) on delete set null,
  tenant_id      uuid references public.tenants(id) on delete cascade,
  created_at     timestamptz not null default now()
);

create index if not exists idx_reservations_device  on public.reservations(device_id);
create index if not exists idx_reservations_status  on public.reservations(status);
create index if not exists idx_reservations_window  on public.reservations(device_id, reserved_from, reserved_until);
create index if not exists idx_reservations_tenant  on public.reservations(tenant_id);

alter table public.reservations enable row level security;

drop policy if exists "staff read reservations" on public.reservations;
create policy "staff read reservations"
  on public.reservations for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write reservations" on public.reservations;
create policy "staff write reservations"
  on public.reservations for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 8b. product_categories — admin-managed café product categories
-- ----------------------------------------------------------------------------
create table if not exists public.product_categories (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  name        text not null check (char_length(trim(name)) between 1 and 40),
  icon        text not null default 'restaurant',
  color       text default '#00C2FF',
  sort_order  integer not null default 0,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists idx_product_categories_tenant on public.product_categories(tenant_id, sort_order);
create unique index if not exists uq_product_categories_tenant_name on public.product_categories(tenant_id, lower(trim(name)));

drop trigger if exists trg_product_categories_updated_at on public.product_categories;
create trigger trg_product_categories_updated_at
  before update on public.product_categories
  for each row execute function public.set_updated_at();

alter table public.product_categories enable row level security;

drop policy if exists "members read product_categories" on public.product_categories;
create policy "members read product_categories"
  on public.product_categories for select to authenticated
  using ( public.is_tenant_member() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write product_categories" on public.product_categories;
create policy "admin write product_categories"
  on public.product_categories for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

create or replace function public.seed_default_product_categories()
returns trigger
language plpgsql
security definer set search_path = public
as $$
begin
  insert into public.product_categories (tenant_id, name, icon, color, sort_order)
  values
    (new.id, 'أكل', 'restaurant', '#FF7A00', 1),
    (new.id, 'مشروبات', 'local_cafe', '#00C2FF', 2),
    (new.id, 'بار', 'local_bar', '#8B5CF6', 3)
  on conflict do nothing;
  return new;
end;
$$;

drop trigger if exists trg_tenants_seed_categories on public.tenants;
create trigger trg_tenants_seed_categories
  after insert on public.tenants
  for each row execute function public.seed_default_product_categories();

-- ----------------------------------------------------------------------------
-- 9. products — café menu items
-- ----------------------------------------------------------------------------
create table if not exists public.products (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  price        numeric(10,2) not null default 0 check (price >= 0),
  cost_price   numeric(10,2) check (cost_price >= 0),
  stock        integer not null default 0 check (stock >= 0),
  category_id  uuid references public.product_categories(id) on delete set null,
  is_available boolean not null default true,
  tenant_id    uuid references public.tenants(id) on delete cascade,
  created_at   timestamptz not null default now()
);

create index if not exists idx_products_tenant on public.products(tenant_id);
create index if not exists idx_products_tenant_category on public.products(tenant_id, category_id);
create unique index if not exists idx_products_tenant_name on public.products(tenant_id, name);

alter table public.products enable row level security;

drop policy if exists "staff read products" on public.products;
create policy "staff read products"
  on public.products for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write products" on public.products;
create policy "admin write products"
  on public.products for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 10. session_orders — café orders linked to gaming sessions
-- ----------------------------------------------------------------------------
create table if not exists public.session_orders (
  id          uuid primary key default gen_random_uuid(),
  session_id  uuid not null references public.sessions(id) on delete cascade,
  product_id  uuid not null references public.products(id) on delete restrict,
  quantity    integer not null check (quantity > 0),
  unit_price  numeric(10,2) not null check (unit_price >= 0),
  total_price numeric(10,2) not null check (total_price >= 0),
  created_at  timestamptz not null default now()
);

create index if not exists idx_session_orders_session on public.session_orders(session_id);

alter table public.session_orders enable row level security;

drop policy if exists "staff read session_orders" on public.session_orders;
create policy "staff read session_orders"
  on public.session_orders for select to authenticated
  using (
    public.is_staff()
    and exists (
      select 1 from public.sessions s
      where s.id = session_orders.session_id
        and s.tenant_id = public.current_tenant_id()
    )
  );

drop policy if exists "staff write session_orders" on public.session_orders;
create policy "staff write session_orders"
  on public.session_orders for all to authenticated
  using (
    public.is_staff()
    and exists (
      select 1 from public.sessions s
      where s.id = session_orders.session_id
        and s.tenant_id = public.current_tenant_id()
    )
  )
  with check (
    public.is_staff()
    and exists (
      select 1 from public.sessions s
      where s.id = session_orders.session_id
        and s.tenant_id = public.current_tenant_id()
    )
  );

-- ----------------------------------------------------------------------------
-- 10b. product_stock_logs — append-only history of stock adjustments
-- ----------------------------------------------------------------------------
create table if not exists public.product_stock_logs (
  id            uuid primary key default gen_random_uuid(),
  product_id    uuid not null references public.products(id) on delete cascade,
  tenant_id     uuid references public.tenants(id) on delete cascade,
  actor_id      uuid references public.users(id) on delete set null,
  change_type   text not null check (change_type in ('restock', 'sale', 'standalone_sale', 'void_order', 'manual_adjustment', 'shrinkage')),
  delta         integer not null,
  balance_after integer not null check (balance_after >= 0),
  reason        text,
  created_at    timestamptz not null default now()
);

create index if not exists idx_stock_logs_product on public.product_stock_logs(product_id);
create index if not exists idx_stock_logs_tenant  on public.product_stock_logs(tenant_id);

alter table public.product_stock_logs enable row level security;

drop policy if exists "staff read stock logs" on public.product_stock_logs;
create policy "staff read stock logs"
  on public.product_stock_logs for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff insert stock logs" on public.product_stock_logs;
create policy "staff insert stock logs"
  on public.product_stock_logs for insert to authenticated
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 10c. standalone_orders — café-only sales not attached to gaming sessions
-- ----------------------------------------------------------------------------
create table if not exists public.standalone_orders (
  id             uuid primary key default gen_random_uuid(),
  tenant_id      uuid references public.tenants(id) on delete cascade,
  product_id     uuid not null references public.products(id) on delete restrict,
  quantity       integer not null check (quantity > 0),
  unit_price     numeric(10,2) not null check (unit_price >= 0),
  cost_price     numeric(10,2) check (cost_price >= 0),
  total_price    numeric(10,2) not null check (total_price >= 0),
  payment_method text default 'cash' check (payment_method in ('cash','card','transfer','wallet')),
  shift_id       uuid references public.shifts(id) on delete set null,
  created_by     uuid references public.users(id) on delete set null,
  created_at     timestamptz not null default now()
);

create index if not exists idx_standalone_orders_tenant  on public.standalone_orders(tenant_id);
create index if not exists idx_standalone_orders_product on public.standalone_orders(product_id);
create index if not exists idx_standalone_orders_shift   on public.standalone_orders(shift_id);

alter table public.standalone_orders enable row level security;

drop policy if exists "staff read standalone_orders" on public.standalone_orders;
create policy "staff read standalone_orders"
  on public.standalone_orders for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write standalone_orders" on public.standalone_orders;
create policy "staff write standalone_orders"
  on public.standalone_orders for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 11. session_pauses — one row per pause period (source of truth for billing)
-- ----------------------------------------------------------------------------
create table if not exists public.session_pauses (
  id           uuid primary key default gen_random_uuid(),
  session_id   uuid not null references public.sessions(id) on delete cascade,
  tenant_id    uuid references public.tenants(id) on delete cascade,
  paused_at    timestamptz not null default now(),
  resumed_at   timestamptz,
  paused_by    uuid references public.users(id) on delete set null,
  resumed_by   uuid references public.users(id) on delete set null,
  reason       text
);

create index if not exists idx_session_pauses_session on public.session_pauses(session_id);
create index if not exists idx_session_pauses_tenant  on public.session_pauses(tenant_id);

create unique index if not exists idx_session_pauses_one_open_per_session
  on public.session_pauses(session_id) where resumed_at is null;

alter table public.session_pauses enable row level security;

drop policy if exists "staff read session_pauses" on public.session_pauses;
create policy "staff read session_pauses"
  on public.session_pauses for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write session_pauses" on public.session_pauses;
create policy "staff write session_pauses"
  on public.session_pauses for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 12. session_audit_log — append-only history of edits to sessions
-- ----------------------------------------------------------------------------
create table if not exists public.session_audit_log (
  id            uuid primary key default gen_random_uuid(),
  session_id    uuid not null references public.sessions(id) on delete cascade,
  edited_by     uuid references public.users(id) on delete set null,
  field_changed text not null,
  old_value     text,
  new_value     text,
  edited_at     timestamptz not null default now()
);

create index if not exists idx_audit_log_session on public.session_audit_log(session_id);

alter table public.session_audit_log enable row level security;

drop policy if exists "staff read audit logs" on public.session_audit_log;
create policy "staff read audit logs"
  on public.session_audit_log for select to authenticated
  using (
    public.is_staff()
    and exists (
      select 1 from public.sessions s
      where s.id = session_audit_log.session_id
        and s.tenant_id = public.current_tenant_id()
    )
  );

drop policy if exists "staff write audit logs" on public.session_audit_log;
create policy "staff write audit logs"
  on public.session_audit_log for insert to authenticated
  with check (
    public.is_staff()
    and exists (
      select 1 from public.sessions s
      where s.id = session_audit_log.session_id
        and s.tenant_id = public.current_tenant_id()
    )
  );

-- ----------------------------------------------------------------------------
-- 13. rooms — gaming lounges / private gaming rooms
-- ----------------------------------------------------------------------------
create table if not exists public.rooms (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  icon        text not null default 'sports_esports',
  device_id   uuid references public.devices(id) on delete set null,
  tenant_id   uuid references public.tenants(id) on delete cascade,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists idx_rooms_tenant on public.rooms(tenant_id);
create unique index if not exists idx_rooms_device on public.rooms(device_id) where device_id is not null;

alter table public.rooms enable row level security;

drop policy if exists "staff read rooms" on public.rooms;
create policy "staff read rooms"
  on public.rooms for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write rooms" on public.rooms;
create policy "admin write rooms"
  on public.rooms for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

drop trigger if exists trg_rooms_updated_at on public.rooms;
create trigger trg_rooms_updated_at
  before update on public.rooms
  for each row
  execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 14. shift_expenses — expenses recorded during shifts
-- ----------------------------------------------------------------------------
create table if not exists public.shift_expenses (
  id          uuid primary key default gen_random_uuid(),
  shift_id    uuid references public.shifts(id) on delete cascade,
  tenant_id   uuid references public.tenants(id) on delete cascade,
  amount      numeric(10,2) not null check (amount > 0),
  category    text not null default '',
  description text not null,
  created_by  uuid references public.users(id) on delete set null,
  created_at  timestamptz not null default now()
);

create index if not exists idx_shift_expenses_shift  on public.shift_expenses(shift_id);
create index if not exists idx_shift_expenses_tenant on public.shift_expenses(tenant_id);

alter table public.shift_expenses enable row level security;

drop policy if exists "staff read shift_expenses" on public.shift_expenses;
create policy "staff read shift_expenses"
  on public.shift_expenses for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "staff write shift_expenses" on public.shift_expenses;
create policy "staff write shift_expenses"
  on public.shift_expenses for all to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() )
  with check ( public.is_staff() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 15. cafe_tables — dedicated café tables for customers ordering drinks/food
-- ----------------------------------------------------------------------------
create table if not exists public.cafe_tables (
  id           uuid primary key default gen_random_uuid(),
  table_number text not null,
  name         text not null,
  capacity     integer not null default 4 check (capacity > 0),
  device_id    uuid references public.devices(id) on delete set null,
  tenant_id    uuid references public.tenants(id) on delete cascade,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists idx_cafe_tables_tenant on public.cafe_tables(tenant_id);
create unique index if not exists idx_cafe_tables_tenant_number on public.cafe_tables(tenant_id, table_number);
create unique index if not exists idx_cafe_tables_device on public.cafe_tables(device_id) where device_id is not null;

drop trigger if exists trg_cafe_tables_updated_at on public.cafe_tables;
create trigger trg_cafe_tables_updated_at
before update on public.cafe_tables
for each row execute function public.set_updated_at();

alter table public.cafe_tables enable row level security;

drop policy if exists "staff read cafe_tables" on public.cafe_tables;
create policy "staff read cafe_tables"
  on public.cafe_tables for select to authenticated
  using ( public.is_staff() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write cafe_tables" on public.cafe_tables;
create policy "admin write cafe_tables"
  on public.cafe_tables for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 16. monthly_closings — accounting periods & monthly financial statements
-- ----------------------------------------------------------------------------
create table if not exists public.monthly_closings (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid references public.tenants(id) on delete cascade,
  year              integer not null check (year >= 2020 and year <= 2100),
  month             integer not null check (month >= 1 and month <= 12),
  status            text not null default 'open' check (status in ('open', 'closed')),
  total_revenue     numeric(12,2) not null default 0,
  device_revenue    numeric(12,2) not null default 0,
  cafe_revenue      numeric(12,2) not null default 0,
  total_expenses    numeric(12,2) not null default 0,
  net_profit        numeric(12,2) not null default 0,
  shifts_count      integer not null default 0,
  cash_discrepancy  numeric(10,2) not null default 0,
  opening_balance   numeric(10,2) not null default 0,
  closing_balance   numeric(10,2) not null default 0,
  closing_notes     text,
  closed_by         uuid references public.users(id) on delete set null,
  closed_at         timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create unique index if not exists idx_monthly_closings_tenant_period
  on public.monthly_closings(tenant_id, year, month);
create index if not exists idx_monthly_closings_tenant on public.monthly_closings(tenant_id);
create index if not exists idx_monthly_closings_status on public.monthly_closings(status);

drop trigger if exists trg_monthly_closings_updated_at on public.monthly_closings;
create trigger trg_monthly_closings_updated_at
before update on public.monthly_closings
for each row execute function public.set_updated_at();

alter table public.monthly_closings enable row level security;

drop policy if exists "admin read monthly_closings" on public.monthly_closings;
create policy "admin read monthly_closings"
  on public.monthly_closings for select to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() );

drop policy if exists "admin write monthly_closings" on public.monthly_closings;
create policy "admin write monthly_closings"
  on public.monthly_closings for all to authenticated
  using ( public.is_admin() and tenant_id = public.current_tenant_id() )
  with check ( public.is_admin() and tenant_id = public.current_tenant_id() );

-- ----------------------------------------------------------------------------
-- 17. Atomic RPCs (Stock & Shift Financial Metrics)
-- ----------------------------------------------------------------------------
create or replace function public.decrement_product_stock(
  p_product_id uuid,
  p_tenant_id uuid,
  p_qty integer
)
returns setof public.products
language sql
security definer
set search_path = public
as $$
  update public.products
  set stock = stock - p_qty
  where id = p_product_id
    and tenant_id = p_tenant_id
    and p_qty > 0
    and stock >= p_qty
    and (
      auth.uid() is null
      or (public.is_staff() and p_tenant_id = public.current_tenant_id())
    )
  returning *;
$$;

create or replace function public.adjust_product_stock(
  p_product_id uuid,
  p_tenant_id uuid,
  p_delta integer
)
returns setof public.products
language sql
security definer
set search_path = public
as $$
  update public.products
  set stock = stock + p_delta
  where id = p_product_id
    and tenant_id = p_tenant_id
    and stock + p_delta >= 0
    and (
      auth.uid() is null
      or (public.is_admin() and p_tenant_id = public.current_tenant_id())
    )
  returning *;
$$;

create or replace function public.increment_shift_revenue(
  p_shift_id uuid,
  p_amount numeric,
  p_tenant_id uuid default null
)
returns setof public.shifts
language sql
set search_path = public
as $$
  update public.shifts
  set total_revenue = greatest(0, round((coalesce(total_revenue, 0) + p_amount)::numeric, 2))
  where id = p_shift_id
    and (
      (auth.uid() is null and (p_tenant_id is null or tenant_id = p_tenant_id))
      or (public.is_staff() and tenant_id = public.current_tenant_id() and (p_tenant_id is null or p_tenant_id = public.current_tenant_id()))
    )
  returning *;
$$;

create or replace function public.increment_shift_expenses(
  p_shift_id uuid,
  p_amount numeric,
  p_tenant_id uuid default null
)
returns setof public.shifts
language sql
set search_path = public
as $$
  update public.shifts
  set total_expenses = greatest(0, round((coalesce(total_expenses, 0) + p_amount)::numeric, 2))
  where id = p_shift_id
    and (
      (auth.uid() is null and (p_tenant_id is null or tenant_id = p_tenant_id))
      or (public.is_staff() and tenant_id = public.current_tenant_id() and (p_tenant_id is null or p_tenant_id = public.current_tenant_id()))
    )
  returning *;
$$;

grant execute on function public.decrement_product_stock(uuid, uuid, integer) to authenticated;
grant execute on function public.adjust_product_stock(uuid, uuid, integer) to authenticated;
grant execute on function public.increment_shift_revenue(uuid, numeric, uuid) to authenticated;
grant execute on function public.increment_shift_expenses(uuid, numeric, uuid) to authenticated;

-- ----------------------------------------------------------------------------
-- 18. Waiter & Kitchen Orders (Migration 020)
-- ----------------------------------------------------------------------------
create table if not exists public.kitchen_orders (
  id                uuid primary key default gen_random_uuid(),
  tenant_id         uuid not null references public.tenants(id) on delete cascade,
  session_id        uuid not null references public.sessions(id) on delete cascade,
  order_number      integer not null check (order_number > 0),
  business_date     date not null,
  status            text not null default 'pending'
                    check (status in ('pending', 'preparing', 'ready', 'delivered', 'cancelled')),
  location_label    text,
  notes             text,
  total_amount      numeric(10,2) not null default 0 check (total_amount >= 0),
  client_request_id uuid,
  created_by        uuid references public.users(id) on delete set null,
  preparing_by      uuid references public.users(id) on delete set null,
  ready_by          uuid references public.users(id) on delete set null,
  delivered_by      uuid references public.users(id) on delete set null,
  cancelled_by      uuid references public.users(id) on delete set null,
  cancel_reason     text,
  created_at        timestamptz not null default now(),
  preparing_at      timestamptz,
  ready_at          timestamptz,
  delivered_at      timestamptz,
  cancelled_at      timestamptz,
  updated_at        timestamptz not null default now()
);

create unique index if not exists uq_kitchen_orders_number on public.kitchen_orders(tenant_id, business_date, order_number);
create unique index if not exists uq_kitchen_orders_client_req on public.kitchen_orders(tenant_id, client_request_id) where client_request_id is not null;
create index if not exists idx_kitchen_orders_active on public.kitchen_orders(tenant_id, status) where status in ('pending', 'preparing', 'ready');
create index if not exists idx_kitchen_orders_session on public.kitchen_orders(session_id);
create index if not exists idx_kitchen_orders_tenant_date on public.kitchen_orders(tenant_id, business_date desc, created_at desc);

drop trigger if exists trg_kitchen_orders_updated_at on public.kitchen_orders;
create trigger trg_kitchen_orders_updated_at
  before update on public.kitchen_orders
  for each row execute function public.set_updated_at();

alter table public.kitchen_orders enable row level security;

drop policy if exists "members read kitchen_orders" on public.kitchen_orders;
create policy "members read kitchen_orders"
  on public.kitchen_orders for select to authenticated
  using ( public.is_tenant_member() and tenant_id = public.current_tenant_id() );

drop policy if exists "members write kitchen_orders" on public.kitchen_orders;
create policy "members write kitchen_orders"
  on public.kitchen_orders for all to authenticated
  using ( public.is_tenant_member() and tenant_id = public.current_tenant_id() )
  with check ( public.is_tenant_member() and tenant_id = public.current_tenant_id() );

create table if not exists public.kitchen_order_items (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references public.kitchen_orders(id) on delete cascade,
  tenant_id     uuid not null references public.tenants(id) on delete cascade,
  product_id    uuid not null references public.products(id) on delete restrict,
  product_name  text not null,
  category_id   uuid,
  category_name text,
  quantity      integer not null check (quantity > 0 and quantity <= 99),
  unit_price    numeric(10,2) not null check (unit_price >= 0),
  total_price   numeric(10,2) not null check (total_price >= 0),
  notes         text,
  created_at    timestamptz not null default now()
);

create index if not exists idx_kitchen_order_items_order on public.kitchen_order_items(order_id);
create index if not exists idx_kitchen_order_items_tenant on public.kitchen_order_items(tenant_id);

alter table public.kitchen_order_items enable row level security;

drop policy if exists "members read kitchen_order_items" on public.kitchen_order_items;
create policy "members read kitchen_order_items"
  on public.kitchen_order_items for select to authenticated
  using ( public.is_tenant_member() and tenant_id = public.current_tenant_id() );

drop policy if exists "members write kitchen_order_items" on public.kitchen_order_items;
create policy "members write kitchen_order_items"
  on public.kitchen_order_items for all to authenticated
  using ( public.is_tenant_member() and tenant_id = public.current_tenant_id() )
  with check ( public.is_tenant_member() and tenant_id = public.current_tenant_id() );

alter table public.session_orders
  add column if not exists kitchen_order_item_id uuid references public.kitchen_order_items(id) on delete set null;
create unique index if not exists uq_session_orders_kitchen_item
  on public.session_orders(kitchen_order_item_id) where kitchen_order_item_id is not null;

-- See server/migrations/020_waiter_kitchen_orders.sql for atomic kitchen order RPCs
-- (create_kitchen_order, transition_kitchen_order, deliver_kitchen_order, cancel_kitchen_order).

-- ============================================================================
-- End of complete schema
-- ============================================================================
