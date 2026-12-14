-- Master inventory (design: docs/inventory/03-master-inventory.md). This app is the source of truth for stock:
-- every change is an append-only movement in stock_movements, and on hand is their sum. Channels (WooCommerce,
-- eBay…) receive quantities from here in a later phase. Team access gets a new "inventory" area.

/* ---------- team area: inventory ---------- */

-- Members invited before this area existed have no "inventory" key: that reads as no access.
create or replace function public.valid_permissions(p jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(p) = 'object'
    and coalesce(p->>'receipts', '') in ('none', 'view', 'edit')
    and coalesce(p->>'reports', '') in ('none', 'view', 'edit')
    and coalesce(p->>'settings', '') in ('none', 'view', 'edit')
    and coalesce(p->>'team', '') in ('none', 'edit')
    and coalesce(p->>'inventory', 'none') in ('none', 'view', 'edit')
$$;

/* ---------- category templates (shared, read-only) ---------- */

-- What identifies an item of each collectible type, its condition scale and what to read from a photo.
create table public.category_templates (
  key           text primary key check (key ~ '^[a-z][a-z0-9_]{1,30}$'),
  name          text not null,
  -- [{ "key": "series", "label": "Series" }, …]: shown on the product form, stored in products.attributes
  fields        jsonb not null default '[]',
  conditions    text[] not null,
  -- The printed number that tells apart products sharing one barcode (toy #, card #, box #…)
  id_label      text,
  photo_hint    text not null default '',
  position      integer not null default 0
);
alter table public.category_templates enable row level security;
create policy "templates read" on public.category_templates for select to authenticated using (true);
revoke all on public.category_templates from anon;
revoke insert, update, delete on public.category_templates from authenticated;

insert into public.category_templates (key, name, fields, conditions, id_label, photo_hint, position) values
  ('diecast', 'Die-cast',
   '[{"key":"casting","label":"Casting"},{"key":"series","label":"Series"},{"key":"series_number","label":"Series #"},{"key":"collector_number","label":"Collector #"},{"key":"year","label":"Year"},{"key":"color","label":"Color"},{"key":"wheels","label":"Wheels"},{"key":"scale","label":"Scale"}]',
   array['Mint card', 'Soft corners', 'Creased card', 'Cracked blister', 'Loose – mint', 'Loose – play wear'],
   'Toy #',
   'Die-cast car on a blister card (Hot Wheels, Matchbox, M2, Greenlight, Johnny Lightning, Mini GT…). The toy number (e.g. HKG47) is printed small on the front or back of the card; series name and number (e.g. J-Imports 3/10) and the collector number (e.g. 123/250) are on the front. Chase signs: a Treasure Hunt flame-in-circle logo on the card or car, Real Riders rubber tires, Spectraflame paint, a "TH" or "$TH" mark, a chase or "1 of N" sticker, a green or gold chase base.',
   0),
  ('tcg_single', 'Trading card',
   '[{"key":"set","label":"Set"},{"key":"card_number","label":"Card #"},{"key":"finish","label":"Finish / parallel"},{"key":"language","label":"Language"},{"key":"year","label":"Year"}]',
   array['Near mint', 'Lightly played', 'Moderately played', 'Heavily played', 'Damaged', 'Graded'],
   'Card #',
   'A single trading card (Pokémon, sports, Magic, One Piece…), raw or in a grading slab. Read the set symbol or name and the card number (e.g. 125/198). For a slab, read the grader, grade and certification number from the label. Chase signs: holo, reverse holo, refractor, numbered parallel (e.g. 12/99), alternate art.',
   1),
  ('tcg_sealed', 'Sealed trading card product',
   '[{"key":"set","label":"Set"},{"key":"product_type","label":"Product type"},{"key":"language","label":"Language"}]',
   array['Sealed', 'Damaged seal', 'Opened'],
   null,
   'Sealed trading card product: booster box, elite trainer box, blister, tin or pack. Read the set name, product type and language.',
   2),
  ('funko', 'Funko Pop',
   '[{"key":"line","label":"Line"},{"key":"box_number","label":"Box #"},{"key":"exclusive","label":"Exclusive sticker"}]',
   array['Mint box', 'Minor box wear', 'Damaged box', 'Out of box'],
   'Box #',
   'A Funko Pop in its box. Read the box number (top right of the front), the line (e.g. Pop! Animation) and any exclusive sticker. Chase signs: a "Chase" or "Limited Edition Chase" sticker, glow-in-the-dark or flocked variants.',
   3),
  ('lego', 'LEGO',
   '[{"key":"set_number","label":"Set #"},{"key":"theme","label":"Theme"},{"key":"year","label":"Year"}]',
   array['Sealed', 'Opened – complete', 'Opened – incomplete'],
   'Set #',
   'A LEGO set box. Read the set number and theme.',
   4),
  ('comic', 'Comic book',
   '[{"key":"title_name","label":"Title"},{"key":"issue","label":"Issue #"},{"key":"cover","label":"Cover / variant"},{"key":"printing","label":"Printing"}]',
   array['Near mint', 'Very fine', 'Fine', 'Very good', 'Good', 'Graded'],
   'Issue #',
   'A comic book, raw or slabbed. Read the title, issue number, cover letter or variant and printing. For a slab, read the grader, grade and certification number.',
   5),
  ('generic', 'Other collectible',
   '[{"key":"line","label":"Line"},{"key":"item_number","label":"Item #"},{"key":"year","label":"Year"}]',
   array['New', 'Damaged packaging', 'Used'],
   'Item #',
   'A collectible in its packaging. Read the brand, product name and any item or model number.',
   9);

/* ---------- locations ---------- */

create table public.locations (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  name       text not null check (length(trim(name)) between 1 and 60),
  code       text check (code is null or length(code) between 1 and 40), -- a scannable label
  created_at timestamptz not null default now(),
  unique (user_id, name)
);

/* ---------- products ---------- */

create table public.products (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  business_id    uuid references public.businesses (id) on delete set null,
  sku            text not null check (length(trim(sku)) between 1 and 100),
  title          text not null check (length(trim(title)) between 1 and 200),
  template       text not null default 'generic' references public.category_templates (key),
  brand          text check (brand is null or length(brand) <= 80),
  mpn            text check (mpn is null or length(mpn) <= 80),
  variant        text check (variant is null or length(variant) <= 80),   -- Treasure Hunt, Holo, Chase, error…
  is_chase       boolean not null default false,
  condition      text check (condition is null or length(condition) <= 60), -- from the template's scale
  condition_note text check (condition_note is null or length(condition_note) <= 500),
  grade          jsonb check (grade is null or jsonb_typeof(grade) = 'object'), -- {grader, grade, cert}
  attributes     jsonb not null default '{}' check (jsonb_typeof(attributes) = 'object'),
  description    text,
  image_url      text check (image_url is null or image_url ~ '^https://'),
  cost_override  numeric(12, 4) check (cost_override is null or cost_override >= 0),
  list_price     numeric(12, 2) check (list_price is null or list_price >= 0),
  archived_at    timestamptz,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create unique index products_user_sku on public.products (user_id, upper(sku));
create index products_user_idx on public.products (user_id, created_at desc);

-- Barcodes and printed numbers. Not unique: die-cast case mixes print one UPC on every car.
create table public.product_identifiers (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  kind       text not null check (kind in ('gtin', 'mpn', 'asin', 'epid', 'store_sku', 'cert', 'custom')),
  value      text not null check (length(value) between 1 and 80),
  unique (product_id, kind, value)
);
create index product_identifiers_lookup on public.product_identifiers (user_id, kind, value);

/* ---------- acquisitions (lots, trades, shows… and receipts) ---------- */

create table public.acquisitions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  business_id uuid references public.businesses (id) on delete set null,
  kind        text not null check (kind in ('receipt', 'lot', 'trade', 'show', 'estate', 'other')),
  receipt_id  uuid references public.receipts (id) on delete set null,
  source      text check (source is null or length(source) <= 120),
  total_cost  numeric(12, 2) not null check (total_cost >= 0),
  allocation  text not null default 'by_value' check (allocation in ('equal', 'by_value', 'manual')),
  acquired_on date not null default current_date,
  note        text check (note is null or length(note) <= 500),
  created_at  timestamptz not null default now()
);
create index acquisitions_user_idx on public.acquisitions (user_id, acquired_on desc);

/* ---------- the stock ledger ---------- */

create table public.stock_movements (
  id             uuid primary key default gen_random_uuid(),
  -- Set by the scanner's offline queue, so replaying a scan never adds it twice.
  client_id      uuid unique,
  user_id        uuid not null references auth.users (id) on delete cascade,
  product_id     uuid not null references public.products (id) on delete cascade,
  location_id    uuid references public.locations (id) on delete set null,
  kind           text not null check (kind in
                   ('receive', 'sale', 'return', 'adjust', 'count', 'transfer_out', 'transfer_in', 'damage', 'personal')),
  quantity       numeric(12, 3) not null, -- signed: + in, − out; for a count, the difference it made
  counted        numeric(12, 3),          -- count only: what was on the shelf
  unit_cost      numeric(12, 4) check (unit_cost is null or unit_cost >= 0),
  line_item_id   uuid references public.line_items (id) on delete set null,
  acquisition_id uuid references public.acquisitions (id) on delete set null,
  sales_line_id  uuid references public.sales_lines (id) on delete set null,
  note           text check (note is null or length(note) <= 500),
  created_by     uuid references auth.users (id) on delete set null default auth.uid(),
  occurred_at    timestamptz not null default now(),
  created_at     timestamptz not null default now(),
  check (case
    when kind in ('receive', 'return', 'transfer_in') then quantity > 0
    when kind in ('sale', 'damage', 'personal', 'transfer_out') then quantity < 0
    when kind = 'count' then counted is not null and counted >= 0
    else quantity <> 0 end),
  check (unit_cost is null or kind in ('receive', 'return', 'transfer_in'))
);
create index stock_movements_product on public.stock_movements (product_id, occurred_at);
create index stock_movements_user on public.stock_movements (user_id, occurred_at desc);
create unique index stock_movements_sales_line on public.stock_movements (sales_line_id) where sales_line_id is not null;

/* ---------- views ---------- */

-- One row per product: on hand, average cost of what was received, value and age.
create view public.inventory_on_hand with (security_invoker = true) as
select
  p.id as product_id, p.user_id,
  coalesce(sum(m.quantity), 0)::numeric(14, 3) as on_hand,
  case when sum(m.quantity) filter (where m.unit_cost is not null) > 0
    then round(sum(m.quantity * m.unit_cost) filter (where m.unit_cost is not null)
             / sum(m.quantity) filter (where m.unit_cost is not null), 4)
  end as avg_cost,
  min(m.occurred_at) filter (where m.kind = 'receive') as first_received_at,
  max(m.occurred_at) filter (where m.kind = 'count') as last_counted_at,
  max(m.occurred_at) as last_movement_at
from public.products p
left join public.stock_movements m on m.product_id = p.id
group by p.id, p.user_id;
grant select on public.inventory_on_hand to authenticated;

-- On hand per product per location (movements with no location count as "unassigned").
create view public.inventory_by_location with (security_invoker = true) as
select m.user_id, m.product_id, m.location_id, sum(m.quantity)::numeric(14, 3) as on_hand
from public.stock_movements m
group by m.user_id, m.product_id, m.location_id
having sum(m.quantity) <> 0;
grant select on public.inventory_by_location to authenticated;

/* ---------- shared barcode cache (service role only) ---------- */

-- Product facts from external lookups, shared by every account: never who scanned or what they paid.
create table public.barcode_cache (
  gtin       text not null check (gtin ~ '^[0-9]{14}$'),
  provider   text not null,
  payload    jsonb not null,
  fetched_at timestamptz not null default now(),
  primary key (gtin, provider)
);
alter table public.barcode_cache enable row level security;
revoke all on public.barcode_cache from anon, authenticated;

/** Daily cap on paid barcode lookups and photo reads, counted apart from receipt captures. Service role only. */
create or replace function public.take_lookup_quota(p_user uuid, p_limit int) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_used int;
begin
  perform pg_advisory_xact_lock(hashtextextended('lookup_quota:' || p_user::text, 0));
  select count(*) into v_used from public.capture_log
    where user_id = p_user and source = 'lookup' and created_at > now() - interval '24 hours';
  if v_used >= p_limit then
    return false;
  end if;
  insert into public.capture_log (user_id, source) values (p_user, 'lookup');
  return true;
end $$;
revoke all on function public.take_lookup_quota(uuid, int) from public, anon, authenticated;
grant execute on function public.take_lookup_quota(uuid, int) to service_role;

-- take_capture_quota counts every source; keep lookups out of the receipt cap.
create or replace function public.take_capture_quota(p_user uuid, p_source text, p_limit int) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_used int;
begin
  perform pg_advisory_xact_lock(hashtextextended('capture_quota:' || p_user::text, 0));
  delete from public.capture_log where user_id = p_user and created_at < now() - interval '2 days';
  select count(*) into v_used from public.capture_log
    where user_id = p_user and source <> 'lookup' and created_at > now() - interval '24 hours';
  if v_used >= p_limit then
    return false;
  end if;
  insert into public.capture_log (user_id, source) values (p_user, left(p_source, 20));
  return true;
end $$;
revoke all on function public.take_capture_quota(uuid, text, int) from public, anon, authenticated;
grant execute on function public.take_capture_quota(uuid, text, int) to service_role;

/* ---------- row-level security ---------- */

alter table public.locations           enable row level security;
alter table public.products            enable row level security;
alter table public.product_identifiers enable row level security;
alter table public.acquisitions        enable row level security;
alter table public.stock_movements     enable row level security;

do $$
declare
  t text;
begin
  foreach t in array array['locations', 'products', 'product_identifiers', 'acquisitions', 'stock_movements'] loop
    execute format('create policy "inventory read" on public.%I for select using (public.can_access(user_id, ''inventory'', ''view''))', t);
    if t = 'stock_movements' then
      -- The ledger is append-only: corrections are new adjust or count movements.
      execute format('create policy "inventory insert" on public.%I for insert with check (public.can_access(user_id, ''inventory'', ''edit''))', t);
    else
      execute format('create policy "inventory write" on public.%I for all using (public.can_access(user_id, ''inventory'', ''edit'')) with check (public.can_access(user_id, ''inventory'', ''edit''))', t);
    end if;
    if to_regprocedure('public.mfa_satisfied()') is not null then
      execute format(
        'create policy "two-step sign-in" on public.%I as restrictive for all to authenticated
           using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()))', t);
    end if;
  end loop;
end $$;

revoke all on public.locations, public.products, public.product_identifiers, public.acquisitions, public.stock_movements
  from anon;
revoke update, delete on public.stock_movements from authenticated;

/* ---------- every row stays within one account ---------- */

create or replace function public.check_inventory_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- Each table's fields are only touched in its own branch (PL/pgSQL resolves new.x eagerly).
  if tg_table_name in ('products', 'acquisitions') then
    if new.business_id is not null and not exists (
      select 1 from public.businesses b where b.id = new.business_id and b.user_id = new.user_id
    ) then raise exception 'That business belongs to another account'; end if;
    if tg_table_name = 'acquisitions' then
      if new.receipt_id is not null and not exists (
        select 1 from public.receipts r where r.id = new.receipt_id and r.user_id = new.user_id
      ) then raise exception 'That receipt belongs to another account'; end if;
    end if;
  elsif tg_table_name = 'product_identifiers' then
    if not exists (select 1 from public.products p where p.id = new.product_id and p.user_id = new.user_id) then
      raise exception 'That product belongs to another account';
    end if;
  elsif tg_table_name = 'stock_movements' then
    if not exists (select 1 from public.products p where p.id = new.product_id and p.user_id = new.user_id) then
      raise exception 'That product belongs to another account';
    end if;
    if new.location_id is not null and not exists (
      select 1 from public.locations l where l.id = new.location_id and l.user_id = new.user_id
    ) then raise exception 'That location belongs to another account'; end if;
    if new.acquisition_id is not null and not exists (
      select 1 from public.acquisitions a where a.id = new.acquisition_id and a.user_id = new.user_id
    ) then raise exception 'That purchase belongs to another account'; end if;
    if new.line_item_id is not null and not exists (
      select 1 from public.line_items li where li.id = new.line_item_id and li.user_id = new.user_id
    ) then raise exception 'That receipt line belongs to another account'; end if;
    if new.sales_line_id is not null and not exists (
      select 1 from public.sales_lines sl where sl.id = new.sales_line_id and sl.user_id = new.user_id
    ) then raise exception 'That sale belongs to another account'; end if;
    -- A count records what was on the shelf; its quantity is the difference from the ledger.
    if new.kind = 'count' then
      new.quantity := new.counted - coalesce((
        select sum(m.quantity) from public.stock_movements m
        where m.product_id = new.product_id
          and m.location_id is not distinct from new.location_id
      ), 0);
    end if;
    -- Recorded by the person signed in, not whoever the client says.
    new.created_by := coalesce((select auth.uid()), new.created_by);
  end if;
  return new;
end $$;
revoke all on function public.check_inventory_owner() from public, anon, authenticated;

create trigger products_owner before insert or update on public.products
  for each row execute function public.check_inventory_owner();
create trigger product_identifiers_owner before insert or update on public.product_identifiers
  for each row execute function public.check_inventory_owner();
create trigger acquisitions_owner before insert or update on public.acquisitions
  for each row execute function public.check_inventory_owner();
create trigger stock_movements_owner before insert on public.stock_movements
  for each row execute function public.check_inventory_owner();

-- Serialize counts per product so two phones counting the same shelf can't both compute from the same total.
create or replace function public.lock_product_for_count() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind = 'count' then
    perform pg_advisory_xact_lock(hashtextextended('stock:' || new.product_id::text, 0));
  end if;
  return new;
end $$;
revoke all on function public.lock_product_for_count() from public, anon, authenticated;
create trigger stock_movements_count_lock before insert on public.stock_movements
  for each row execute function public.lock_product_for_count();
