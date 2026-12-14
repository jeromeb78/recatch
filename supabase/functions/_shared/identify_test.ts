import { assertEquals } from "jsr:@std/assert@1";
import { photoCandidate, type PhotoRead } from "./identify.ts";

const read = (o: Partial<PhotoRead>): PhotoRead => ({
  is_collectible: true, template: "diecast", brand: "Hot Wheels", title: "'71 Datsun 510", mpn: "HKG47", variant: "",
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
