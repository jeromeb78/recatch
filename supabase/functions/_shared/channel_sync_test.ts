import { assertEquals } from "jsr:@std/assert@1";
import { batchBody, batchResults, lineExternalId, orderStockRows, publishedQty, pushBatches, storeStock } from "./channel_sync.ts";

Deno.test("order lines become one stock row per listing", () => {
  const rows = orderStockRows({
    id: 901, number: "901", status: "processing", date_created_gmt: "2026-12-20T15:04:05",
    line_items: [
      { product_id: 10, quantity: 1 },
      { product_id: 10, quantity: 2 },
      { product_id: 20, variation_id: 21, quantity: 1 },
      { product_id: 0, quantity: 1 }, // a deleted product
    ],
  });
  assertEquals(rows, [
    { order_id: "901", order_number: "901", external_id: "10", quantity: 3, state: "sold", at: "2026-12-20T15:04:05Z" },
    { order_id: "901", order_number: "901", external_id: "20:21", quantity: 1, state: "sold", at: "2026-12-20T15:04:05Z" },
  ]);
});

Deno.test("order states", () => {
  const st = (status: string) => orderStockRows({ id: 1, status, date_created_gmt: "2026-12-20T00:00:00", line_items: [{ product_id: 5, quantity: 1 }] })[0]?.state ?? null;
  assertEquals([st("completed"), st("on-hold"), st("shipped"), st("cancelled"), st("failed"), st("refunded"), st("pending"), st("checkout-draft")],
    ["sold", "sold", "sold", "void", "void", null, null, null]);
  assertEquals(orderStockRows({ id: 1, status: "completed", line_items: [{ product_id: 5, quantity: 1 }] }), []); // no date
  assertEquals(lineExternalId({ product_id: 7, variation_id: 0 }), "7");
});

Deno.test("published quantity rules", () => {
  assertEquals(publishedQty(5, { mode: "all" }), 5);
  assertEquals(publishedQty(-2, null), 0);
  assertEquals(publishedQty(2.7, undefined), 2);
  assertEquals(publishedQty(5, { mode: "fixed", qty: 1 }), 1);
  assertEquals(publishedQty(0, { mode: "fixed", qty: 1 }), 0);
  assertEquals(publishedQty(10, { mode: "percent", pct: 50 }), 5);
  assertEquals(publishedQty(1, { mode: "percent", pct: 50 }), 1);
  assertEquals(publishedQty(4, { mode: "reserve", keep: 1 }), 3);
  assertEquals(publishedQty(1, { mode: "reserve", keep: 2 }), 0);
});

Deno.test("pushes are grouped by endpoint, 100 at a time", () => {
  const items = Array.from({ length: 150 }, (_, i) => ({ listing: `l${i}`, external_id: String(1000 + i), quantity: i % 3 }));
  items.push({ listing: "v1", external_id: "50:51", quantity: 2 }, { listing: "bad", external_id: "x", quantity: 1 });
  const b = pushBatches(items);
  assertEquals(b.map((x) => [x.path, x.items.length]), [["products/batch", 100], ["products/batch", 50], ["products/50/variations/batch", 1]]);
  assertEquals(batchBody(b[2]), { update: [{ id: 51, manage_stock: true, stock_quantity: 2 }] });
});

Deno.test("batch answers: per-item errors and missing items", () => {
  const [b] = pushBatches([
    { listing: "a", external_id: "1", quantity: 1 },
    { listing: "b", external_id: "2", quantity: 1 },
    { listing: "c", external_id: "3", quantity: 1 },
  ]);
  const r = batchResults(b, { update: [{ id: 1, stock_quantity: 1 }, { id: 2, error: { code: "woocommerce_rest_product_invalid_id", message: "Invalid ID." } }] });
  assertEquals([...r], [["a", null], ["b", "Invalid ID."], ["c", "The store didn't confirm this update"]]);
  assertEquals(batchResults(b, null).get("a"), "The store didn't confirm this update");
});

Deno.test("store stock", () => {
  assertEquals(storeStock({ manage_stock: true, stock_quantity: 3 }), 3);
  assertEquals(storeStock({ manage_stock: true, stock_quantity: -2 }), 0);
  assertEquals(storeStock({ manage_stock: true, stock_quantity: null }), null);
  assertEquals(storeStock({ manage_stock: false, stock_quantity: 3 }), null);
  assertEquals(storeStock({ manage_stock: "parent", stock_quantity: 3 }), null);
});
