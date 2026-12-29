// Shopify Admin GraphQL ↔ Receipt Catcher. Pure helpers and the queries; network code is in shopify_http.ts.
// Only money, dates, SKUs and product names are read from orders — never customer names, emails or addresses.
import type { OrderStockRow } from "./channel_sync.ts";
import type { SaleLine, SaleOrder } from "./woo.ts";

export const SHOPIFY_VERSION = "2026-10";

/** Permissions the app needs in the store; `write` covers `read`. */
export const SHOPIFY_SCOPES = ["write_products", "write_inventory", "read_locations", "read_orders"];
/** Only needed to show new products on the Online Store without a click in Shopify. */
export const SHOPIFY_PUBLISH_SCOPE = "write_publications";

export function missingScopes(granted: string[], needed = SHOPIFY_SCOPES): string[] {
  const has = new Set(granted);
  return needed.filter((s) => !has.has(s) && !(s.startsWith("read_") && has.has(s.replace("read_", "write_"))));
}

/** "my-store", "my-store.myshopify.com" or the admin address → "my-store" (always a myshopify.com subdomain), else null. */
export function shopHandle(input: unknown): string | null {
  const s = String(input ?? "").trim().toLowerCase().replace(/^https?:\/\//, "");
  const m = s.match(/^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]{0,99})(?:[/?#]|$)/)
    ?? s.match(/^([a-z0-9][a-z0-9-]{0,99})\.myshopify\.com(?:[/?#]|$)/)
    ?? s.match(/^([a-z0-9][a-z0-9-]{0,99})$/);
  return m ? m[1] : null;
}

/** What's kept in Vault for a store: an app's client id and secret, or an existing custom app's Admin API token. */
export type ShopifyCreds = { client_id: string; client_secret: string } | { token: string };

export function shopifyCreds(b: { client_id?: unknown; client_secret?: unknown; token?: unknown }): ShopifyCreds | null {
  const ok = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{16,200}$/.test(v.trim());
  if (typeof b.token === "string" && b.token.trim()) return ok(b.token) && b.token.trim().startsWith("shpat_") ? { token: b.token.trim() } : null;
  return ok(b.client_id) && ok(b.client_secret) ? { client_id: b.client_id.trim(), client_secret: b.client_secret.trim() } : null;
}

export const gid = (type: string, id: string | number) => `gid://shopify/${type}/${id}`;
export const gidNumber = (g: string) => g.match(/^gid:\/\/shopify\/\w+\/(\d+)/)?.[1] ?? "";

/** channel_listings.external_id for Shopify is always "product:variant". */
export function shopifyExternalId(productGid: string, variantGid: string): string {
  return `${gidNumber(productGid)}:${gidNumber(variantGid)}`;
}

/* ---------- queries (checked against Shopify's published schema for SHOPIFY_VERSION) ---------- */

export const Q = {
  shop: `query { shop { name currencyCode ianaTimezone myshopifyDomain } currentAppInstallation { accessScopes { handle } } }`,
  timezone: `query { shop { ianaTimezone } }`,
  locations: `query { locations(first: 50) { nodes { id name isActive isFulfillmentService fulfillsOnlineOrders } } }`,
  publications: `query { publications(first: 25, catalogType: APP) { nodes { id name channels(first: 5) { nodes { handle name } } } } }`,
  variantsBySku: `query($q: String!) { productVariants(first: 20, query: $q) { nodes { id sku product { id status } } } }`,
  variants: `query($after: String) { productVariants(first: 100, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { id sku price title inventoryQuantity product { id title } inventoryItem { unitCost { amount } } } } }`,
  stock: `query($ids: [ID!]!, $location: ID!) { nodes(ids: $ids) { ... on ProductVariant { id inventoryItem { id tracked
    inventoryLevel(locationId: $location) { quantities(names: ["available"]) { quantity } } } } } }`,
  product: `query($id: ID!) { product(id: $id) { id status hasOnlyDefaultVariant } }`,
  orders: `query($q: String!, $after: String) { orders(first: 10, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor } nodes { id name createdAt updatedAt cancelledAt test displayFinancialStatus currencyCode taxesIncluded
      subtotalPriceSet { shopMoney { amount } } totalDiscountsSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } } totalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } }
      paymentGatewayNames transactions(first: 10) { status fees { amount { amount } } }
      lineItems(first: 20) { pageInfo { hasNextPage endCursor } nodes { name sku quantity discountedTotalSet(withCodeDiscounts: true) { shopMoney { amount } } } } } } }`,
  orderLines: `query($id: ID!, $after: String) { order(id: $id) { lineItems(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { name sku quantity discountedTotalSet(withCodeDiscounts: true) { shopMoney { amount } } } } } }`,
  stockOrders: `query($q: String!, $after: String) { orders(first: 10, after: $after, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor } nodes { id name createdAt updatedAt cancelledAt test
      lineItems(first: 20) { pageInfo { hasNextPage endCursor } nodes { quantity product { id } variant { id } } } } } }`,
  stockOrderLines: `query($id: ID!, $after: String) { order(id: $id) { lineItems(first: 50, after: $after) { pageInfo { hasNextPage endCursor }
    nodes { quantity product { id } variant { id } } } } }`,
  create: `mutation($input: ProductSetInput!) { productSet(input: $input, synchronous: true) {
    product { id status variants(first: 1) { nodes { id } } } userErrors { field message code } } }`,
  updateProduct: `mutation($product: ProductUpdateInput!) { productUpdate(product: $product) { product { id status } userErrors { field message } } }`,
  updateVariant: `mutation($product: ID!, $variants: [ProductVariantsBulkInput!]!) { productVariantsBulkUpdate(productId: $product, variants: $variants) {
    productVariants { id } userErrors { field message } } }`,
  publish: `mutation($id: ID!, $input: [PublicationInput!]!) { publishablePublish(id: $id, input: $input) { userErrors { field message } } }`,
  track: `mutation($id: ID!) { inventoryItemUpdate(id: $id, input: { tracked: true }) { userErrors { field message } } }`,
  activate: `mutation($item: ID!, $location: ID!, $key: String!) { inventoryActivate(inventoryItemId: $item, locationId: $location) @idempotent(key: $key) {
    inventoryLevel { quantities(names: ["available"]) { quantity } } userErrors { field message } } }`,
  setStock: `mutation($input: InventorySetQuantitiesInput!, $key: String!) { inventorySetQuantities(input: $input) @idempotent(key: $key) {
    userErrors { field message code } } }`,
};

/** A search for one exact SKU (Shopify's search is looser, so the answer is compared again). */
export const skuSearch = (sku: string) => `sku:"${sku.replace(/(["\\])/g, "\\$1")}"`;

/** The location stock goes to unless the seller picks another: the first active one that ships online orders. */
export interface ShopLocation { id: string; name: string; isActive: boolean; isFulfillmentService: boolean; fulfillsOnlineOrders: boolean }
export const usableLocations = (l: ShopLocation[]) => l.filter((x) => x.isActive && !x.isFulfillmentService);
export const defaultLocation = (l: ShopLocation[]) => usableLocations(l).find((x) => x.fulfillsOnlineOrders) ?? usableLocations(l)[0] ?? null;

export interface NewListing {
  title: string; html: string; sku: string; price: number; quantity: number; gtin: string | null; cost: number | null;
  image: string | null; brand: string | null; type: string | null; live: boolean;
}

export function createInput(l: NewListing, location: string) {
  return {
    title: l.title, descriptionHtml: l.html, status: l.live ? "ACTIVE" : "DRAFT",
    ...(l.brand ? { vendor: l.brand } : {}), ...(l.type ? { productType: l.type } : {}),
    ...(l.image ? { files: [{ originalSource: l.image, contentType: "IMAGE", alt: l.title }] } : {}),
    productOptions: [{ name: "Title", values: [{ name: "Default Title" }] }],
    variants: [{
      optionValues: [{ optionName: "Title", name: "Default Title" }], sku: l.sku, price: l.price.toFixed(2), inventoryPolicy: "DENY",
      ...(l.gtin ? { barcodes: [{ value: l.gtin }] } : {}),
      inventoryItem: { tracked: true, ...(l.cost != null ? { cost: l.cost.toFixed(2) } : {}) },
      inventoryQuantities: [{ locationId: location, name: "available", quantity: l.quantity }],
    }],
  };
}

/* ---------- orders ---------- */

type Money = { shopMoney: { amount: string } } | null | undefined;
export interface ShopifyLine { name?: string; sku?: string | null; quantity: number; discountedTotalSet?: Money; product?: { id: string } | null; variant?: { id: string } | null }
export interface ShopifyOrder {
  id: string; name: string; createdAt: string; updatedAt?: string; cancelledAt: string | null; test: boolean;
  displayFinancialStatus?: string | null; currencyCode?: string; taxesIncluded?: boolean;
  subtotalPriceSet?: Money; totalDiscountsSet?: Money; totalShippingPriceSet?: Money; totalTaxSet?: Money; totalPriceSet?: Money; totalRefundedSet?: Money;
  paymentGatewayNames?: string[]; transactions?: { status: string; fees?: { amount: { amount: string } }[] }[];
  lineItems: { nodes: ShopifyLine[] };
}

const cents = (n: number) => Math.round(n * 100) / 100;
const amt = (m: Money) => cents(Number(m?.shopMoney.amount) || 0);

function orderStatus(o: ShopifyOrder): SaleOrder["status"] {
  if (o.cancelledAt || o.displayFinancialStatus === "VOIDED" || o.displayFinancialStatus === "EXPIRED") return "cancelled";
  if (o.displayFinancialStatus === "REFUNDED") return "refunded";
  return /^(PAID|PARTIALLY_PAID|PARTIALLY_REFUNDED)$/.test(o.displayFinancialStatus ?? "") ? "paid" : "pending";
}

/** One order → a sales row and its lines. Test orders are skipped. The date is the day it was in the store's time zone. */
export function mapShopifyOrder(o: ShopifyOrder, timeZone = "UTC"): { order: SaleOrder; lines: SaleLine[] } | null {
  if (o.test) return null;
  const at = new Date(o.createdAt);
  if (Number.isNaN(at.getTime())) return null;
  const tax = amt(o.totalTaxSet);
  const fees = (o.transactions ?? []).filter((t) => t.status === "SUCCESS").flatMap((t) => t.fees ?? []).reduce((a, f) => a + (Number(f.amount.amount) || 0), 0);
  return {
    order: {
      external_id: gidNumber(o.id), order_number: o.name || null,
      order_date: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at),
      status: orderStatus(o), currency: (o.currencyCode ?? "USD").toUpperCase().slice(0, 3),
      items_total: cents(amt(o.subtotalPriceSet) - (o.taxesIncluded ? tax : 0)),
      discount: amt(o.totalDiscountsSet), shipping_charged: amt(o.totalShippingPriceSet), tax_collected: tax,
      refunded: amt(o.totalRefundedSet), fees: cents(fees), total: amt(o.totalPriceSet),
      payment_method: o.paymentGatewayNames?.[0]?.slice(0, 80) || null, payment_ref: null,
    },
    lines: o.lineItems.nodes.map((l) => ({ sku: l.sku?.trim() || null, name: (l.name ?? "Item").slice(0, 300), quantity: Number(l.quantity) || 1, total: amt(l.discountedTotalSet) })),
  };
}

/**
 * Stock rows for one order. Shopify sets stock aside the moment an order is placed, paid or not, so every order that
 * isn't cancelled is a sale here. Refunds keep the sale: whether the item came back is for the seller to record.
 */
export function shopifyStockRows(o: ShopifyOrder): OrderStockRow[] {
  if (o.test || Number.isNaN(Date.parse(o.createdAt))) return [];
  const qty = new Map<string, number>();
  for (const l of o.lineItems.nodes) {
    if (!l.product || !l.variant || !(l.quantity > 0)) continue; // a custom line or a deleted product
    const ext = shopifyExternalId(l.product.id, l.variant.id);
    qty.set(ext, (qty.get(ext) ?? 0) + l.quantity);
  }
  return [...qty].map(([external_id, quantity]) => ({
    order_id: gidNumber(o.id), order_number: o.name || null, external_id, quantity, state: o.cancelledAt ? "void" as const : "sold" as const, at: o.createdAt,
  }));
}

/** Which rows of an inventorySetQuantities call the errors are about; `null` when an error names no row. */
export function failedRows(errors: { field?: string[] | null; message: string }[]): Map<number, string> | null {
  const out = new Map<number, string>();
  for (const e of errors) {
    const at = (e.field ?? []).find((f) => /^\d+$/.test(f));
    if (at === undefined) return null;
    out.set(Number(at), e.message);
  }
  return out;
}
