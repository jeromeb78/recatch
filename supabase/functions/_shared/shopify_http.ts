// Requests to a Shopify store's Admin GraphQL API, shared by sales-sync, channel-sync and channel-publish. The host is
// always <name>.myshopify.com with the name checked by shopHandle, so a store address can't point anywhere else.
import { failedRows, gid, Q, shopHandle, SHOPIFY_VERSION, shopifyExternalId, type ShopifyCreds, type ShopifyLine, type ShopifyOrder } from "./shopify.ts";
import { StoreError } from "./woo_http.ts";

// deno-lint-ignore no-explicit-any
export type Gql = <T = any>(query: string, variables?: Record<string, unknown>) => Promise<T>;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A 24-hour token for an app the store installed (client credentials grant), or the saved token as it is. */
async function accessToken(shop: string, creds: ShopifyCreds): Promise<string> {
  if ("token" in creds) return creds.token;
  let res: Response;
  try {
    res = await fetch(`https://${shop}.myshopify.com/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: creds.client_id, client_secret: creds.client_secret }).toString(),
      redirect: "manual", signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new StoreError("Couldn't reach Shopify. Try again in a minute.");
  }
  const text = await res.text().catch(() => "");
  if (res.ok) {
    try {
      const token = (JSON.parse(text) as { access_token?: unknown }).access_token;
      if (typeof token === "string" && token) return token;
    } catch { /* not JSON: handled below */ }
  }
  if (res.status >= 500 || res.status === 429) throw new StoreError("Shopify is busy. Try again in a minute.");
  if (/shop_not_permitted/.test(text)) {
    throw new StoreError("Shopify only allows these keys for stores in the same organization as the app. Create the app in this store's own Dev Dashboard.", "auth");
  }
  if (/app_not_installed/.test(text)) throw new StoreError("The app these keys belong to isn't installed on this store. Install it from the Dev Dashboard, then try again.", "auth");
  if (res.status === 404 || (res.status >= 300 && res.status < 400)) throw new StoreError("No Shopify store found at that address. Use the name before .myshopify.com.", "auth");
  throw new StoreError("Shopify didn't accept those keys. Copy the Client ID and Client secret from the app's Settings in the Dev Dashboard.", "auth");
}

/** A function that runs queries against one store. The token is fetched once, on first use. */
export function shopifyClient(storeUrl: string, creds: ShopifyCreds): Gql {
  const shop = shopHandle(storeUrl);
  if (!shop) throw new StoreError("That isn't a Shopify store address", "auth");
  let token: Promise<string> | null = null;
  return async (query, variables = {}) => {
    const write = query.trimStart().startsWith("mutation");
    const t = await (token ??= accessToken(shop, creds));
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`https://${shop}.myshopify.com/admin/api/${SHOPIFY_VERSION}/graphql.json`, {
          method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", "X-Shopify-Access-Token": t },
          body: JSON.stringify({ query, variables }), redirect: "manual", signal: AbortSignal.timeout(write ? 45000 : 25000),
        });
      } catch {
        throw new StoreError("Couldn't reach Shopify. Try again in a minute.", "unanswered");
      }
      if (res.status === 401 || res.status === 403) throw new StoreError("Shopify didn't accept this store's saved keys. Update them in Settings → Sales.", "auth");
      if (res.status === 402 || res.status === 423) throw new StoreError("Shopify says this store is paused or locked.", "auth");
      if (res.status === 404 || (res.status >= 300 && res.status < 400)) throw new StoreError("No Shopify store found at that address.", "auth");
      const body = await res.json().catch(() => null) as { data?: unknown; errors?: { message?: string; extensions?: { code?: string } }[] | string } | null;
      const errors = Array.isArray(body?.errors) ? body.errors : body?.errors ? [{ message: String(body.errors) }] : [];
      // A throttled request did nothing, so it's safe to send again.
      if ((res.status === 429 || errors.some((e) => e.extensions?.code === "THROTTLED")) && attempt < 5) {
        await wait(1000 * (attempt + 1));
        continue;
      }
      if (errors.some((e) => e.extensions?.code === "ACCESS_DENIED")) {
        throw new StoreError("The Shopify app is missing a permission this needs. Add it in the Dev Dashboard, release the new version, and approve it in the store.", "auth",
          errors[0].message?.slice(0, 200) ?? null);
      }
      if (!res.ok || !body?.data || errors.length) {
        if (errors.length) console.error("shopify", errors.map((e) => `${e.extensions?.code ?? ""} ${e.message ?? ""}`.slice(0, 300)));
        throw new StoreError("Shopify answered with an error. Try again in a minute.", errors.length && res.ok ? null : "unanswered");
      }
      // deno-lint-ignore no-explicit-any
      return body.data as any;
    }
  };
}

