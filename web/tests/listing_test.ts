import { assertEquals } from "jsr:@std/assert@1";
import { EBAY_COLUMNS, ebayCondition, ebayDraftRow, ebayTitle, listingDetails, listingHtml, listingProblems, printedGtin, type ListingProduct } from "../src/lib/listing.ts";

const p: ListingProduct = {
  sku: "HW-1", title: "Nissan Skyline <R34>", brand: "Hot Wheels", mpn: "HKG47", variant: null, condition: "Mint card", condition_note: null, grade: null,
  attributes: { series: "HW J-Imports", scale: "1:64", casting: "Skyline", empty: "" }, image_url: "https://x.test/a b.jpg", list_price: 4.5,
};

Deno.test("details keep a fixed order and use the type's labels", () => {
  assertEquals(listingDetails(p, { casting: "Casting name" }).map((d) => `${d.name}=${d.value}`),
    ["Brand=Hot Wheels", "MPN=HKG47", "Series=HW J-Imports", "Scale=1:64", "Casting name=Skyline", "Condition=Mint card"]);
  assertEquals(listingDetails({ ...p, grade: { grader: "PSA", grade: "10", cert: "123" } }).slice(-2).map((d) => d.value), ["PSA 10", "123"]);
});

Deno.test("descriptions escape HTML and prefer your own text", () => {
  const html = listingHtml(p);
  assertEquals(html.startsWith("<p>Nissan Skyline &lt;R34&gt;</p><ul><li>Brand: Hot Wheels</li>"), true);
  assertEquals(listingHtml({ ...p, description: "One\ntwo\n\n<script>x</script>" }).startsWith("<p>One<br>two</p><p>&lt;script&gt;x&lt;/script&gt;</p>"), true);
});

Deno.test("what stops a listing and what doesn't", () => {
  assertEquals(listingProblems(p, 1), { missing: [], advice: [] });
  assertEquals(listingProblems({ ...p, list_price: 0, image_url: null }, 0), { missing: ["a price"], advice: ["no picture", "none in stock"] });
});

Deno.test("eBay draft row", () => {
  const row = ebayDraftRow(p, 3, "12345", "00027084049381");
  assertEquals(EBAY_COLUMNS.slice(0, 9).map((c) => row[c]), ["Draft", "HW-1", "12345", "Nissan Skyline <R34>", "027084049381", "4.50", "3", "https://x.test/a%20b.jpg", ""]);
  assertEquals(row.Format, "FixedPrice");
  assertEquals(["New", "Sealed", "Used", "Opened – complete", "Graded", null].map(ebayCondition), ["NEW", "NEW", "USED", "USED", "", ""]);
  assertEquals(ebayTitle(`${"word ".repeat(20)}end`).length <= 80, true);
  assertEquals([printedGtin("00027084049381"), printedGtin("04006381333931"), printedGtin("x")], ["027084049381", "4006381333931", null]);
});
