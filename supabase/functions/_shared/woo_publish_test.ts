import { assertEquals } from "jsr:@std/assert@1";
import { plainText } from "./woo_http.ts";
import { wooCreateBody, wooMatches, wooRetryWithout } from "./woo_publish.ts";

const l = { title: "Skyline", html: "<p>x</p>", sku: "HW-1", price: 5, quantity: 2, gtin: "027084049381", image: "https://x.test/a.jpg", details: [{ name: "Brand", value: "Hot Wheels" }], live: false };

Deno.test("new Woo product: draft unless live, stock tracked", () => {
  const b = wooCreateBody(l);
  assertEquals([b.status, b.regular_price, b.manage_stock, b.stock_quantity, b.global_unique_id], ["draft", "5.00", true, 2, "027084049381"]);
  assertEquals(b.attributes, [{ name: "Brand", options: ["Hot Wheels"], visible: true }]);
  const bare = wooCreateBody({ ...l, gtin: null, image: null, live: true });
  assertEquals([bare.status, "global_unique_id" in bare, "images" in bare], ["publish", false, false]);
});

Deno.test("SKU matches are exact, and variations belong to their parent", () => {
  assertEquals(wooMatches([{ id: 1, sku: "hw-1", status: "publish" }, { id: 2, sku: "HW-10" }, { id: 4, sku: "HW-1", type: "variation", parent_id: 3, status: "draft" }], "HW-1"),
    [{ external_id: "1", live: true }, { external_id: "3:4", live: false }]);
});

Deno.test("what to retry without", () => {
  assertEquals(["product_invalid_global_unique_id", "woocommerce_product_image_upload_error", "product_invalid_sku", null].map(wooRetryWithout), ["gtin", "image", null, null]);
});

Deno.test("a store's error message loses its tags, nested ones too", () => {
  assertEquals(plainText("<strong>Error:</strong> SKU <em>A1</em> is taken"), "Error: SKU A1 is taken");
  assertEquals(["<scr<script>ipt>x", "<<script>script>x", "a <script"].map((t) => plainText(t).includes("<")), [false, false, false]);
});
