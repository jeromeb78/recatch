// Connects a WooCommerce store and copies its orders and products into sales_orders / sales_lines / sales_products.
// POST (user JWT, reports edit). Any body may include account: the owner id when working in an account the caller
// was invited to.
//   { action: "connect", store_url, key, secret, name?, business? } → { channel }
//       Checks the keys against the store, then saves them encrypted in Vault. Read-only keys are enough.
//   { action: "connect_shopify", shop, client_id, client_secret (or token), name?, business? } → { channel, note }
//   { action: "sync", channel }                                   → { orders, done }
//       Fetches orders changed since the last sync, a few pages per call; call again while done is false.
//   { action: "rekey", channel, key, secret }   (Shopify: client_id, client_secret, or token)                     → { ok }
// Disconnecting is a plain delete of the sales_channels row from the app (its Vault secret goes with it).
import { accountFor, adminClient, corsHeaders, json, userFromRequest } from "../_shared/utils.ts";
import { mapOrder, productCost, storeBase, validKeys, type WooOrder } from "../_shared/woo.ts";
import { StoreError, wooGet } from "../_shared/woo_http.ts";

import { defaultLocation, mapShopifyOrder, missingScopes, Q, shopHandle, shopifyCreds, shopifyExternalId, type ShopifyOrder, type ShopLocation } from "../_shared/shopify.ts";
import { type Gql, shopifyClient, shopifyOrders } from "../_shared/shopify_http.ts";

const CHANNEL_COLS = "id, user_id, business_id, kind, name, store_url, status, last_error, last_synced_at, synced_through, created_at";
const SHOPIFY_PAGES_PER_CALL = 15; // of 10 orders
const PER_PAGE = 100;
const PAGES_PER_CALL = 8;

async function syncProducts(owner: string, channel: string, base: string, key: string, secret: string) {
  const db = adminClient();
  const rows: Record<string, unknown>[] = [];
  const variable: number[] = [];
  for (let page = 1; page <= 20; page++) {
    const { body, totalPages } = await wooGet(base, "products", key, secret, {
      per_page: String(PER_PAGE), page: String(page), status: "any", _fields: "id,sku,name,price,stock_quantity,type,cost_of_goods_sold,meta_data",
    });
    type P = { id: number; sku?: string; name?: string; price?: string; stock_quantity?: number | null; type?: string } & Parameters<typeof productCost>[0];
    for (const p of body as P[]) {
      if (p.type === "variable") variable.push(p.id);
      if (p.sku?.trim()) {
        rows.push({ user_id: owner, channel_id: channel, external_id: String(p.id), sku: p.sku.trim(), name: (p.name ?? "").slice(0, 300) || p.sku,
          price: p.price ? Number(p.price) || null : null, stock: p.stock_quantity ?? null, cost: productCost(p) });
      }
    }
    if (page >= totalPages) break;
  }
  // Variations carry their own SKUs (size, color…).
  for (const parent of variable.slice(0, 60)) {
    const { body } = await wooGet(base, `products/${parent}/variations`, key, secret, { per_page: String(PER_PAGE), _fields: "id,sku,name,price,stock_quantity,attributes,cost_of_goods_sold,meta_data" });
    type V = { id: number; sku?: string; price?: string; stock_quantity?: number | null; attributes?: { option?: string }[] } & Parameters<typeof productCost>[0];
    for (const v of body as V[]) {
      if (!v.sku?.trim()) continue;
      const parentName = (rows.find((r) => r.external_id === String(parent))?.name as string | undefined) ?? "";
      const opts = (v.attributes ?? []).map((a) => a.option).filter(Boolean).join(", ");
      rows.push({ user_id: owner, channel_id: channel, external_id: `${parent}:${v.id}`, sku: v.sku.trim(),
        name: [parentName, opts].filter(Boolean).join(" — ").slice(0, 300) || v.sku, price: v.price ? Number(v.price) || null : null, stock: v.stock_quantity ?? null,
        cost: productCost(v) });
    }
  }
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("sales_products").upsert(rows.slice(i, i + 500), { onConflict: "channel_id,external_id" });
    if (error) throw error;
  }
  return rows.length;
}

type Mapped = NonNullable<ReturnType<typeof mapOrder>>;

