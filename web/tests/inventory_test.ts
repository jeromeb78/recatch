import { assertEquals } from "jsr:@std/assert@1";
import { allocateLot, buyCheck, coreValues, countVariance, daysSince, manufacturerFor, missingCore, normalizeYear, suggestSku } from "../src/lib/inventory.ts";
import { fromUpcItemDb, guessTemplate, mergeCandidates, type Candidate } from "../src/lib/lookup.ts";

const lineTotal = (m: Map<string, number>, items: { key: string; quantity: number }[]) =>
  Math.round(items.reduce((s, i) => s + (m.get(i.key) ?? 0) * i.quantity, 0) * 100) / 100;

Deno.test("lot: by value puts the cost where the value is", () => {
  // $40 lot: one Treasure Hunt worth $25 and 49 mainline cars worth $1.50 each.
  const items = [
    { key: "th", quantity: 1, estValue: 25 },
    { key: "main", quantity: 49, estValue: 1.5 },
  ];
  const m = allocateLot(40, items, "by_value");
  assertEquals(m.get("th"), 10.15); // 40 × 25 / 98.5
  assertEquals(lineTotal(m, items), 40);
  const eq = allocateLot(40, items, "equal");
  assertEquals(eq.get("th"), 0.8);
  assertEquals(lineTotal(eq, items), 40);
});

Deno.test("lot: unknown values count as the average, rounding lands on the biggest line", () => {
  const items = [
    { key: "a", quantity: 3, estValue: 2 },
    { key: "b", quantity: 1, estValue: null },
    { key: "c", quantity: 1, estValue: 4 },
  ];
  const m = allocateLot(10, items, "by_value");
  assertEquals(lineTotal(m, items), 10);
  assertEquals(m.get("b"), m.get("c")! * 0.75); // b weighted at avg(2,4)=3 vs c's 4
});

Deno.test("lot: manual keeps typed costs and spreads the rest", () => {
  const items = [
    { key: "slab", quantity: 1, manualUnitCost: 30 },
    { key: "x", quantity: 2 },
    { key: "y", quantity: 2 },
  ];
  const m = allocateLot(50, items, "manual");
  assertEquals([m.get("slab"), m.get("x"), m.get("y")], [30, 5, 5]);
  assertEquals(allocateLot(10, [], "equal").size, 0);
});

Deno.test("count variance lists what's missing or extra, biggest first", () => {
  const rows = countVariance(new Map([["a", 3], ["b", 1], ["c", 0]]), new Map([["a", 3], ["b", 0], ["d", 2]]));
  assertEquals(rows, [
    { productId: "d", expected: 0, counted: 2, difference: 2 },
    { productId: "b", expected: 1, counted: 0, difference: -1 },
    { productId: "a", expected: 3, counted: 3, difference: 0 },
  ]);
});

Deno.test("buy check", () => {
  const r = buyCheck({ ask: 1.25, salePrice: 27.99, labelCost: 4.1 });
  assertEquals(r.fees, 4.01); // 13.25% + $0.30
  assertEquals(r.profit, 18.63);
  assertEquals(r.verdict, "buy");
  assertEquals(buyCheck({ ask: 6, salePrice: 7.49, labelCost: 4.1 }).verdict, "pass");
  assertEquals(buyCheck({ ask: 1, salePrice: 9, labelCost: 4.1, shippingCharged: 0 }).verdict, "thin");
  assertEquals(buyCheck({ ask: 1, salePrice: null }).verdict, "unknown");
});

Deno.test("SKU suggestions are unique and mark chases", () => {
  const taken = new Set(["hw-hkg47"]);
  assertEquals(suggestSku({ brand: "Hot Wheels", mpn: "HKG47", title: "x" }, taken), "HW-HKG47-2");
  assertEquals(suggestSku({ brand: "Hot Wheels", mpn: "hkg-47", title: "x", isChase: true, variant: "Super Treasure Hunt" }, new Set()), "HW-HKG47-STH");
  assertEquals(suggestSku({ title: "Funko Pop Batman 01" }, new Set()), "FK-FUNKPOPBATM");
  assertEquals(daysSince("2026-12-01T00:00:00Z", new Date("2026-12-13T12:00:00Z")), 12);
});

