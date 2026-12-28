import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  createInput, defaultLocation, failedRows, mapShopifyOrder, missingScopes, shopHandle, shopifyCreds, shopifyExternalId, shopifyStockRows, skuSearch,
  type ShopifyOrder,
} from "./shopify.ts";
import { shopifyClient, shopifySetStock } from "./shopify_http.ts";
import { StoreError } from "./woo_http.ts";

const m = (amount: string) => ({ shopMoney: { amount } });
const order = (o: Partial<ShopifyOrder> = {}): ShopifyOrder => ({
  id: "gid://shopify/Order/900", name: "#1001", createdAt: "2026-12-21T03:30:00Z", cancelledAt: null, test: false, displayFinancialStatus: "PAID", currencyCode: "USD",
  subtotalPriceSet: m("20.00"), totalDiscountsSet: m("2.00"), totalShippingPriceSet: m("5.00"), totalTaxSet: m("1.65"), totalPriceSet: m("26.65"), totalRefundedSet: m("0.0"),
  paymentGatewayNames: ["shopify_payments"], transactions: [{ status: "SUCCESS", fees: [{ amount: { amount: "1.07" } }] }, { status: "FAILURE", fees: [{ amount: { amount: "9" } }] }],
  lineItems: { nodes: [
    { name: "Red Skyline", sku: " HW-1 ", quantity: 2, discountedTotalSet: m("20.00"), product: { id: "gid://shopify/Product/10" }, variant: { id: "gid://shopify/ProductVariant/11" } },
  ] },
  ...o,
});

Deno.test("only myshopify.com store names are accepted", () => {
  assertEquals(["My-Store", "my-store.myshopify.com", "https://my-store.myshopify.com/admin", "https://admin.shopify.com/store/my-store/products"].map(shopHandle),
    ["my-store", "my-store", "my-store", "my-store"]);
  assertEquals(["", "evil.com", "a.b.myshopify.com", "x.myshopify.com.evil.com", "my-store.myshopify.com@evil.com", "-x", "a/b", "admin.shopify.com/store/../x", null].map(shopHandle),
    Array(9).fill(null));
});

Deno.test("credentials: an app's id and secret, or an Admin API token", () => {
  assertEquals(shopifyCreds({ client_id: "a".repeat(32), client_secret: ` shpss_${"b".repeat(32)} ` }), { client_id: "a".repeat(32), client_secret: `shpss_${"b".repeat(32)}` });
  assertEquals(shopifyCreds({ token: `shpat_${"c".repeat(32)}` }), { token: `shpat_${"c".repeat(32)}` });
  assertEquals([shopifyCreds({ token: "nope" }), shopifyCreds({ client_id: "a".repeat(32) }), shopifyCreds({ client_id: "x\r\ny".repeat(9), client_secret: "b".repeat(32) })], [null, null, null]);
});

Deno.test("write permission covers read", () => {
  assertEquals(missingScopes(["write_products", "write_inventory", "write_orders", "read_locations"]), []);
  assertEquals(missingScopes(["read_products", "write_inventory"]), ["write_products", "read_locations", "read_orders"]);
});

Deno.test("an order becomes a sale, dated in the store's time zone", () => {
  const r = mapShopifyOrder(order(), "America/Chicago")!;
  assertEquals(r.order, {
    external_id: "900", order_number: "#1001", order_date: "2026-12-20", status: "paid", currency: "USD", items_total: 20, discount: 2, shipping_charged: 5,
    tax_collected: 1.65, refunded: 0, fees: 1.07, total: 26.65, payment_method: "shopify_payments", payment_ref: null,
  });
  assertEquals(r.lines, [{ sku: "HW-1", name: "Red Skyline", quantity: 2, total: 20 }]);
  const st = (o: Partial<ShopifyOrder>) => mapShopifyOrder(order(o))?.order.status ?? null;
  assertEquals([st({ displayFinancialStatus: "PARTIALLY_REFUNDED" }), st({ displayFinancialStatus: "REFUNDED" }), st({ displayFinancialStatus: "PENDING" }),
    st({ cancelledAt: "2026-12-22T00:00:00Z" }), st({ displayFinancialStatus: "VOIDED" }), st({ test: true })], ["paid", "refunded", "pending", "cancelled", "cancelled", null]);
});

Deno.test("order stock: one row per listing; unpaid orders hold stock, cancelled ones give it back", () => {
  const line = order().lineItems.nodes[0];
  const nodes = [line, { ...line, quantity: 1 }, { ...line, product: null }, { ...line, variant: null }];
  assertEquals(shopifyStockRows(order({ displayFinancialStatus: "PENDING", lineItems: { nodes } })),
    [{ order_id: "900", order_number: "#1001", external_id: "10:11", quantity: 3, state: "sold", at: "2026-12-21T03:30:00Z" }]);
  assertEquals(shopifyStockRows(order({ cancelledAt: "2026-12-22T00:00:00Z" }))[0].state, "void");
  assertEquals(shopifyStockRows(order({ test: true })), []);
});

