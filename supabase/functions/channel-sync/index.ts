// Keeps a WooCommerce store's stock equal to this app's (docs/inventory/04-channel-sync.md, "Switching WooCommerce
// over"). POST (user JWT, inventory edit). Any body may include account: the owner id when working in an account you
// were invited to.
//   { action: "status" }                          → { stores: [...], events: [...] }
//   { action: "check_write", channel }            → { ok }            the saved keys may change products
//   { action: "rekey", channel, key, secret }     → { ok }            save Read/Write keys (also needs Sales edit)
//   { action: "switch_page", channel, page }      → { synced, counted, kept, waiting, unknown, page, totalPages }
//   { action: "switch_finish", channel }          → { ok }            from now on, stock here is what the store shows
//   { action: "sync", channel? }                  → { sold, restocked, short, enabled, pushed, failed, more }
//       New store orders become sales here first, then changed stock is pushed. The app calls it after stock changes.
//   { action: "check_page", channel, page }       → { drift, page, totalPages }   finds stock someone changed in the store
//   { action: "pause" | "resume", channel }       → { ok }
//   { action: "resolve", event }                  → { ok }
//   { action: "auto", channel, on }               → { ok }            turn the 5-minute schedule on or off for a store
// The pg_cron schedule calls { action: "cron" } with the x-cron-secret header instead of a user token: it syncs every
// switched-over store with automatic sync on, in every account. (So the gateway's JWT check is off for this function;
// every other request is checked here with userFromRequest.)
import { accountFor, adminClient, corsHeaders, json, publicError, userFromRequest, UserError } from "../_shared/utils.ts";
import { validKeys } from "../_shared/woo.ts";
import { StoreError, wooGet, wooSend } from "../_shared/woo_http.ts";
import { batchBody, batchResults, orderStockRows, publishedQty, pushBatches, storeStock, type OrderStockRow, type QtyRule, type WooStockOrder } from "../_shared/channel_sync.ts";

const PRODUCT_PAGE = 100;
const ORDER_PAGES = 10;
const PUSH_LIMIT = 500;
const STOCK_FIELDS = "id,type,manage_stock,stock_quantity";
// A scheduled run stops starting new stores after this, so it ends well inside the 150 s request limit and before the
// next run starts.
const CRON_BUDGET_MS = 100_000;

type Db = ReturnType<typeof adminClient>;
interface Store { id: string; base: string; key: string; secret: string; stock_sync: string; switched_over_at: string | null; stock_orders_through: string | null }

async function storeFor(db: Db, owner: string, id: unknown): Promise<Store> {
  const { data: c } = await db.from("sales_channels").select("id, user_id, kind, store_url, stock_sync, switched_over_at, stock_orders_through")
    .eq("id", String(id ?? "")).maybeSingle();
  if (!c || c.user_id !== owner) throw new UserError("Unknown store");
  if (c.kind !== "woocommerce" || !c.store_url) throw new UserError("Only a connected WooCommerce store can be switched over");
  const { data: stored, error } = await db.rpc("sales_secret_get", { p_channel: c.id });
  if (error || typeof stored !== "string") throw new UserError("Reconnect this store in Settings → Sales: its keys are missing");
  const [key, secret] = stored.split(":");
  return { id: c.id, base: c.store_url, key, secret, stock_sync: c.stock_sync, switched_over_at: c.switched_over_at, stock_orders_through: c.stock_orders_through };
}

