-- Channel listings: which product in the master inventory each store listing (a Woo product, later an eBay offer…)
-- belongs to, plus the one-time import that builds the inventory from a WooCommerce store.
-- Design: docs/inventory/04-channel-sync.md ("Switching WooCommerce over").

create table public.channel_listings (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  product_id     uuid not null references public.products (id) on delete cascade,
  channel_id     uuid not null references public.sales_channels (id) on delete cascade,
  external_id    text not null check (length(external_id) between 1 and 100), -- Woo product id, or "parent:variation"
  external_sku   text check (external_sku is null or length(external_sku) <= 100), -- the SKU the channel shows
  status         text not null default 'draft' check (status in ('draft', 'queued', 'live', 'ended', 'error')),
  price          numeric(12, 2) check (price is null or price >= 0),
  qty_published  numeric(12, 3),
  qty_rule       jsonb not null default '{"mode":"all"}' check (jsonb_typeof(qty_rule) = 'object'),
  -- Nothing is pushed to a channel until its cutover turns this on.
  sync_enabled   boolean not null default false,
  last_pushed_at timestamptz,
  last_error     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (channel_id, external_id)
);
create index channel_listings_product on public.channel_listings (product_id);
create index channel_listings_user on public.channel_listings (user_id);

alter table public.channel_listings enable row level security;
create policy "inventory read" on public.channel_listings for select using (public.can_access(user_id, 'inventory', 'view'));
create policy "inventory write" on public.channel_listings for all
  using (public.can_access(user_id, 'inventory', 'edit')) with check (public.can_access(user_id, 'inventory', 'edit'));
create policy "two-step sign-in" on public.channel_listings as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));
revoke all on public.channel_listings from anon;

create or replace function public.check_listing_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.products p where p.id = new.product_id and p.user_id = new.user_id) then
    raise exception 'That product belongs to another account';
  end if;
  if not exists (select 1 from public.sales_channels c where c.id = new.channel_id and c.user_id = new.user_id) then
    raise exception 'That store belongs to another account';
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function public.check_listing_owner() from public, anon, authenticated;
create trigger channel_listings_owner before insert or update on public.channel_listings
  for each row execute function public.check_listing_owner();

/*
 * Imports up to 250 store products into the inventory in one transaction. Called by the woo-catalog function (service
 * role) after it checked the caller may edit inventory in p_owner's account. Each row is
 *   { external_id, action: "create" | "link", product_id?, sku, title, template, brand, mpn, variant, is_chase,
 *     attributes: {…}, image_url, price, opening, cost, gtin, woo_sku, live }
 * "create" makes the product, its barcode and MPN, and an opening stock movement (a receive at Woo's cost when Woo
 * knows it, else a count); "link" fills only the blank details of a product you already have. Either way the Woo
 * listing is linked. Rows already linked are skipped, so running it twice changes nothing.
 */
create or replace function public.import_channel_products(p_owner uuid, p_actor uuid, p_channel uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r        jsonb;
  v_pid    uuid;
  v_attrs  jsonb;
  v_open   numeric;
  v_cost   numeric;
  created  int := 0;
  linked   int := 0;
  skipped  int := 0;
  stocked  int := 0;
  taken    text[] := '{}';
begin
  if not exists (select 1 from public.sales_channels c where c.id = p_channel and c.user_id = p_owner) then
    raise exception 'Unknown store';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 250 then
    raise exception 'Send at most 250 rows at a time';
  end if;

  for r in select value from jsonb_array_elements(p_rows) loop
    if exists (select 1 from public.channel_listings l where l.channel_id = p_channel and l.external_id = r->>'external_id') then
      skipped := skipped + 1;
      continue;
    end if;
    v_pid := null;
    -- Only the seven details' attributes and scale, blanks dropped.
    select coalesce(jsonb_object_agg(key, value), '{}') into v_attrs
      from jsonb_each(coalesce(r->'attributes', '{}'))
      where key in ('manufacturer', 'collection', 'series', 'year', 'scale')
        and jsonb_typeof(value) = 'string' and length(trim(value #>> '{}')) between 1 and 120;

    if r->>'action' = 'link' then
      update public.products p set
        brand      = coalesce(nullif(p.brand, ''), nullif(r->>'brand', '')),
        mpn        = coalesce(nullif(p.mpn, ''), nullif(r->>'mpn', '')),
        attributes = v_attrs || p.attributes,               -- what you already entered wins
        image_url  = coalesce(p.image_url, nullif(r->>'image_url', '')),
        list_price = coalesce(p.list_price, (r->>'price')::numeric),
        updated_at = now()
      where p.id = (r->>'product_id')::uuid and p.user_id = p_owner
      returning p.id into v_pid;
      if v_pid is null then
        skipped := skipped + 1;
        continue;
      end if;
      linked := linked + 1;
    else
      insert into public.products (user_id, sku, title, template, brand, mpn, variant, is_chase, attributes, image_url, list_price)
      values (
        p_owner, r->>'sku', left(r->>'title', 200),
        coalesce((select t.key from public.category_templates t where t.key = r->>'template'), 'generic'),
        nullif(left(r->>'brand', 80), ''), nullif(left(r->>'mpn', 80), ''), nullif(left(r->>'variant', 80), ''),
        coalesce((r->>'is_chase')::boolean, false), v_attrs,
        case when r->>'image_url' ~ '^https://' then r->>'image_url' end,
        (r->>'price')::numeric
      )
      on conflict (user_id, upper(sku)) do nothing
      returning id into v_pid;
      if v_pid is null then
        -- Someone added that SKU since the review: report it instead of guessing which product it is.
        taken := taken || (r->>'sku');
        skipped := skipped + 1;
        continue;
      end if;
      created := created + 1;

      insert into public.product_identifiers (user_id, product_id, kind, value)
      select p_owner, v_pid, x.kind, x.value from (values
        ('gtin', case when r->>'gtin' ~ '^[0-9]{14}$' then r->>'gtin' end),
        ('mpn', nullif(left(r->>'mpn', 80), '')),
        ('store_sku', case when upper(r->>'woo_sku') <> upper(r->>'sku') then left(r->>'woo_sku', 80) end)
      ) as x(kind, value)
      where x.value is not null
      on conflict do nothing;

      v_open := greatest(coalesce((r->>'opening')::numeric, 0), 0);
      v_cost := (r->>'cost')::numeric;
      if v_open > 0 then
        insert into public.stock_movements (client_id, user_id, product_id, kind, quantity, counted, unit_cost, note, created_by)
        values (
          md5('woo-import:' || p_channel || ':' || (r->>'external_id'))::uuid, p_owner, v_pid,
          case when v_cost > 0 then 'receive' else 'count' end,
          v_open, case when v_cost > 0 then null else v_open end, case when v_cost > 0 then v_cost end,
          'Opening stock from WooCommerce', p_actor
        )
        on conflict (client_id) do nothing;
        stocked := stocked + 1;
      end if;
    end if;

    insert into public.channel_listings (user_id, product_id, channel_id, external_id, external_sku, status, price, qty_published)
    values (
      p_owner, v_pid, p_channel, r->>'external_id', nullif(left(r->>'woo_sku', 100), ''),
      case when coalesce((r->>'live')::boolean, true) then 'live' else 'draft' end,
      (r->>'price')::numeric, (r->>'opening')::numeric
    );
  end loop;

  return jsonb_build_object('created', created, 'linked', linked, 'skipped', skipped, 'stocked', stocked, 'taken', to_jsonb(taken));
end $$;
revoke all on function public.import_channel_products(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.import_channel_products(uuid, uuid, uuid, jsonb) to service_role;