async function saveOrders(owner: string, channel: { id: string; business_id: string | null }, orders: (Mapped | null)[]) {
  const db = adminClient();
  const mapped = orders.filter((m): m is Mapped => m !== null);
  if (!mapped.length) return 0;
  const now = new Date().toISOString();
  const { data: saved, error } = await db.from("sales_orders").upsert(
    mapped.map((m) => ({ ...m.order, user_id: owner, channel_id: channel.id, business_id: channel.business_id, updated_at: now })),
    { onConflict: "channel_id,external_id" },
  ).select("id, external_id");
  if (error) throw error;
  const idOf = new Map((saved ?? []).map((s) => [s.external_id as string, s.id as string]));
  const ids = [...idOf.values()];
  // Replace each order's lines (an edited order may have gained or lost items).
  const { error: delErr } = await db.from("sales_lines").delete().in("order_id", ids);
  if (delErr) throw delErr;
  const lines = mapped.flatMap((m) => m.lines.map((l) => ({ ...l, user_id: owner, order_id: idOf.get(m.order.external_id)! })));
  for (let i = 0; i < lines.length; i += 500) {
    const { error: e } = await db.from("sales_lines").insert(lines.slice(i, i + 500));
    if (e) throw e;
  }
  return mapped.length;
}

/** Checks the keys and what they may do. Returns the store's facts. */
async function checkShopify(gql: Gql) {
  const { shop, currentAppInstallation: app } = await gql(Q.shop);
  const missing = missingScopes(app.accessScopes.map((s: { handle: string }) => s.handle));
  if (missing.length) throw new StoreError(`The Shopify app is missing these permissions: ${missing.join(", ")}. Add them in the Dev Dashboard, release the new version, and approve it in the store.`);
  return shop as { name: string; currencyCode: string; ianaTimezone: string; myshopifyDomain: string };
}

async function shopifyCatalog(gql: Gql, owner: string, channel: string) {
  const db = adminClient();
  type V = { id: string; sku: string | null; price: string; title: string; inventoryQuantity: number | null; product: { id: string; title: string }; inventoryItem: { unitCost: { amount: string } | null } };
  let after: string | null = null, saved = 0;
  for (let page = 0; page < 30; page++) {
    const { productVariants: r }: { productVariants: { nodes: V[]; pageInfo: { hasNextPage: boolean; endCursor: string } } } = await gql(Q.variants, { after });
    const rows = r.nodes.filter((v) => v.sku?.trim()).map((v) => ({
      user_id: owner, channel_id: channel, external_id: shopifyExternalId(v.product.id, v.id), sku: v.sku!.trim(),
      name: [v.product.title, v.title === "Default Title" ? "" : v.title].filter(Boolean).join(" — ").slice(0, 300) || v.sku!,
      price: Number(v.price) || null, stock: v.inventoryQuantity, cost: v.inventoryItem.unitCost ? Number(v.inventoryItem.unitCost.amount) || null : null,
    }));
    if (rows.length) {
      const { error } = await db.from("sales_products").upsert(rows, { onConflict: "channel_id,external_id" });
      if (error) throw error;
    }
    saved += rows.length;
    if (!r.pageInfo.hasNextPage) break;
    after = r.pageInfo.endCursor;
  }
  return saved;
}

interface ShopifyChannel { id: string; business_id: string | null; synced_through: string | null; last_synced_at: string | null; backfill_cursor: string | null }

/**
 * Copies orders oldest change first. Progress between calls is "<pass start>|<from>|<Shopify's page cursor>" in
 * backfill_cursor, and "done" once caught up; the next pass starts a minute before this one did.
 */