/** One page of the store's stock: every simple product and every variation, as listing ids. */
async function stockPage(s: Store, page: number) {
  const { body, totalPages } = await wooGet(s.base, "products", s.key, s.secret, {
    per_page: String(PRODUCT_PAGE), page: String(page), status: "any", orderby: "id", order: "asc", _fields: STOCK_FIELDS,
  });
  const readAt = new Date().toISOString();
  const rows: { external_id: string; stock: number | null; read_at: string }[] = [];
  for (const p of body as { id: number; type?: string; manage_stock?: boolean; stock_quantity?: number | null }[]) {
    if (p.type === "grouped" || p.type === "external") continue;
    if (p.type === "variable") {
      for (let vp = 1; vp <= 5; vp++) {
        const { body: vars, totalPages: vt } = await wooGet(s.base, `products/${p.id}/variations`, s.key, s.secret, {
          per_page: "100", page: String(vp), _fields: "id,manage_stock,stock_quantity",
        });
        for (const v of vars as { id: number; manage_stock?: boolean | string; stock_quantity?: number | null }[]) {
          rows.push({ external_id: `${p.id}:${v.id}`, stock: storeStock(v), read_at: new Date().toISOString() });
        }
        if (vp >= vt) break;
      }
      continue;
    }
    rows.push({ external_id: String(p.id), stock: storeStock(p), read_at: readAt });
  }
  return { rows, totalPages };
}

/** Store orders changed since the last pass → sales and cancellations here. Done only when every page was read. */
async function pullOrders(db: Db, owner: string, s: Store) {
  const passStart = new Date().toISOString();
  const from = s.stock_orders_through ?? s.switched_over_at;
  if (!from) return { sold: 0, restocked: 0, short: 0, done: true };
  const since = new Date(new Date(from).getTime() - 120_000).toISOString().replace(/\.\d+Z$/, "");
  const totals = { sold: 0, restocked: 0, short: 0 };
  let done = false;
  for (let page = 1; page <= ORDER_PAGES; page++) {
    const { body, totalPages } = await wooGet(s.base, "orders", s.key, s.secret, {
      per_page: "100", page: String(page), status: "any", orderby: "id", order: "asc", modified_after: since, dates_are_gmt: "true",
      _fields: "id,number,status,date_created_gmt,line_items",
    });
    const rows: OrderStockRow[] = (body as WooStockOrder[]).flatMap(orderStockRows);
    if (rows.length) {
      const { data, error } = await db.rpc("post_channel_orders", { p_owner: owner, p_channel: s.id, p_rows: rows });
      if (error) throw error;
      totals.sold += data.sold;
      totals.restocked += data.restocked;
      totals.short += data.short;
    }
    if (page >= totalPages || !(body as unknown[]).length) { done = true; break; }
  }
  // Not done (a very busy stretch): the next pass reads the same window again, and the ids make repeats harmless.
  if (done) await db.from("sales_channels").update({ stock_orders_through: passStart }).eq("id", s.id);
  return { ...totals, done };
}

