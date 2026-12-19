// Builds the master inventory from a connected WooCommerce store (docs/inventory/04-channel-sync.md, "Switching
// WooCommerce over"). The app reads the store a page at a time, shows the plan for review, then sends what to import.
// POST (user JWT, inventory edit). Any body may include account: the owner id when working in an account you were invited to.
//   { action: "stores" }                         → { stores: [{ id, name, store_url, status }] }
//   { action: "page", channel, page }            → { rows: ImportRow[], page, totalPages }
//   { action: "import", channel, rows: [...] }   → { created, linked, skipped, stocked, taken }  (at most 250 rows)
// Nothing is written to the store: Woo keeps its own stock, prices and text until its cutover.
import { accountFor, adminClient, corsHeaders, json, publicError, userFromRequest, UserError } from "../_shared/utils.ts";
import { productCost } from "../_shared/woo.ts";
import { StoreError, wooGet } from "../_shared/woo_http.ts";
import { mapWooProduct, type ImportRow, type WooCatalogProduct } from "../_shared/profit/wooImport.ts";

const PER_PAGE = 50;
const FIELDS = "id,name,sku,status,type,price,manage_stock,stock_quantity,global_unique_id,images,brands,attributes,meta_data,cost_of_goods_sold";
const VARIATION_FIELDS = "id,sku,status,price,manage_stock,stock_quantity,global_unique_id,image,attributes,meta_data,cost_of_goods_sold";
const MAX_ROWS = 250;

type Db = ReturnType<typeof adminClient>;

async function storeFor(db: Db, owner: string, id: unknown) {
  const { data: channel } = await db.from("sales_channels").select("id, user_id, kind, store_url").eq("id", String(id ?? "")).maybeSingle();
  if (!channel || channel.user_id !== owner) throw new UserError("Unknown store");
  if (channel.kind !== "woocommerce" || !channel.store_url) throw new UserError("This store was imported from files, so there's nothing to read");
  const { data: stored, error } = await db.rpc("sales_secret_get", { p_channel: channel.id });
  if (error || typeof stored !== "string") throw new UserError("Reconnect this store in Settings → Sales: its keys are missing");
  const [key, secret] = stored.split(":");
  return { id: channel.id as string, base: channel.store_url as string, key, secret };
}

async function readPage(store: Awaited<ReturnType<typeof storeFor>>, page: number) {
  const { body, totalPages } = await wooGet(store.base, "products", store.key, store.secret, {
    per_page: String(PER_PAGE), page: String(page), status: "any", orderby: "id", order: "asc", _fields: FIELDS,
  });
  const rows: ImportRow[] = [];
  for (const p of body as (WooCatalogProduct & Parameters<typeof productCost>[0])[]) {
    if (p.type === "grouped" || p.type === "external") continue; // nothing to stock
    if (p.type === "variable") {
      // The variations are what's stocked and sold; the parent only lends them its name and details.
      const { body: vars } = await wooGet(store.base, `products/${p.id}/variations`, store.key, store.secret, { per_page: "100", _fields: VARIATION_FIELDS });
      for (const v of vars as (WooCatalogProduct & Parameters<typeof productCost>[0])[]) {
        const row = mapWooProduct(v, { parent: p, cost: productCost(v) });
        if (row) rows.push(row);
      }
      continue;
    }
    const row = mapWooProduct(p, { cost: productCost(p) });
    if (row) rows.push(row);
  }
  return { rows, page, totalPages };
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 10000) / 10000 : null);

/** Only the fields the import function reads, each checked, so a bad row fails here with a clear message. */
function cleanRow(r: Record<string, unknown>) {
  const action = r.action === "link" ? "link" : "create";
  const externalId = text(r.external_id, 100);
  const sku = text(r.sku, 100);
  if (!externalId) throw new UserError("A row has no store id");
  if (action === "create" && !sku) throw new UserError(`Give the product with store id ${externalId} a SKU`);
  if (action === "link" && typeof r.product_id !== "string") throw new UserError(`Pick the product to link store id ${externalId} to`);
  const attrs = (r.attributes && typeof r.attributes === "object" ? r.attributes : {}) as Record<string, unknown>;
  const opening = typeof r.opening === "number" && Number.isFinite(r.opening) ? Math.max(0, Math.min(1_000_000, r.opening)) : null;
  return {
    external_id: externalId,
    action,
    product_id: action === "link" ? r.product_id : null,
    sku,
    title: text(r.title, 200) || sku,
    template: text(r.template, 31) || "generic",
    brand: text(r.brand, 80),
    mpn: text(r.mpn, 80),
    variant: text(r.variant, 80),
    is_chase: r.is_chase === true,
    attributes: Object.fromEntries(["manufacturer", "collection", "series", "year", "scale"].map((k) => [k, text(attrs[k], 120)]).filter(([, v]) => v)),
    image_url: text(r.image_url, 1000).startsWith("https://") ? text(r.image_url, 1000) : null,
    price: money(r.price),
    opening,
    cost: money(r.cost),
    gtin: typeof r.gtin === "string" && /^\d{14}$/.test(r.gtin) ? r.gtin : null,
    woo_sku: text(r.woo_sku, 100),
    live: r.live !== false,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const user = await userFromRequest(req);
  if (!user) return json({ error: "Unauthorized" }, 401);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Bad request" }, 400);
    const owner = await accountFor(user, body.account, "inventory", "edit");
    if (!owner) return json({ error: "You need edit access to inventory in this account" }, 403);
    const db = adminClient();

    if (body.action === "stores") {
      const { data } = await db.from("sales_channels").select("id, name, store_url, status")
        .eq("user_id", owner).eq("kind", "woocommerce").order("created_at");
      return json({ stores: data ?? [] });
    }

    if (body.action === "page") {
      const page = Math.max(1, Math.min(1000, Math.floor(Number(body.page) || 1)));
      return json(await readPage(await storeFor(db, owner, body.channel), page));
    }

    if (body.action === "import") {
      const store = await storeFor(db, owner, body.channel);
      if (!Array.isArray(body.rows) || !body.rows.length) return json({ error: "Nothing to import" }, 400);
      if (body.rows.length > MAX_ROWS) return json({ error: `Send at most ${MAX_ROWS} rows at a time` }, 400);
      const rows = body.rows.map((r: unknown) => cleanRow((r ?? {}) as Record<string, unknown>));
      const { data, error } = await db.rpc("import_channel_products", { p_owner: owner, p_actor: user.id, p_channel: store.id, p_rows: rows });
      if (error) {
        console.error("woo-catalog import", error);
        throw new UserError("Some of these products couldn't be saved. Nothing in this batch was imported; try again.");
      }
      return json(data);
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    if (e instanceof StoreError) return json({ error: e.message }, 502);
    return publicError("woo-catalog", e, e instanceof UserError ? 400 : 500);
  }
});
