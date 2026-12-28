// Puts products from the inventory into connected stores (WooCommerce, Shopify), and sends price or text changes the
// seller chose. POST (user JWT, inventory edit). Any body may include account: the owner id when working in an account
// the caller was invited to.
//   { action: "targets" }                                     → { stores: [{ id, kind, name, store_url, stock_sync }] }
//   { action: "publish", channel, products: [up to 10 ids], live, update: ["price" | "text"] }
//       → { results: [{ product, result, message }], stopped? }
//     result: created · linked (the store already had that SKU: nothing in the store changed) · updated · unchanged · error
//     A product already in the store is only changed in the ways listed in `update`.
// Stock isn't this function's job after the first number: once a store is switched over, channel-sync keeps it right.
import { accountFor, adminClient, corsHeaders, json, publicError, publicMessage, userFromRequest, UserError } from "../_shared/utils.ts";
import { StoreError, wooGet, wooSend } from "../_shared/woo_http.ts";
import { publishedQty } from "../_shared/channel_sync.ts";
import { createInput, gid, missingScopes, Q, SHOPIFY_PUBLISH_SCOPE, shopifyExternalId, skuSearch } from "../_shared/shopify.ts";
import { type Gql, shopifyBySku, shopifyClient } from "../_shared/shopify_http.ts";
import { wooCreateBody, wooMatches, wooRetryWithout, type WooFound } from "../_shared/woo_publish.ts";
import { listingDetails, listingHtml, listingProblems, type ListingProduct, printedGtin } from "../_shared/profit/listing.ts";

type Db = ReturnType<typeof adminClient>;
type Update = "price" | "text";
interface Product extends ListingProduct { id: string; template: string; cost_override: number | null }
interface Item { p: Product; html: string; labels: Record<string, string>; onHand: number; cost: number | null; gtin: string | null; type: string | null }
interface Created { external_id: string; live: boolean; note: string | null }

/** What each kind of store has to be able to do. */
interface Adapter {
  findBySku(sku: string): Promise<{ external_id: string; live: boolean }[]>;
  create(it: Item, live: boolean): Promise<Created>;
  /** Returns what couldn't be changed, or null. */
  update(externalId: string, it: Item, what: Update[]): Promise<string | null>;
}

const refused = (e: StoreError) => (e.detail ? `The store refused it: ${e.detail}` : e.message);

function wooAdapter(base: string, key: string, secret: string): Adapter {
  return {
    async findBySku(sku) {
      const { body } = await wooGet(base, "products", key, secret, { sku, status: "any", per_page: "20", _fields: "id,sku,type,parent_id,status" });
      return wooMatches(Array.isArray(body) ? body as WooFound[] : [], sku);
    },
    async create(it, live) {
      const l = {
        title: it.p.title, html: it.html, sku: it.p.sku, price: Number(it.p.list_price), quantity: publishedQty(it.onHand, null), gtin: it.gtin,
        image: it.p.image_url, details: listingDetails(it.p, it.labels), live,
      };
      const notes: string[] = [];
      for (;;) {
        try {
          const { body } = await wooSend(base, "products", key, secret, wooCreateBody(l));
          const made = body as { id?: number; status?: string };
          if (!made.id) throw new StoreError("The store didn't confirm the new product", "unanswered");
          return { external_id: String(made.id), live: made.status === "publish", note: notes.join(" ") || null };
        } catch (e) {
          const without = e instanceof StoreError ? wooRetryWithout(e.code) : null;
          if (without === "gtin" && l.gtin) { l.gtin = null; notes.push("Added without its barcode: another product in the store has it."); continue; }
          if (without === "image" && l.image) { l.image = null; notes.push("Added without its picture: the store couldn't load it."); continue; }
          throw e;
        }
      }
    },
    async update(ext, it, what) {
      const [parent, variation] = ext.split(":");
      const body = {
        ...(what.includes("price") ? { regular_price: Number(it.p.list_price).toFixed(2) } : {}),
        ...(what.includes("text") && !variation ? { name: it.p.title, description: it.html } : {}),
      };
      if (Object.keys(body).length) await wooSend(base, variation ? `products/${parent}/variations/${variation}` : `products/${parent}`, key, secret, body);
      return what.includes("text") && variation ? "Its name and description weren't changed: it's one option of a bigger product." : null;
    },
  };
}