/** Orders changed since a time, oldest change first, a page at a time. Lines past the first page are fetched too. */
export async function shopifyOrders(gql: Gql, since: string | null, after: string | null, forStock: boolean) {
  const { orders } = await gql(forStock ? Q.stockOrders : Q.orders, { q: since ? `updated_at:>='${since}'` : "", after });
  for (const o of orders.nodes as (ShopifyOrder & { lineItems: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: ShopifyLine[] } })[]) {
    let info = o.lineItems.pageInfo;
    while (info.hasNextPage) {
      const { order } = await gql(forStock ? Q.stockOrderLines : Q.orderLines, { id: o.id, after: info.endCursor });
      if (!order) break;
      o.lineItems.nodes.push(...order.lineItems.nodes);
      info = order.lineItems.pageInfo;
    }
  }
  return { orders: orders.nodes as ShopifyOrder[], next: orders.pageInfo.hasNextPage ? orders.pageInfo.endCursor as string : null };
}

export interface VariantStock { item: string; tracked: boolean; available: number | null }

/** Stock of up to 50 variants at one location, by listing id. A variant that's gone isn't in the answer. */
export async function shopifyStock(gql: Gql, location: string, externalIds: string[]): Promise<Map<string, VariantStock>> {
  const byGid = new Map(externalIds.map((e) => [gid("ProductVariant", e.split(":")[1]), e]));
  const { nodes } = await gql(Q.stock, { ids: [...byGid.keys()], location });
  const out = new Map<string, VariantStock>();
  for (const n of nodes) {
    const ext = n?.id && byGid.get(n.id);
    if (ext) out.set(ext, { item: n.inventoryItem.id, tracked: n.inventoryItem.tracked, available: n.inventoryItem.inventoryLevel?.quantities?.[0]?.quantity ?? null });
  }
  return out;
}

/**
 * Sets the stock of listings at the store's location: null per listing when it worked, else the reason. Turns on
 * tracking, and stocks the item at the location, where needed. Each number replaces the one just read, so an order
 * placed in between makes Shopify refuse that row; it's sent again on the next sync, after the order has come in.
 */
export async function shopifySetStock(gql: Gql, location: string, items: { listing: string; external_id: string; quantity: number }[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < items.length; i += 50) {
    const chunk = items.slice(i, i + 50);
    const have = await shopifyStock(gql, location, chunk.map((c) => c.external_id));
    let rows: { listing: string; item: string; quantity: number; from: number }[] = [];
    for (const it of chunk) {
      const s = have.get(it.external_id);
      if (!s) { out.set(it.listing, "This product is no longer in the store"); continue; }
      let from = s.available;
      if (!s.tracked) {
        const { inventoryItemUpdate: r } = await gql(Q.track, { id: s.item });
        if (r.userErrors.length) { out.set(it.listing, r.userErrors[0].message); continue; }
      }
      if (from === null) {
        const { inventoryActivate: r } = await gql(Q.activate, { item: s.item, location, key: crypto.randomUUID() });
        if (r.userErrors.length) { out.set(it.listing, r.userErrors[0].message); continue; }
        from = r.inventoryLevel?.quantities?.[0]?.quantity ?? 0;
      }
      if (from === it.quantity) out.set(it.listing, null);
      else rows.push({ listing: it.listing, item: s.item, quantity: it.quantity, from: from as number });
    }
    // Shopify applies all rows or none: leave out the ones it names and send the rest once more.
    for (let round = 0; rows.length && round < 2; round++) {
      const { inventorySetQuantities: r } = await gql(Q.setStock, {
        key: crypto.randomUUID(),
        input: { name: "available", reason: "correction", quantities: rows.map((x) => ({ inventoryItemId: x.item, locationId: location, quantity: x.quantity, changeFromQuantity: x.from })) },
      });
      if (!r.userErrors.length) {
        for (const x of rows) out.set(x.listing, null);
        rows = [];
        break;
      }
      const bad = failedRows(r.userErrors);
      if (!bad || round === 1) {
        for (const [n, x] of rows.entries()) out.set(x.listing, bad?.get(n) ?? r.userErrors[0].message);
        break;
      }
      for (const [n, msg] of bad) if (rows[n]) out.set(rows[n].listing, msg);
      rows = rows.filter((_, n) => !bad.has(n));
    }
  }
  return out;
}

/** The variants with exactly this SKU. */
export async function shopifyBySku(gql: Gql, sku: string, search: string) {
  const { productVariants } = await gql(Q.variantsBySku, { q: search });
  return (productVariants.nodes as { id: string; sku: string | null; product: { id: string; status: string } }[])
    .filter((v) => v.sku?.trim().toUpperCase() === sku.trim().toUpperCase())
    .map((v) => ({ external_id: shopifyExternalId(v.product.id, v.id), live: v.product.status === "ACTIVE" }));
}
