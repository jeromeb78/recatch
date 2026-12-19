import { assert, assertEquals } from "jsr:@std/assert@1";
import { mapWooProduct, planImport, variantFromTitle, type ImportRow, type WooCatalogProduct } from "../src/lib/wooImport.ts";

// Shaped like a JTC Collectibles product as the WooCommerce REST API returns it.
const datsun: WooCatalogProduct = {
  id: 46937,
  name: "Hot Wheels 2026 Compact Kings 10 of 10 Datsun Sunny Coupe Zamac JJM41",
  sku: "JJM41",
  status: "publish",
  type: "simple",
  price: "6.00",
  manage_stock: true,
  stock_quantity: 3,
  global_unique_id: "",
  images: [{ src: "https://example.com/datsun.jpg" }],
  meta_data: [
    { key: "_wc_gla_brand", value: "Hot Wheels" },
    { key: "_wc_gla_mpn", value: "JJM41" },
    { key: "_jtc_schema_release_year", value: "2026" },
    { key: "_jtc_product_line", value: "Mainline" },
    { key: "_jtc_schema_series", value: "Zamac" },
    { key: "_jtc_collectible_type", value: "Die-cast Vehicle" },
    { key: "_jtc_scale", value: "1:64" },
    { key: "faq", value: ["not", "a", "string"] },
  ],
};

Deno.test("maps a JTC die-cast listing to the seven details", () => {
  const r = mapWooProduct(datsun, { cost: 1.07 })!;
  assertEquals(r.externalId, "46937");
  assertEquals(r.brand, "Hot Wheels");
  assertEquals(r.manufacturer, "Mattel");
  assertEquals(r.collection, "Mainline");
  assertEquals(r.series, "Zamac");
  assertEquals(r.year, "2026");
  assertEquals(r.mpn, "JJM41");
  assertEquals(r.template, "diecast");
  assertEquals(r.scale, "1:64");
  assertEquals(r.price, 6);
  assertEquals(r.stock, 3);
  assertEquals(r.cost, 1.07);
  assertEquals(r.imageUrl, "https://example.com/datsun.jpg");
  assertEquals(r.isChase, false);
  assertEquals(r.live, true);
});

Deno.test("barcode, chase and toy number fallbacks", () => {
  const r = mapWooProduct({
    id: 46951,
    name: "Hot Wheels 2026 Car Culture Power Trip 0/5 - 1992 BMW M3 gold chase JKF32",
    sku: "jkf32",
    global_unique_id: "194735348121",
    meta_data: [{ key: "_wc_gla_brand", value: "Hot Wheels" }],
    manage_stock: false,
    stock_quantity: null,
  })!;
  assertEquals(r.gtin, "00194735348121");
  assertEquals(r.mpn, "JKF32"); // Mattel SKU in toy-number form
  assertEquals(r.variant, "Chase");
  assertEquals(r.isChase, true);
  assertEquals(r.stock, null); // Woo doesn't track it
  assertEquals(r.year, ""); // never guessed from the title
  assertEquals(r.collection, "");
});

Deno.test("a bad barcode is dropped and a non-Mattel SKU is not taken as the MPN", () => {
  const r = mapWooProduct({
    id: 1, name: "M2 Machines 1976 GMC Sierra Chase", sku: "26-25", global_unique_id: "123456789013",
    meta_data: [{ key: "_wc_gla_brand", value: "M2 Machines" }, { key: "_jtc_chase_variant", value: "yes" }],
  })!;
  assertEquals(r.gtin, null);
  assertEquals(r.mpn, "");
  assertEquals(r.manufacturer, ""); // asked, not guessed
  assert(r.isChase);
});

Deno.test("variations take the parent's details and a combined name", () => {
  const parent: WooCatalogProduct = { id: 10, name: "Pokémon Booster", status: "publish", meta_data: [{ key: "_wc_gla_brand", value: "Pokémon" }], images: [{ src: "https://e.com/p.jpg" }] };
  const r = mapWooProduct({ id: 11, sku: "PKM-SV1", attributes: [{ name: "Language", option: "Japanese" }], manage_stock: true, stock_quantity: 2 }, { parent })!;
  assertEquals(r.externalId, "10:11");
  assertEquals(r.title, "Pokémon Booster — Japanese");
  assertEquals(r.brand, "Pokémon");
  assertEquals(r.imageUrl, "https://e.com/p.jpg");
});

Deno.test("variant from title", () => {
  assertEquals(variantFromTitle("Lotus Elise burnt orange case H STH JJM23"), "Super Treasure Hunt");
  assertEquals(variantFromTitle("Nissan Skyline (case P Treasure Hunt) JJM13"), "Treasure Hunt");
  assertEquals(variantFromTitle("'67 Camaro TH"), "Treasure Hunt");
  assertEquals(variantFromTitle("2000 HT 2000 GT-X black"), null);
  assertEquals(variantFromTitle("Thunderbird"), null);
});

const row = (o: Partial<ImportRow>): ImportRow => ({
  externalId: "1", wooSku: "A", title: "Thing", live: true, brand: "Hot Wheels", manufacturer: "Mattel", collection: "", series: "",
  year: "", mpn: "", gtin: null, template: "diecast", variant: null, isChase: false, scale: "", price: null, stock: 1, cost: null,
  imageUrl: null, ...o,
});

Deno.test("plan: link, new, already imported, made-up and de-duplicated SKUs", () => {
  const plan = planImport([
    row({ externalId: "1", wooSku: "HKG47" }),
    row({ externalId: "2", wooSku: "HFM39" }),
    row({ externalId: "3", wooSku: "hfm39" }),
    row({ externalId: "4", wooSku: null, mpn: "JJM13", stock: -2 }),
    row({ externalId: "5", wooSku: "JKF03", stock: null }),
    row({ externalId: "6", wooSku: "OLD" }),
  ], [{ id: "p1", sku: "hkg47" }, { id: "p9", sku: "HW-JJM13" }], new Set(["6"]));

  assertEquals(plan.map((p) => p.plan), ["link", "new", "new", "new", "new", "imported"]);
  assertEquals(plan[0].productId, "p1");
  assertEquals(plan[1].sku, "HFM39");
  assertEquals(plan[2].sku, "hfm39-2");
  assertEquals(plan[1].flags, ["dup_sku"]);
  assertEquals(plan[3].sku, "HW-JJM13-2"); // made up, and not taken by an existing product
  assertEquals(plan[3].flags, ["negative", "no_sku"]);
  assertEquals(plan[3].opening, 0);
  assertEquals(plan[4].flags, ["untracked"]);
  assertEquals(plan[4].opening, null);
});