/** Sends changed stock to the store. Each listing shows its product's on hand, through its quantity rule. */
async function pushDirty(db: Db, owner: string, s: Store) {
  const now = new Date().toISOString();
  const { data: listings, error } = await db.from("channel_listings")
    .select("id, product_id, external_id, qty_rule, dirty_at")
    .eq("channel_id", s.id).eq("user_id", owner).eq("sync_enabled", true).not("dirty_at", "is", null)
    .or(`next_push_at.is.null,next_push_at.lte.${now}`).order("dirty_at").limit(PUSH_LIMIT + 1);
  if (error) throw error;
  const more = (listings ?? []).length > PUSH_LIMIT;
  const todo = (listings ?? []).slice(0, PUSH_LIMIT);
  if (!todo.length) return { pushed: 0, failed: 0, more: false };
  const onHand = new Map<string, number>();
  const ids = [...new Set(todo.map((l) => l.product_id as string))];
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error: e } = await db.from("inventory_on_hand").select("product_id, on_hand").in("product_id", ids.slice(i, i + 200));
    if (e) throw e;
    for (const r of data ?? []) onHand.set(r.product_id, Number(r.on_hand));
  }
  const byId = new Map(todo.map((l) => [l.id as string, l]));
  const items = todo.map((l) => ({ listing: l.id as string, external_id: l.external_id as string, quantity: publishedQty(onHand.get(l.product_id) ?? 0, l.qty_rule as QtyRule) }));
  const results: { id: string; dirty_at: string; quantity: number; error: string | null }[] = [];
  const badIds = items.filter((it) => !/^\d+(:\d+)?$/.test(it.external_id));
  for (const it of badIds) results.push({ id: it.listing, dirty_at: byId.get(it.listing)!.dirty_at, quantity: it.quantity, error: "This listing's store id isn't a WooCommerce id" });
  for (const batch of pushBatches(items)) {
    let outcome: Map<string, string | null>;
    try {
      const { body } = await wooSend(s.base, batch.path, s.key, s.secret, batchBody(batch));
      outcome = batchResults(batch, body);
    } catch (e) {
      // A key or address problem stops the whole push; anything else marks this batch to be tried again later.
      if (e instanceof StoreError && /keys|address|redirect/i.test(e.message)) throw e;
      const msg = e instanceof StoreError ? e.message : "The store didn't answer";
      outcome = new Map(batch.items.map((it) => [it.listing, msg]));
    }
    for (const it of batch.items) results.push({ id: it.listing, dirty_at: byId.get(it.listing)!.dirty_at, quantity: it.quantity, error: outcome.get(it.listing) ?? null });
  }
  for (let i = 0; i < results.length; i += 500) {
    const { error: e } = await db.rpc("mark_listings_pushed", { p_owner: owner, p_rows: results.slice(i, i + 500) });
    if (e) throw e;
  }
  const failed = results.filter((r) => r.error).length;
  return { pushed: results.length - failed, failed, more };
}

async function syncStore(db: Db, owner: string, s: Store) {
  try {
    const orders = await pullOrders(db, owner, s);
    const { data: enabled, error } = await db.rpc("enable_ready_listings", { p_owner: owner, p_channel: s.id });
    if (error) throw error;
    // Paused: sales still come in so the count stays right, but the store isn't changed.
    const push = s.stock_sync === "on" && orders.done ? await pushDirty(db, owner, s) : { pushed: 0, failed: 0, more: false };
    await db.from("sales_channels").update({ stock_synced_at: new Date().toISOString(), stock_error: null }).eq("id", s.id);
    return { sold: orders.sold, restocked: orders.restocked, short: orders.short, enabled: enabled ?? 0, ...push, more: push.more || !orders.done };
  } catch (e) {
    const msg = e instanceof StoreError || e instanceof UserError ? e.message : "The last sync didn't finish. It will be tried again.";
    await db.from("sales_channels").update({ stock_error: msg.slice(0, 300) }).eq("id", s.id);
    throw e;
  }
}