async function syncShopify(gql: Gql, owner: string, channel: ShopifyChannel) {
  const db = adminClient();
  const { shop } = await gql(Q.timezone);
  const state = channel.backfill_cursor ?? "";
  const [savedStart, savedFrom, savedCursor] = state.includes("|") ? state.split("|") : [];
  const started = savedStart || new Date().toISOString();
  const from = savedStart ? savedFrom : channel.synced_through ? new Date(new Date(channel.synced_through).getTime() - 60_000).toISOString() : "";
  let after: string | null = savedCursor || null, saved = 0, done = false;
  for (let i = 0; i < SHOPIFY_PAGES_PER_CALL; i++) {
    const r = await shopifyOrders(gql, from || null, after, false);
    saved += await saveOrders(owner, channel, r.orders.map((o: ShopifyOrder) => mapShopifyOrder(o, shop.ianaTimezone)));
    after = r.next;
    if (!after) { done = true; break; }
  }
  const stale = !channel.last_synced_at || Date.now() - new Date(channel.last_synced_at).getTime() > 3 * 3600_000;
  const products = done && stale ? await shopifyCatalog(gql, owner, channel.id) : undefined;
  const { error } = await db.from("sales_channels").update({
    status: "active", last_error: null,
    ...(done ? { backfill_cursor: "done", synced_through: started, last_synced_at: new Date().toISOString() } : { backfill_cursor: `${started}|${from}|${after}` }),
  }).eq("id", channel.id);
  if (error) throw error;
  return { orders: saved, done, products };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const caller = await userFromRequest(req);
  if (!caller) return json({ error: "Unauthorized" }, 401);
  const db = adminClient();
  const body = await req.json().catch(() => ({}));
  const owner = await accountFor(caller, body?.account, "reports", "edit");
  if (!owner) return json({ error: "You don't have permission to manage sales in this account" }, 403);

  try {
    if (body?.action === "connect") {
      const base = storeBase(String(body.store_url ?? ""));
      if (typeof base !== "string") return json({ error: base.error }, 400);
      if (!validKeys(body.key, body.secret)) return json({ error: "Paste the Consumer key (ck_…) and Consumer secret (cs_…) from WooCommerce" }, 400);
      const key = body.key.trim(), secret = body.secret.trim();
      await wooGet(base, "orders", key, secret, { per_page: "1" }); // proves the keys can read orders
      const business = typeof body.business === "string" && body.business ? body.business : null;
      const name = (typeof body.name === "string" && body.name.trim()) || new URL(base).hostname.replace(/^www\./, "");
      const { data: channel, error } = await db.from("sales_channels")
        .insert({ user_id: owner, business_id: business, kind: "woocommerce", name: name.slice(0, 80), store_url: base })
        .select("id, user_id, business_id, kind, name, store_url, status, last_error, last_synced_at, synced_through, created_at").single();
      if (error) throw error;
      const { error: vErr } = await db.rpc("sales_secret_set", { p_channel: channel.id, p_secret: `${key}:${secret}` });
      if (vErr) {
        await db.from("sales_channels").delete().eq("id", channel.id);
        throw vErr;
      }
      return json({ channel });
    }

    if (body?.action === "connect_shopify") {
      const shop = shopHandle(body.shop);
      if (!shop) return json({ error: "Type your store's myshopify.com address, like your-store.myshopify.com" }, 400);
      const creds = shopifyCreds(body);
      if (!creds) return json({ error: "Paste the Client ID and Client secret from your app's Settings in the Shopify Dev Dashboard" }, 400);
      const store_url = `https://${shop}.myshopify.com`;
      const { data: already } = await db.from("sales_channels").select("id").eq("user_id", owner).eq("kind", "shopify").eq("store_url", store_url).limit(1);
      if (already?.length) return json({ error: "This store is already connected" }, 400);
      const gql = shopifyClient(store_url, creds);
      const info = await checkShopify(gql);
      const { locations } = await gql(Q.locations);
      const all = locations.nodes as ShopLocation[];
      const business = typeof body.business === "string" && body.business ? body.business : null;
      const { data: channel, error } = await db.from("sales_channels").insert({
        user_id: owner, business_id: business, kind: "shopify", name: (info.name || shop).slice(0, 80), store_url, stock_location: defaultLocation(all)?.id ?? null,
      }).select(CHANNEL_COLS).single();
      if (error) throw error;
      const { error: vErr } = await db.rpc("sales_secret_set", { p_channel: channel.id, p_secret: JSON.stringify(creds) });
      if (vErr) {
        await db.from("sales_channels").delete().eq("id", channel.id);
        throw vErr;
      }
      return json({ channel, note: info.currencyCode === "USD" ? null : `This store sells in ${info.currencyCode}. Prices are sent as the plain number you typed here, not converted.` });
    }

    if (body?.action === "sync" || body?.action === "rekey") {
      const { data: channel } = await db.from("sales_channels")
        .select("id, user_id, business_id, kind, store_url, synced_through, last_synced_at, backfill_cursor").eq("id", String(body.channel ?? "")).maybeSingle();
      if (!channel || channel.user_id !== owner) return json({ error: "Unknown store" }, 404);
      if (channel.kind === "shopify" && channel.store_url) {
        if (body.action === "rekey") {
          const creds = shopifyCreds(body);
          if (!creds) return json({ error: "Paste the Client ID and Client secret from your app's Settings in the Shopify Dev Dashboard" }, 400);
          await checkShopify(shopifyClient(channel.store_url, creds));
          const { error } = await db.rpc("sales_secret_set", { p_channel: channel.id, p_secret: JSON.stringify(creds) });
          if (error) throw error;
          await db.from("sales_channels").update({ status: "active", last_error: null }).eq("id", channel.id);
          return json({ ok: true });
        }
        const { data: stored, error: sErr } = await db.rpc("sales_secret_get", { p_channel: channel.id });
        if (sErr || typeof stored !== "string") return json({ error: "Reconnect this store: its keys are missing" }, 409);
        try {
          return json(await syncShopify(shopifyClient(channel.store_url, JSON.parse(stored)), owner, channel));
        } catch (e) {
          if (e instanceof StoreError) await db.from("sales_channels").update({ status: "error", last_error: e.message.slice(0, 300) }).eq("id", channel.id);
          throw e;
        }
      }
      if (channel.kind !== "woocommerce" || !channel.store_url) return json({ error: "This channel is imported from files" }, 400);

      if (body.action === "rekey") {
        if (!validKeys(body.key, body.secret)) return json({ error: "Paste the Consumer key (ck_…) and Consumer secret (cs_…) from WooCommerce" }, 400);
        await wooGet(channel.store_url, "orders", body.key.trim(), body.secret.trim(), { per_page: "1" });
        const { error } = await db.rpc("sales_secret_set", { p_channel: channel.id, p_secret: `${body.key.trim()}:${body.secret.trim()}` });
        if (error) throw error;
        await db.from("sales_channels").update({ status: "active", last_error: null }).eq("id", channel.id);
        return json({ ok: true });
      }

      const { data: stored, error: sErr } = await db.rpc("sales_secret_get", { p_channel: channel.id });
      if (sErr || typeof stored !== "string") return json({ error: "Reconnect this store: its keys are missing" }, 409);
      const [key, secret] = stored.split(":");

      try {
        // Two passes, both paged by order id (stores don't reliably sort by modified date, so a "latest change" cursor can
        // skip orders): first every order the store has, then each later sync re-reads orders changed since the last one.
        // Progress is kept in backfill_cursor — "<page>" during history, "inc:<page>:<pass start>" mid-update, "done" between.
        const state = (channel.backfill_cursor as string | null) ?? "";
        const started = new Date().toISOString();
        const history = state !== "done" && !state.startsWith("inc:");
        const [, incPage, incStart] = state.match(/^inc:(\d+):(.+)$/) ?? [];
        let page = history ? Number(state) || 1 : Number(incPage) || 1;
        const passStart = history ? (state ? channel.synced_through as string : started) : incStart || started;
        const since = history ? null : new Date(new Date(channel.synced_through ?? 0).getTime() - 60_000).toISOString().replace(/\.\d+Z$/, "");
        let saved = 0, done = false;
        for (let i = 0; i < PAGES_PER_CALL; i++) {
          const params: Record<string, string> = { per_page: String(PER_PAGE), page: String(page), status: "any", orderby: "id", order: "asc", dates_are_gmt: "true" };
          if (since) params.modified_after = since;
          const { body: orders, totalPages } = await wooGet(channel.store_url, "orders", key, secret, params);
          saved += await saveOrders(owner, channel, (orders as WooOrder[]).map(mapOrder));
          if (page >= totalPages || !(orders as unknown[]).length) { done = true; break; }
          page++;
        }
        const cursor = done ? "done" : history ? String(page) : `inc:${page}:${passStart}`;
        // Refresh the catalog once orders are caught up (and at most every few hours).
        let products: number | undefined;
        const stale = !channel.last_synced_at || Date.now() - new Date(channel.last_synced_at).getTime() > 3 * 3600_000;
        if (done && (stale || history)) products = await syncProducts(owner, channel.id, channel.store_url, key, secret);
        await db.from("sales_channels").update({
          backfill_cursor: cursor, status: "active", last_error: null,
          // The next update reads changes since this pass began, so nothing changed during it is missed.
          ...(done ? { synced_through: passStart, last_synced_at: new Date().toISOString() } : history && !state ? { synced_through: passStart } : {}),
        }).eq("id", channel.id);
        return json({ orders: saved, done, products });
      } catch (e) {
        if (e instanceof StoreError) {
          await db.from("sales_channels").update({ status: "error", last_error: e.message }).eq("id", channel.id);
        }
        throw e;
      }
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    if (e instanceof StoreError) return json({ error: e.message }, 502);
    console.error("sales-sync", e);
    return json({ error: "Something went wrong syncing this store" }, 500);
  }
});