function shopifyAdapter(gql: Gql, location: string): Adapter {
  let online: Promise<{ id: string | null; note: string | null }> | null = null;
  // The store's Online Store sales channel. A new product stays hidden there until it's published to it.
  const onlineStore = async () => {
    const { currentAppInstallation: app } = await gql(Q.shop);
    if (missingScopes(app.accessScopes.map((s: { handle: string }) => s.handle), [SHOPIFY_PUBLISH_SCOPE]).length) {
      return { id: null, note: "Added as active. To show it, add it to Online Store in Shopify (the app has no write_publications permission)." };
    }
    const { publications } = await gql(Q.publications);
    type Pub = { id: string; name: string; channels: { nodes: { handle: string; name: string }[] } | null };
    const pub = (publications.nodes as Pub[]).find((p) => [p.name, ...(p.channels?.nodes ?? []).flatMap((c) => [c.handle, c.name])].some((n) => /^online.store$/i.test(n)));
    return pub ? { id: pub.id, note: null } : { id: null, note: "Added as active. This store has no Online Store channel to show it on." };
  };
  const check = (errors: { message: string }[]) => {
    if (errors.length) throw new StoreError("Shopify refused it", null, errors.map((e) => e.message).join(" ").slice(0, 300));
  };
  return {
    findBySku: (sku) => shopifyBySku(gql, sku, skuSearch(sku)),
    async create(it, live) {
      const input = createInput({
        title: it.p.title, html: it.html, sku: it.p.sku, price: Number(it.p.list_price), quantity: publishedQty(it.onHand, null), gtin: it.gtin,
        cost: it.cost, image: it.p.image_url, brand: it.p.brand, type: it.type, live,
      }, location);
      const { productSet: r } = await gql(Q.create, { input });
      check(r.userErrors);
      const variant = r.product?.variants?.nodes?.[0]?.id;
      if (!variant) throw new StoreError("Shopify didn't confirm the new product", "unanswered");
      let note: string | null = null;
      if (live) {
        // The product exists by now, so a problem here is a note, not a failure.
        try {
          const o = await (online ??= onlineStore());
          note = o.note;
          if (o.id) {
            const { publishablePublish: pub } = await gql(Q.publish, { id: r.product.id, input: [{ publicationId: o.id }] });
            if (pub.userErrors.length) note = `Added, but not shown on the Online Store: ${pub.userErrors[0].message}`;
          }
        } catch (e) {
          console.error("channel-publish online store", e);
          note = "Added as active, but it couldn't be put on the Online Store. Do that in Shopify.";
        }
      }
      return { external_id: shopifyExternalId(r.product.id, variant), live, note };
    },
    async update(ext, it, what) {
      const [product, variant] = ext.split(":");
      let note: string | null = null;
      if (what.includes("price")) {
        const { productVariantsBulkUpdate: r } = await gql(Q.updateVariant, {
          product: gid("Product", product), variants: [{ id: gid("ProductVariant", variant), price: Number(it.p.list_price).toFixed(2) }],
        });
        check(r.userErrors);
      }
      if (what.includes("text")) {
        const { product: now } = await gql(Q.product, { id: gid("Product", product) });
        if (!now) throw new StoreError("This product is no longer in the store");
        if (now.hasOnlyDefaultVariant) {
          const { productUpdate: r } = await gql(Q.updateProduct, { product: { id: now.id, title: it.p.title, descriptionHtml: it.html } });
          check(r.userErrors);
        } else note = "Its name and description weren't changed: it's one option of a bigger product.";
      }
      return note;
    },
  };
}