/** The schedule's run: every switched-over store with automatic sync on, one after another, within the time budget. */
async function cronRun(db: Db) {
  const started = Date.now();
  const { data: stores, error } = await db.from("sales_channels").select("id, user_id")
    .eq("kind", "woocommerce").neq("stock_sync", "off").eq("auto_sync", true)
    .order("stock_synced_at", { ascending: true, nullsFirst: true }); // the longest-waiting first
  if (error) throw error;
  let synced = 0, failed = 0, skipped = 0;
  for (const s of stores ?? []) {
    if (Date.now() - started > CRON_BUDGET_MS) { skipped++; continue; }
    try {
      await syncStore(db, s.user_id, await storeFor(db, s.user_id, s.id));
      synced++;
    } catch (e) {
      failed++;
      console.error("channel-sync cron", s.id, e instanceof StoreError || e instanceof UserError ? e.message : e);
    }
  }
  return { stores: (stores ?? []).length, synced, failed, skipped };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const cronSecret = req.headers.get("x-cron-secret");
  if (cronSecret) {
    const db = adminClient();
    const { data: ok } = await db.rpc("channel_sync_cron_ok", { p_secret: cronSecret });
    if (ok !== true) return json({ error: "Unauthorized" }, 401);
    try {
      return json(await cronRun(db));
    } catch (e) {
      return publicError("channel-sync cron", e);
    }
  }

  const user = await userFromRequest(req);
  if (!user) return json({ error: "Unauthorized" }, 401);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Bad request" }, 400);
    const owner = await accountFor(user, body.account, "inventory", "edit");
    if (!owner) return json({ error: "You need edit access to inventory in this account" }, 403);
    const db = adminClient();

    if (body.action === "status") {
      const { data: stores } = await db.from("sales_channels")
        .select("id, name, store_url, status, stock_sync, switched_over_at, stock_checked_at, auto_sync, stock_synced_at, stock_error")
        .eq("user_id", owner).eq("kind", "woocommerce").order("created_at");
      const out = [];
      for (const s of stores ?? []) {
        // deno-lint-ignore no-explicit-any
        const count = async (extra: (q: any) => any = (q) => q) => {
          const { count: n } = await extra(db.from("channel_listings").select("id", { count: "exact", head: true }).eq("channel_id", s.id));
          return (n as number | null) ?? 0;
        };
        const [listings, synced, pending, failing] = await Promise.all([
          count(),
          count((q) => q.eq("sync_enabled", true)),
          count((q) => q.eq("sync_enabled", true).not("dirty_at", "is", null)),
          count((q) => q.eq("sync_enabled", true).not("last_error", "is", null)),
        ]);
        const { data: last } = await db.from("channel_listings").select("last_pushed_at").eq("channel_id", s.id)
          .not("last_pushed_at", "is", null).order("last_pushed_at", { ascending: false }).limit(1).maybeSingle();
        out.push({ ...s, listings, synced, pending, failing, last_pushed_at: last?.last_pushed_at ?? null });
      }
      const { data: events } = await db.from("sync_events")
        .select("id, channel_id, product_id, kind, message, detail, created_at, products(title, sku)")
        .eq("user_id", owner).is("resolved_at", null).order("created_at", { ascending: false }).limit(100);
      return json({ stores: out, events: events ?? [] });
    }

    if (body.action === "resolve") {
      const { error } = await db.from("sync_events").update({ resolved_at: new Date().toISOString() })
        .eq("id", String(body.event ?? "")).eq("user_id", owner);
      if (error) throw error;
      return json({ ok: true });
    }

    if (body.action === "sync" && !body.channel) {
      // Every switched-over store in the account (the app calls this after stock changes).
      const { data: stores } = await db.from("sales_channels").select("id").eq("user_id", owner).eq("kind", "woocommerce").neq("stock_sync", "off");
      const total = { sold: 0, restocked: 0, short: 0, enabled: 0, pushed: 0, failed: 0, more: false };
      for (const { id } of stores ?? []) {
        const r = await syncStore(db, owner, await storeFor(db, owner, id));
        for (const k of ["sold", "restocked", "short", "enabled", "pushed", "failed"] as const) total[k] += r[k];
        total.more ||= r.more;
      }
      return json(total);
    }

    const store = await storeFor(db, owner, body.channel);

    if (body.action === "check_write") {
      // An empty batch changes nothing, but the store only accepts it from a key that may write.
      await wooSend(store.base, "products/batch", store.key, store.secret, {});
      return json({ ok: true });
    }

    if (body.action === "rekey") {
      // Store keys are Sales settings too: changing them needs both.
      if (await accountFor(user, body.account, "reports", "edit") !== owner) return json({ error: "Changing the store's keys needs edit access to Sales" }, 403);
      if (!validKeys(body.key, body.secret)) return json({ error: "Paste the Consumer key (ck_…) and Consumer secret (cs_…) from WooCommerce" }, 400);
      const key = String(body.key).trim(), secret = String(body.secret).trim();
      await wooGet(store.base, "orders", key, secret, { per_page: "1" });
      await wooSend(store.base, "products/batch", key, secret, {});
      const { error } = await db.rpc("sales_secret_set", { p_channel: store.id, p_secret: `${key}:${secret}` });
      if (error) throw error;
      await db.from("sales_channels").update({ status: "active", last_error: null }).eq("id", store.id);
      return json({ ok: true });
    }

    if (body.action === "switch_page") {
      const page = Math.max(1, Math.min(1000, Math.floor(Number(body.page) || 1)));
      if (page === 1) await wooSend(store.base, "products/batch", store.key, store.secret, {}); // fail early on a Read key
      const { rows, totalPages } = await stockPage(store, page);
      const total = { synced: 0, counted: 0, kept: 0, waiting: 0, unknown: 0 };
      for (let i = 0; i < rows.length; i += 400) {
        const { data, error } = await db.rpc("switch_listing_stock", { p_owner: owner, p_actor: user.id, p_channel: store.id, p_rows: rows.slice(i, i + 400) });
        if (error) throw error;
        for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += Number(data[k]) || 0;
      }
      return json({ ...total, page, totalPages });
    }

    if (body.action === "switch_finish") {
      const { data: first } = await db.from("channel_listings").select("stock_from").eq("channel_id", store.id)
        .not("stock_from", "is", null).order("stock_from").limit(1).maybeSingle();
      const at = new Date().toISOString();
      const { error } = await db.from("sales_channels").update({
        stock_sync: "on", switched_over_at: store.switched_over_at ?? at, stock_orders_through: store.stock_orders_through ?? first?.stock_from ?? at,
      }).eq("id", store.id);
      if (error) throw error;
      return json({ ok: true });
    }

    if (body.action === "pause" || body.action === "resume") {
      if (store.stock_sync === "off") return json({ error: "Switch this store over first" }, 400);
      await db.from("sales_channels").update({ stock_sync: body.action === "pause" ? "paused" : "on" }).eq("id", store.id);
      return json({ ok: true });
    }

    if (body.action === "auto") {
      if (typeof body.on !== "boolean") return json({ error: "Say whether automatic sync should be on or off" }, 400);
      await db.from("sales_channels").update({ auto_sync: body.on }).eq("id", store.id);
      return json({ ok: true });
    }

    if (store.stock_sync === "off") return json({ error: "Switch this store over first" }, 400);

    if (body.action === "sync") return json(await syncStore(db, owner, store));

    if (body.action === "check_page") {
      const page = Math.max(1, Math.min(1000, Math.floor(Number(body.page) || 1)));
      const { rows, totalPages } = await stockPage(store, page);
      // Orders placed up to now become sales first (which marks their listings to be pushed, so they're skipped
      // below): a sale the store already counted isn't mistaken for someone editing stock.
      await pullOrders(db, owner, await storeFor(db, owner, store.id));
      const { data: listings, error } = await db.from("channel_listings").select("id, product_id, external_id, qty_published")
        .eq("channel_id", store.id).eq("sync_enabled", true).is("dirty_at", null).not("qty_published", "is", null)
        .in("external_id", rows.map((r) => r.external_id));
      if (error) throw error;
      const storeHas = new Map(rows.map((r) => [r.external_id, r.stock]));
      let drift = 0;
      for (const l of listings ?? []) {
        const has = storeHas.get(l.external_id);
        const shown = Number(l.qty_published);
        if (has === shown) continue;
        drift++;
        await db.from("sync_events").insert({
          user_id: owner, channel_id: store.id, product_id: l.product_id, kind: "drift",
          message: has === null
            ? "Stock tracking was turned off for this product in the store. It will be turned back on."
            : `The store showed ${has} but this app sent ${shown}. The store will be set back to ${shown}; count it here if the store was right.`,
          detail: { store: has, app: shown },
        });
        await db.from("channel_listings").update({ dirty_at: new Date().toISOString() }).eq("id", l.id);
      }
      if (page >= totalPages) await db.from("sales_channels").update({ stock_checked_at: new Date().toISOString() }).eq("id", store.id);
      return json({ drift, page, totalPages });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    if (e instanceof StoreError) return json({ error: e.message }, 502);
    return publicError("channel-sync", e, e instanceof UserError ? 400 : 500);
  }
});