Deno.test("new product input", () => {
  const i = createInput({ title: "T", html: "<p>T</p>", sku: "S", price: 4.5, quantity: 3, gtin: null, cost: 1.255, image: null, brand: null, type: null, live: false }, "gid://shopify/Location/1");
  assertEquals([i.status, i.variants[0].price, i.variants[0].inventoryQuantities[0].quantity, "files" in i, "barcodes" in i.variants[0]], ["DRAFT", "4.50", 3, false, false]);
  assertEquals(shopifyExternalId("gid://shopify/Product/1", "gid://shopify/ProductVariant/2"), "1:2");
  assertEquals(skuSearch('A"B\\'), 'sku:"A\\"B\\\\"');
});

Deno.test("locations and error rows", () => {
  const l = (id: string, o = {}) => ({ id, name: id, isActive: true, isFulfillmentService: false, fulfillsOnlineOrders: false, ...o });
  assertEquals(defaultLocation([l("a", { isActive: false }), l("b"), l("c", { fulfillsOnlineOrders: true })])?.id, "c");
  assertEquals(defaultLocation([l("a", { isFulfillmentService: true })]), null);
  assertEquals(failedRows([{ field: ["input", "quantities", "1", "quantity"], message: "x" }]), new Map([[1, "x"]]));
  assertEquals(failedRows([{ field: ["input"], message: "x" }]), null);
});

/** Runs fn with Shopify answered by `answer` instead of the network. */
async function withShopify(answer: (query: string, variables: Record<string, unknown>) => unknown, fn: () => Promise<void>) {
  const real = globalThis.fetch;
  globalThis.fetch = ((_u: string, init: RequestInit) => {
    const { query, variables } = JSON.parse(String(init.body));
    return Promise.resolve(new Response(JSON.stringify(answer(query, variables))));
  }) as typeof fetch;
  try { await fn(); } finally { globalThis.fetch = real; }
}
const creds = { token: `shpat_${"c".repeat(32)}` };
const LOC = "gid://shopify/Location/1";

Deno.test("stock push: tracks, stocks at the location, skips what's right, isolates a refused row", async () => {
  const sets: { quantity: number; changeFromQuantity: number }[][] = [];
  const tracked: unknown[] = [];
  const v = (n: number, qty: number | null, t = true) => ({ id: `gid://shopify/ProductVariant/${n}`, inventoryItem: { id: `gid://shopify/InventoryItem/${n}`, tracked: t, inventoryLevel: qty === null ? null : { quantities: [{ quantity: qty }] } } });
  await withShopify((q, vars) => {
    if (q.includes("nodes(ids")) return { data: { nodes: [v(1, 5), v(2, 9), v(3, null, false), v(4, 1), null] } };
    if (q.includes("inventoryItemUpdate")) { tracked.push(vars.id); return { data: { inventoryItemUpdate: { userErrors: [] } } }; }
    if (q.includes("inventoryActivate")) return { data: { inventoryActivate: { inventoryLevel: { quantities: [{ quantity: 0 }] }, userErrors: [] } } };
    const rows = (vars.input as { quantities: { quantity: number; changeFromQuantity: number }[] }).quantities;
    sets.push(rows);
    const at = rows.findIndex((r) => r.changeFromQuantity === 1);
    return { data: { inventorySetQuantities: { userErrors: at >= 0 ? [{ field: ["input", "quantities", String(at), "changeFromQuantity"], message: "stale" }] : [] } } };
  }, async () => {
    const r = await shopifySetStock(shopifyClient("https://s.myshopify.com", creds), LOC,
      [1, 2, 3, 4, 5].map((n) => ({ listing: `l${n}`, external_id: `9:${n}`, quantity: 5 })));
    assertEquals(Object.fromEntries(r), { l1: null, l2: null, l3: null, l4: "stale", l5: "This product is no longer in the store" });
  });
  assertEquals(tracked, ["gid://shopify/InventoryItem/3"]);
  assertEquals(sets.map((s) => s.map((x) => [x.quantity, x.changeFromQuantity])), [[[5, 9], [5, 0], [5, 1]], [[5, 9], [5, 0]]]);
});

Deno.test("a missing permission is an auth error, not a retry", async () => {
  await withShopify(() => ({ data: null, errors: [{ message: "Access denied for orders field.", extensions: { code: "ACCESS_DENIED" } }] }), async () => {
    const e = await assertRejects(() => shopifyClient("https://s.myshopify.com", creds)("query { shop { name } }"), StoreError);
    assertEquals(e.code, "auth");
  });
});