/** Everything a listing needs, for products of this account only. */
async function loadItems(db: Db, owner: string, ids: string[]): Promise<Map<string, Item>> {
  const [products, stock, gtins] = await Promise.all([
    db.from("products").select("id, sku, title, template, brand, mpn, variant, condition, condition_note, grade, attributes, description, image_url, list_price, cost_override")
      .eq("user_id", owner).is("archived_at", null).in("id", ids),
    db.from("inventory_on_hand").select("product_id, on_hand, avg_cost").eq("user_id", owner).in("product_id", ids),
    db.from("product_identifiers").select("product_id, value").eq("user_id", owner).eq("kind", "gtin").in("product_id", ids),
  ]);
  for (const r of [products, stock, gtins]) if (r.error) throw r.error;
  const { data: templates, error: tErr } = await db.from("category_templates").select("key, name, fields");
  if (tErr) throw tErr;
  // A case mix prints one barcode on every car in it; a store wants a barcode on one product only.
  const values = [...new Set((gtins.data ?? []).map((g) => g.value as string))];
  const users = new Map<string, Set<string>>();
  if (values.length) {
    const { data, error } = await db.from("product_identifiers").select("product_id, value").eq("user_id", owner).eq("kind", "gtin").in("value", values);
    if (error) throw error;
    for (const r of data ?? []) users.set(r.value, (users.get(r.value) ?? new Set()).add(r.product_id));
  }
  const out = new Map<string, Item>();
  for (const p of (products.data ?? []) as Product[]) {
    const t = templates?.find((x) => x.key === p.template);
    const labels = Object.fromEntries(((t?.fields ?? []) as { key: string; label: string }[]).map((f) => [f.key, f.label]));
    const s = stock.data?.find((x) => x.product_id === p.id);
    const own = (gtins.data ?? []).find((g) => g.product_id === p.id && users.get(g.value)?.size === 1);
    const cost = p.cost_override ?? s?.avg_cost ?? null;
    out.set(p.id, {
      p, labels, html: listingHtml(p, labels), onHand: Number(s?.on_hand ?? 0), cost: cost === null ? null : Number(cost),
      gtin: printedGtin(own?.value), type: t && t.key !== "generic" ? t.name : null,
    });
  }
  return out;
}

