import { assertEquals } from "jsr:@std/assert@1";
import { photoCandidate, type PhotoRead } from "./identify.ts";

const read = (o: Partial<PhotoRead>): PhotoRead => ({
  is_collectible: true, template: "diecast", brand: "Hot Wheels", manufacturer: "", collection: "", series: "", year: "", title: "'71 Datsun 510", mpn: "HKG47", variant: "",
  is_chase: false, chase_signals: [], condition: "Mint card", grader: "", grade: "", cert: "", attributes: [], confidence: 0.9,
  notes: "", ...o,
});

Deno.test("photo read → candidate", () => {
  const c = photoCandidate(read({ chase_signals: ["flame logo on card", " "], attributes: [{ key: "series", value: "J-Imports" }] }), "00027084049381")!;
  assertEquals([c.mpn, c.template, c.condition, c.gtin], ["HKG47", "diecast", "Mint card", "00027084049381"]);
  assertEquals(c.chaseSignals, ["flame logo on card"]);
  assertEquals(c.attributes, { series: "J-Imports" });
  assertEquals(c.sources.mpn, "claude");
  assertEquals(c.grade, null);
});

Deno.test("slabs keep grader, grade and cert; non-products are dropped", () => {
  const c = photoCandidate(read({ template: "tcg_single", grader: "PSA", grade: "10", cert: "12345678", mpn: "125/197" }), null)!;
  assertEquals(c.grade, { grader: "PSA", grade: "10", cert: "12345678" });
  assertEquals(photoCandidate(read({ is_collectible: false }), null), null);
  assertEquals(photoCandidate(read({ title: "  " }), null), null);
});

Deno.test("manufacturer, collection, series and year become attributes; top-level wins over the attribute list", () => {
  const c = photoCandidate(read({
    manufacturer: "Mattel", collection: "Mainline", series: "HW J-Imports 3/10", year: "©2024",
    attributes: [{ key: "series", value: "J-Imports" }, { key: "color", value: "Blue" }],
  }), null)!;
  assertEquals(c.attributes, { series: "HW J-Imports 3/10", color: "Blue", manufacturer: "Mattel", collection: "Mainline", year: "2024" });
  assertEquals([c.sources.manufacturer, c.sources.year], ["claude", "claude"]);
  assertEquals(photoCandidate(read({ year: "unknown" }), null)!.attributes?.year, undefined);
});