const c = (o: Partial<Candidate>): Candidate => ({ title: "x", sources: {}, confidence: 0.5, ...o });

Deno.test("merge: own product beats external titles, chase signals need a confirm", () => {
  const r = mergeCandidates([
    c({ title: "HOT WHEELS BASIC CAR ASST", brand: "Mattel", gtin: "00027084049381", sources: { title: "upcdb", brand: "upcdb" }, confidence: 0.7 }),
    c({ productId: "p1", mpn: "HKG47", title: "'71 Datsun 510", sources: { title: "own", mpn: "own" }, confidence: 1 }),
    c({ mpn: "HKG47", title: "Datsun 510", chaseSignals: ["flame logo"], sources: { title: "claude", mpn: "claude" }, confidence: 0.8 }),
  ]);
  assertEquals(r.candidates.length, 2);
  assertEquals(r.candidates[0].title, "'71 Datsun 510");
  assertEquals(r.candidates[0].productId, "p1");
  assertEquals(r.candidates[0].chaseSignals, ["flame logo"]);
  assertEquals([r.ambiguous, r.needsConfirm], [true, true]);
});

Deno.test("merge: same product from two sources fills in missing fields", () => {
  const r = mergeCandidates([
    c({ title: "LEGO Star Wars X-Wing 75301", sources: { title: "upcdb" }, confidence: 0.7 }),
    c({ title: "LEGO Star Wars X-Wing 75301", brand: "LEGO", imageUrl: "https://img/x.jpg", sources: { brand: "cache", imageUrl: "cache" }, confidence: 0.6 }),
  ]);
  assertEquals(r.candidates.length, 1);
  assertEquals([r.candidates[0].brand, r.candidates[0].imageUrl, r.ambiguous], ["LEGO", "https://img/x.jpg", false]);
});

Deno.test("UPC database items and template guesses", () => {
  const cand = fromUpcItemDb("00027084049381", { title: "Hot Wheels 2024 '71 Datsun 510", brand: "Hot Wheels", model: "HKG47", images: ["http://x", "https://y.jpg"] });
  assertEquals([cand?.mpn, cand?.imageUrl], ["HKG47", "https://y.jpg"]);
  assertEquals(fromUpcItemDb("1", { title: " " }), null);
  assertEquals(guessTemplate("2024 '71 Datsun 510", "Hot Wheels"), "diecast");
  assertEquals(guessTemplate("Pokémon Scarlet & Violet Booster Box"), "tcg_sealed");
  assertEquals(guessTemplate("Funko Pop! Batman"), "funko");
  assertEquals(guessTemplate("Desk lamp"), "generic");
});

Deno.test("coreValues reads columns and attributes, missingCore lists blanks in order", () => {
  const v = coreValues({ title: " '71 Datsun 510 ", brand: "Hot Wheels", mpn: null, attributes: { series: "HW J-Imports", year: "2024" } });
  assertEquals(v.title, "'71 Datsun 510");
  assertEquals(missingCore(v), ["manufacturer", "collection", "mpn"]);
  assertEquals(missingCore(coreValues({})).length, 7);
});

Deno.test("manufacturerFor knows common brands and leaves unclear ones blank", () => {
  assertEquals(manufacturerFor("Hot Wheels"), "Mattel");
  assertEquals(manufacturerFor("MATCHBOX"), "Mattel");
  assertEquals(manufacturerFor("Funko Pop!"), "Funko");
  assertEquals(manufacturerFor("Johnny Lightning"), "");
  assertEquals(manufacturerFor("Some Brand"), "");
  assertEquals(manufacturerFor(null), "");
});

Deno.test("normalizeYear keeps plausible four-digit years", () => {
  const now = new Date("2026-12-19");
  assertEquals(normalizeYear("©2024 Mattel", now), "2024");
  assertEquals(normalizeYear("1968", now), "1968");
  assertEquals(normalizeYear("2099", now), "");
  assertEquals(normalizeYear("HKG47", now), "");
});