async function publishOne(db: Db, owner: string, channel: string, synced: boolean, store: Adapter, it: Item, live: boolean, update: Update[]) {
  const { data: have, error } = await db.from("channel_listings").select("id, external_id").eq("channel_id", channel).eq("product_id", it.p.id);
  if (error) throw error;
  if (have?.length) {
    if (!update.length) return { result: "unchanged", message: "Already in this store." };
    if (update.includes("price") && !(Number(it.p.list_price) > 0)) return { result: "error", message: "Add a price first." };
    const notes = new Set<string>();
    for (const l of have) {
      const note = await store.update(l.external_id, it, update);
      if (note) notes.add(note);
      if (update.includes("price")) {
        const { error: e } = await db.from("channel_listings").update({ price: it.p.list_price }).eq("id", l.id);
        if (e) throw e;
      }
    }
    return { result: "updated", message: [...notes].join(" ") || null };
  }

  const { data: mine, error: cErr } = await db.rpc("claim_listing", { p_channel: channel, p_product: it.p.id });
  if (cErr) throw cErr;
  if (mine !== true) return { result: "error", message: "This product is already being added, or the store didn't answer last time. Wait five minutes, then try again." };
  let release = true;
  try {
    const found = await store.findBySku(it.p.sku);
    if (found.length > 1) return { result: "error", message: `Several products in the store use SKU ${it.p.sku}. Give them different SKUs first.` };
    let made: Created, linked = false;
    if (found.length) {
      const { data: other } = await db.from("channel_listings").select("id").eq("channel_id", channel).eq("external_id", found[0].external_id).maybeSingle();
      if (other) return { result: "error", message: `The store product with SKU ${it.p.sku} is already linked to another product here.` };
      made = { ...found[0], note: null };
      linked = true;
    } else {
      const { missing } = listingProblems(it.p, it.onHand);
      if (missing.length) return { result: "error", message: `Add ${missing.join(" and ")} first.` };
      try {
        made = await store.create(it, live);
      } catch (e) {
        if (e instanceof StoreError && e.code === "unanswered") {
          release = false;
          return { result: "error", message: "The store didn't answer, so the product may or may not be there. Try again in five minutes: it's found by its SKU, not added twice." };
        }
        throw e;
      }
      release = false; // in the store but not linked yet: if the next step fails, a retry has to find it by SKU
    }
    const { error: lErr } = await db.from("channel_listings").insert({
      user_id: owner, product_id: it.p.id, channel_id: channel, external_id: made.external_id, external_sku: it.p.sku.slice(0, 100),
      status: made.live ? "live" : "draft", price: linked ? null : it.p.list_price, qty_published: linked ? null : publishedQty(it.onHand, null),
    });
    if (lErr) throw lErr;
    release = true;
    return linked
      ? { result: "linked", message: `The store already had this SKU, so it was linked. ${synced ? "Its stock now follows this app; nothing else in the store changed." : "Nothing in the store changed."}` }
      : { result: "created", message: made.note };
  } finally {
    if (release) await db.from("listing_claims").delete().eq("channel_id", channel).eq("product_id", it.p.id);
  }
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

    if (body.action === "targets") {
      const { data, error } = await db.from("sales_channels").select("id, kind, name, store_url, stock_sync")
        .eq("user_id", owner).in("kind", ["woocommerce", "shopify"]).order("created_at");
      if (error) throw error;
      return json({ stores: data ?? [] });
    }

    if (body.action !== "publish") return json({ error: "Unknown action" }, 400);
    const ids = Array.isArray(body.products) ? [...new Set(body.products.map(String))] as string[] : [];
    if (!ids.length || ids.length > 10 || !ids.every((id) => /^[0-9a-f-]{36}$/i.test(id))) return json({ error: "Choose 1 to 10 products at a time" }, 400);
    const update = (Array.isArray(body.update) ? body.update : []).filter((u: unknown): u is Update => u === "price" || u === "text");

    const { data: c } = await db.from("sales_channels").select("id, user_id, kind, store_url, stock_sync, stock_location").eq("id", String(body.channel ?? "")).maybeSingle();
    if (!c || c.user_id !== owner || !c.store_url || !["woocommerce", "shopify"].includes(c.kind)) throw new UserError("Unknown store");
    const { data: stored, error: sErr } = await db.rpc("sales_secret_get", { p_channel: c.id });
    if (sErr || typeof stored !== "string") throw new UserError("Reconnect this store in Settings → Sales: its keys are missing");
    let store: Adapter;
    if (c.kind === "shopify") {
      if (!c.stock_location) throw new UserError("Choose which Shopify location holds your stock first (Inventory → Store sync)");
      store = shopifyAdapter(shopifyClient(c.store_url, JSON.parse(stored)), c.stock_location);
    } else {
      const [key, secret] = stored.split(":");
      store = wooAdapter(c.store_url, key, secret);
    }

    const items = await loadItems(db, owner, ids);
    const results: { product: string; result: string; message: string | null }[] = [];
    let stopped: string | null = null;
    for (const id of ids) {
      const it = items.get(id);
      if (!it) { results.push({ product: id, result: "error", message: "This product wasn't found" }); continue; }
      try {
        results.push({ product: id, ...await publishOne(db, owner, c.id, c.stock_sync !== "off", store, it, body.live === true, update) });
      } catch (e) {
        if (e instanceof StoreError && e.code === "auth") { stopped = e.message; break; } // the rest would fail the same way
        results.push({ product: id, result: "error", message: e instanceof StoreError ? refused(e) : publicMessage("channel-publish", e) });
      }
    }
    // A switched-over store: new listings follow this app's stock from here on.
    if (c.stock_sync !== "off" && results.some((r) => r.result === "created" || r.result === "linked")) {
      const { error } = await db.rpc("enable_ready_listings", { p_owner: owner, p_channel: c.id });
      if (error) throw error;
    }
    return json({ results, ...(stopped ? { stopped } : {}) });
  } catch (e) {
    if (e instanceof StoreError) return json({ error: e.message }, 502);
    return publicError("channel-publish", e, e instanceof UserError ? 400 : 500);
  }
});
