-- Publishing products from the inventory to connected stores, and Shopify as a second live store next to WooCommerce
-- (docs/inventory/04-channel-sync.md). Written only by the edge functions (service role) after they checked the caller.

alter table public.sales_channels drop constraint if exists sales_channels_kind_check;
alter table public.sales_channels add constraint sales_channels_kind_check check (kind in ('woocommerce', 'shopify', 'csv'));
-- Shopify keeps stock per location: the one this app's stock goes to (gid://shopify/Location/…).
alter table public.sales_channels
  add column if not exists stock_location text check (stock_location is null or stock_location ~ '^gid://shopify/Location/[0-9]+$');

/* ---------- one publish at a time ---------- */

-- Held while a product is being created in a store, so two taps (or two people) can't create it twice. A claim whose
-- outcome is unknown (the store didn't answer) stays for five minutes; the next try finds the product by its SKU.
create table public.listing_claims (
  channel_id uuid not null references public.sales_channels (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  claimed_at timestamptz not null default now(),
  primary key (channel_id, product_id)
);
create index listing_claims_product on public.listing_claims (product_id);
alter table public.listing_claims enable row level security;
revoke all on public.listing_claims from anon, authenticated;

create or replace function public.claim_listing(p_channel uuid, p_product uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.listing_claims as c (channel_id, product_id) values (p_channel, p_product)
  on conflict (channel_id, product_id) do update set claimed_at = now()
    where c.claimed_at < now() - interval '5 minutes';
  return found;
end $$;
revoke all on function public.claim_listing(uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_listing(uuid, uuid) to service_role;

/* ---------- the store's name in stock notes (these said WooCommerce for every store) ---------- */

create or replace function public.channel_label(p_channel uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case kind when 'shopify' then 'Shopify' when 'woocommerce' then 'WooCommerce' else name end
    from public.sales_channels where id = p_channel;
$$;
revoke all on function public.channel_label(uuid) from public, anon, authenticated;
grant execute on function public.channel_label(uuid) to service_role;

-- The three functions below are unchanged from migration channel_sync except for that name, and that a stock push no
-- longer marks a draft listing live.

create or replace function public.switch_listing_stock(p_owner uuid, p_actor uuid, p_channel uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  l record;
  v_stock numeric;
  v_on_hand numeric;
  v_other int;
  v_read timestamptz;
  v_synced int := 0; v_counted int := 0; v_kept int := 0; v_waiting int := 0; v_unknown int := 0;
begin
  if not exists (select 1 from public.sales_channels where id = p_channel and user_id = p_owner) then
    raise exception 'Unknown store';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'Send at most 500 rows at a time';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    select cl.id, cl.product_id, cl.sync_enabled into l
      from public.channel_listings cl
     where cl.channel_id = p_channel and cl.user_id = p_owner and cl.external_id = r->>'external_id';
    if l.id is null then v_unknown := v_unknown + 1; continue; end if;
    if l.sync_enabled then continue; end if;
    v_stock := case when jsonb_typeof(r->'stock') = 'number' then greatest(0, floor((r->>'stock')::numeric)) end;
    v_read := coalesce((r->>'read_at')::timestamptz, now());
    select coalesce(sum(m.quantity), 0), count(*) filter (where m.client_id is distinct from
             md5('woo-import:' || p_channel || ':' || (r->>'external_id'))::uuid)
      into v_on_hand, v_other
      from public.stock_movements m where m.product_id = l.product_id;

    if v_other > 0 then
      -- Already worked on here: this app's count wins.
      v_kept := v_kept + 1;
      if v_stock is not null and v_stock <> v_on_hand then
        insert into public.sync_events (user_id, channel_id, product_id, kind, message, detail, dedupe)
        values (p_owner, p_channel, l.product_id, 'switch_diff',
                format('The store showed %s, this app has %s. The store will be set to %s.', trim_scale(v_stock), trim_scale(v_on_hand), trim_scale(v_on_hand)),
                jsonb_build_object('store', v_stock, 'app', v_on_hand), 'switch:' || l.id)
        on conflict do nothing;
      end if;
    elsif v_stock is not null then
      if v_stock <> v_on_hand then
        insert into public.stock_movements (client_id, user_id, product_id, kind, quantity, counted, note, created_by, occurred_at)
        values (md5('woo-switch:' || l.id)::uuid, p_owner, l.product_id, 'count', 0, v_stock,
                'Stock in ' || public.channel_label(p_channel) || ' at switch-over', p_actor, v_read)
        on conflict (client_id) do nothing;
        v_counted := v_counted + 1;
      end if;
    else
      v_waiting := v_waiting + 1;
      continue;
    end if;
    update public.channel_listings
       set sync_enabled = true, stock_from = v_read, dirty_at = now(), push_attempts = 0, next_push_at = null, last_error = null
     where id = l.id;
    v_synced := v_synced + 1;
  end loop;
  return jsonb_build_object('synced', v_synced, 'counted', v_counted, 'kept', v_kept, 'waiting', v_waiting, 'unknown', v_unknown);
end $$;

create or replace function public.post_channel_orders(p_owner uuid, p_channel uuid, p_rows jsonb)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r jsonb;
  l record;
  v_qty numeric;
  v_sale uuid;
  v_on_hand numeric;
  v_sold int := 0; v_restocked int := 0; v_short int := 0;
  v_label text;
begin
  if not exists (select 1 from public.sales_channels where id = p_channel and user_id = p_owner) then
    raise exception 'Unknown store';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 2000 then
    raise exception 'Send at most 2000 rows at a time';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    select cl.id, cl.product_id, cl.stock_from into l
      from public.channel_listings cl
     where cl.channel_id = p_channel and cl.user_id = p_owner and cl.external_id = r->>'external_id' and cl.sync_enabled;
    if l.id is null or l.stock_from is null or (r->>'at')::timestamptz <= l.stock_from then continue; end if;
    v_qty := abs(coalesce((r->>'quantity')::numeric, 0));
    if v_qty = 0 then continue; end if;
    v_sale := md5('woo-sale:' || p_channel || ':' || (r->>'order_id') || ':' || (r->>'external_id'))::uuid;
    v_label := public.channel_label(p_channel) || ' order ' || case when r->>'order_number' like '#%' then '' else '#' end || coalesce(nullif(r->>'order_number', ''), r->>'order_id');

    if r->>'state' = 'sold' then
      insert into public.stock_movements (client_id, user_id, product_id, kind, quantity, note, occurred_at)
      values (v_sale, p_owner, l.product_id, 'sale', -v_qty, v_label, (r->>'at')::timestamptz)
      on conflict (client_id) do nothing;
      if found then
        v_sold := v_sold + 1;
        select coalesce(sum(quantity), 0) into v_on_hand from public.stock_movements where product_id = l.product_id;
        if v_on_hand < 0 then
          insert into public.sync_events (user_id, channel_id, product_id, kind, message, detail, dedupe)
          values (p_owner, p_channel, l.product_id, 'short',
                  format('%s sold more than you have: %s on hand now.', v_label, trim_scale(v_on_hand)),
                  jsonb_build_object('order', r->>'order_id', 'on_hand', v_on_hand), 'short:' || v_sale)
          on conflict do nothing;
          v_short := v_short + 1;
        end if;
      end if;
    elsif r->>'state' = 'void' and exists (select 1 from public.stock_movements where client_id = v_sale) then
      insert into public.stock_movements (client_id, user_id, product_id, kind, quantity, note, occurred_at)
      values (md5('woo-void:' || p_channel || ':' || (r->>'order_id') || ':' || (r->>'external_id'))::uuid, p_owner,
              l.product_id, 'return',
              (select -quantity from public.stock_movements where client_id = v_sale),
              v_label || ' was cancelled', now())
      on conflict (client_id) do nothing;
      if found then v_restocked := v_restocked + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('sold', v_sold, 'restocked', v_restocked, 'short', v_short);
end $$;

create or replace function public.mark_listings_pushed(p_owner uuid, p_rows jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_attempts int; v_product uuid; v_channel uuid;
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then
    raise exception 'Send at most 500 rows at a time';
  end if;
  for r in select * from jsonb_array_elements(p_rows) loop
    if coalesce(r->>'error', '') = '' then
      update public.channel_listings
         set qty_published = (r->>'quantity')::numeric, last_pushed_at = now(), last_error = null, push_attempts = 0,
             next_push_at = null, status = case when status = 'draft' then 'draft' else 'live' end,
             dirty_at = case when dirty_at = (r->>'dirty_at')::timestamptz then null else dirty_at end
       where id = (r->>'id')::uuid and user_id = p_owner;
    else
      update public.channel_listings
         set last_error = left(r->>'error', 300), push_attempts = push_attempts + 1,
             next_push_at = now() + least(interval '6 hours', interval '1 minute' * power(2, least(push_attempts + 1, 10)))
       where id = (r->>'id')::uuid and user_id = p_owner
      returning push_attempts, product_id, channel_id into v_attempts, v_product, v_channel;
      if v_attempts = 3 then
        insert into public.sync_events (user_id, channel_id, product_id, kind, message, detail)
        values (p_owner, v_channel, v_product, 'push_error',
                'The store refused the stock update: ' || left(r->>'error', 300), jsonb_build_object('listing', r->>'id'));
      end if;
    end if;
  end loop;
end $$;
