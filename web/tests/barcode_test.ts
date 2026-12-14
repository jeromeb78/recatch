import { assertEquals } from "jsr:@std/assert@1";
import {
  checkDigit, comicAddon, displayGtin, expandUpcE, parseGs1, parseScan, RepeatFilter, toGtin14, validGtin, WedgeDetector,
} from "../src/lib/barcode.ts";

Deno.test("check digits", () => {
  assertEquals(checkDigit("02708404938"), 1);
  assertEquals(checkDigit("01234567890"), 5);
  assertEquals(validGtin("027084049381"), true);
  assertEquals(validGtin("027084049382"), false);
  assertEquals(validGtin("4006381333931"), true); // EAN-13
  assertEquals(validGtin("96385074"), true); // EAN-8
});

Deno.test("UPC-E expands to UPC-A", () => {
  // Classic examples from the UPC-E spec: last digit selects the pattern.
  assertEquals(expandUpcE("01234505"), "012000003455");
  assertEquals(expandUpcE("04252614"), "042100005264");
  assertEquals(expandUpcE("01234505".replace(/5$/, "6")), null); // bad check digit
  assertEquals(expandUpcE("21234505"), null); // number system 2 isn't UPC-E
});

Deno.test("everything is stored as GTIN-14 and shown as printed", () => {
  assertEquals(toGtin14("027084049381"), "00027084049381");
  assertEquals(toGtin14("4006381333931"), "04006381333931");
  assertEquals(toGtin14("01234505"), "00012000003455"); // UPC-E → UPC-A → GTIN-14
  assertEquals(toGtin14("96385074"), "00000096385074"); // EAN-8
  assertEquals(toGtin14("027084049382"), null);
  assertEquals(displayGtin("00027084049381"), "0 27084 04938 1");
  assertEquals(displayGtin("04006381333931"), "4006381333931");
});

Deno.test("scanner input: plain codes, misreads and text labels", () => {
  assertEquals(parseScan(" 027084049381 ").gtin, "00027084049381");
  assertEquals(parseScan("0 27084 04938 1").gtin, "00027084049381");
  const bad = parseScan("027084049382");
  assertEquals([bad.gtin, bad.badCheckDigit], [null, true]);
  const label = parseScan("HW-0412-TH");
  assertEquals([label.gtin, label.text], [null, "HW-0412-TH"]);
  // A PSA cert number is 8+ digits that aren't a GTIN: kept as text.
  assertEquals(parseScan("12345678").text, "12345678");
});

Deno.test("comic add-ons", () => {
  const c = parseScan("761941200927 00111");
  assertEquals([c.gtin, c.addon], ["00761941200927", "00111"]);
  assertEquals(comicAddon("00111"), { issue: 1, cover: 1, printing: 1 });
  assertEquals(comicAddon("04532"), { issue: 45, cover: 3, printing: 2 });
  assertEquals(parseScan("76194120092700111").addon, "00111");
});

Deno.test("GS1 element strings and Digital Link", () => {
  assertEquals(parseGs1("]C10100027084049381\u001d21SLAB123"), { "01": "00027084049381", "21": "SLAB123" });
  assertEquals(parseGs1("(01)00027084049381(10)LOT7"), { "01": "00027084049381", "10": "LOT7" });
  const gs = parseScan("]C10100027084049381\u001d21SLAB123");
  assertEquals([gs.gtin, gs.serial], ["00027084049381", "SLAB123"]);
  const dl = parseScan("https://id.example.com/01/00027084049381/21/A%201");
  assertEquals([dl.gtin, dl.serial], ["00027084049381", "A 1"]);
});

Deno.test("keyboard-wedge scanner vs typing", () => {
  const w = new WedgeDetector();
  let t = 1000;
  let got: string | null = null;
  for (const ch of "027084049381") got = w.key(ch, (t += 8)) ?? got;
  assertEquals(w.key("Enter", (t += 8)), "027084049381");
  // Typing: 150 ms between keys never produces a scan.
  for (const ch of "123456789") assertEquals(w.key(ch, (t += 150)), null);
  assertEquals(w.key("Enter", (t += 150)), null);
  // Too short to be a barcode.
  for (const ch of "123") w.key(ch, (t += 5));
  assertEquals(w.key("Enter", (t += 5)), null);
  // Slow keys before a fast burst are dropped; the burst still counts.
  w.key("x", (t += 400));
  t += 400; // the person stops typing, then the scanner fires
  for (const ch of "HW-0412-TH") w.key(ch, (t += 6));
  assertEquals(w.key("Tab", (t += 6)), "HW-0412-TH");
  assertEquals(got, null);
});

Deno.test("camera repeats are ignored while the code stays in view", () => {
  const f = new RepeatFilter(1500);
  assertEquals(f.accept("A", 0), true);
  assertEquals(f.accept("A", 300), false);
  assertEquals(f.accept("A", 1000), false); // still in view: window restarts each read
  assertEquals(f.accept("B", 1100), true);
  assertEquals(f.accept("A", 1200), true);
  assertEquals(f.accept("A", 2800), true); // gone for longer than the window
});
