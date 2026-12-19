-- Stock sync: this app's stock becomes what each connected store shows (docs/inventory/04-channel-sync.md).
-- WooCommerce first. Nothing is pushed until the owner switches a store over; the channel-sync function (service role)
-- does every write below after checking the caller may edit inventory in the account.

/* ---------- per store ---------- */

-- off: not switched over · on: stock is pushed · paused: orders still come in, nothing is pushed.
alter table public.sales_channels
  add column if not exists stock_sync text not null default 'off' check (stock_sync in ('off', 'on', 'paused')),
  add column if not exists switched_over_at timestamptz,
  -- Orders changed after this have been turned into stock movements.
  add column if not exists stock_orders_through timestamptz,
  add column if not exists stock_checked_at timestamptz;

/* ---------- per listing ---------- */

alter table public.channel_listings
  -- Stock changed here and the store hasn't been told yet.
  add column if not exists dirty_at timestamptz,
  -- When the store's own stock was taken over: its orders from then on become sales here.
  add column if not exists stock_from timestamptz,
  add column if not exists push_attempts int not null default 0,
  add column if not exists next_push_at timestamptz;
create index if not exists channel_listings_dirty on public.channel_listings (channel_id) where dirty_at is not null;

-- Any stock change marks the product's synced listings for a push.
create or replace function public.mark_listings_dirty() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.channel_listings set dirty_at = now()
   where product_id = new.product_id and sync_enabled;
  return null;
end $$;
revoke all on function public.mark_listings_dirty() from public, anon, authenticated;
create trigger stock_movements_mark_dirty after insert on public.stock_movements
  for each row execute function public.mark_listings_dirty();

/* ---------- problems inbox ---------- */

create table public.sync_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  channel_id  uuid references public.sales_channels (id) on delete cascade,
  product_id  uuid references public.products (id) on delete cascade,
  -- drift: someone changed stock in the store · short: sold more than on hand · push_error: the store refused an update
  -- · switch_diff: at switch-over the store's number differed from a product already counted here
  kind        text not null check (kind in ('drift', 'short', 'push_error', 'switch_diff')),
  message     text not null check (length(message) <= 500),
  detail      jsonb not null default '{}',
  dedupe      text,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index sync_events_dedupe on public.sync_events (user_id, dedupe) where dedupe is not null;
create index sync_events_open on public.sync_events (user_id, created_at desc) where resolved_at is null;

alter table public.sync_events enable row level security;
create policy "inventory read" on public.sync_events for select using (public.can_access(user_id, 'inventory', 'view'));
create policy "two-step sign-in" on public.sync_events as restrictive for all to authenticated
  using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()));
revoke all on public.sync_events from anon, authenticated;
grant select on public.sync_events to authenticated;

/* ---------- switch-over ---------- */

/*
 * Takes over one page of a store's stock. p_rows: [{ external_id, stock (number, or null when the store doesn't track
 * it), read_at }]. For each listing on the channel that isn't synced yet:
 *   - the store tracks stock and the product has no movements here but its import → a count to the store's number;
 *   - the product was already scanned or counted here → this app's number stays, and any difference is listed;
 *   - the store doesn't track stock and nothing was counted here → left off until it's counted.
 * Synced listings are marked dirty so the first push also turns on stock tracking in the store.
 */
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
                'Stock in WooCommerce at switch-over', p_actor, v_read)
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
revoke all on function public.switch_listing_stock(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.switch_listing_stock(uuid, uuid, uuid, jsonb) to service_role;

-- After the store is switched over: listings added later (a new import) or counted later join the sync.
create or replace function public.enable_ready_listings(p_owner uuid, p_channel uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  update public.channel_listings cl
     set sync_enabled = true, dirty_at = now(),
         stock_from = case when cl.created_at > c.switched_over_at then cl.created_at else now() end
    from public.sales_channels c
   where c.id = p_channel and c.user_id = p_owner and c.stock_sync <> 'off'
     and cl.channel_id = c.id and not cl.sync_enabled
     and exists (select 1 from public.stock_movements m where m.product_id = cl.product_id);
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.enable_ready_listings(uuid, uuid) from public, anon, authenticated;
grant execute on function public.enable_ready_listings(uuid, uuid) to service_role;

/* ---------- store orders → stock ---------- */

/*
 * Turns store order lines into stock movements. p_rows: [{ order_id, order_number, external_id, quantity, state, at }]
 * where state is "sold" (paid) or "void" (cancelled or failed) and at is when the order was placed. Only listings that
 * are synced count, and only orders placed after the listing's stock was taken over (the store's number already
 * included earlier ones). A void order puts back only what it took. Running it twice changes nothing.
 */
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
    v_label := 'WooCommerce order #' || coalesce(nullif(r->>'order_number', ''), r->>'order_id');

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
revoke all on function public.post_channel_orders(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_channel_orders(uuid, uuid, jsonb) to service_role;

/* ---------- pushes ---------- */

/*
 * Records what a push did. p_rows: [{ id, dirty_at, quantity, error }]. A success clears dirty only if no stock changed
 * since the push read it; a failure waits longer each time (2, 4, 8… minutes, at most 6 hours) and is listed once it
 * has failed three times.
 */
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
             next_push_at = null, status = 'live',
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
revoke all on function public.mark_listings_pushed(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.mark_listings_pushed(uuid, jsonb) to service_role;
