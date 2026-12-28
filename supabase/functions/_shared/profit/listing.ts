// GENERATED from web/src/lib/listing.ts by scripts/sync-profit-lib.mjs — edit the original, then re-run the script.
// What a product looks like as a store listing: details, description, what's missing, and eBay's draft upload file.
// Pure; tested in web/tests/listing_test.ts. Copied to supabase/functions/_shared/profit by scripts/sync-profit-lib.mjs.

export interface ListingProduct {
  sku: string;
  title: string;
  brand: string | null;
  mpn: string | null;
  variant: string | null;
  condition: string | null;
  condition_note: string | null;
  grade: { grader?: string; grade?: string; cert?: string } | null;
  attributes: Record<string, string> | null;
  description?: string | null;
  image_url: string | null;
  list_price: number | null;
}

export interface Detail { name: string; value: string }

const LABEL: Record<string, string> = {
  manufacturer: "Manufacturer", collection: "Collection", series: "Series", year: "Year", scale: "Scale",
};
const titleCase = (k: string) => k.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** The facts a buyer looks for, in a fixed order. `labels` are the product type's own field names. */
export function listingDetails(p: ListingProduct, labels: Record<string, string> = {}): Detail[] {
  const out: Detail[] = [];
  const add = (name: string, value: unknown) => {
    const v = String(value ?? "").trim();
    if (v && !out.some((d) => d.name.toLowerCase() === name.toLowerCase())) out.push({ name, value: v });
  };
  add("Brand", p.brand);
  add("MPN", p.mpn);
  const attrs = p.attributes ?? {};
  for (const k of Object.keys(LABEL)) add(labels[k] ?? LABEL[k], attrs[k]);
  for (const [k, v] of Object.entries(attrs)) if (!(k in LABEL)) add(labels[k] ?? titleCase(k), v);
  add("Variant", p.variant);
  add("Condition", p.condition);
  if (p.grade?.grade) add("Grade", [p.grade.grader, p.grade.grade].filter(Boolean).join(" "));
  add("Certification number", p.grade?.cert);
  return out;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The description sent to a store: yours when there is one (plain text), then the condition note and the details. */
export function listingHtml(p: ListingProduct, labels: Record<string, string> = {}): string {
  const own = (p.description ?? "").trim();
  const paras = (own || p.title).split(/\n\s*\n/).map((t) => `<p>${escapeHtml(t.trim()).replace(/\n/g, "<br>")}</p>`);
  const note = p.condition_note?.trim();
  if (note) paras.push(`<p>${escapeHtml(note)}</p>`);
  const details = listingDetails(p, labels).map((d) => `<li>${escapeHtml(d.name)}: ${escapeHtml(d.value)}</li>`);
  return paras.join("") + (details.length ? `<ul>${details.join("")}</ul>` : "");
}

/** `missing` stops a new listing; `advice` doesn't. */
export function listingProblems(p: ListingProduct, onHand: number): { missing: string[]; advice: string[] } {
  const missing: string[] = [];
  const advice: string[] = [];
  if (!p.title.trim()) missing.push("a name");
  if (!p.sku.trim()) missing.push("a SKU");
  if (!(Number(p.list_price) > 0)) missing.push("a price");
  if (!p.image_url) advice.push("no picture");
  if (!(onHand > 0)) advice.push("none in stock");
  return { missing, advice };
}

/** A stored 14-digit GTIN as the number printed on the box: 12 digits for a UPC, 13 for an EAN. */
export function printedGtin(gtin14: string | null | undefined): string | null {
  if (!gtin14 || !/^\d{14}$/.test(gtin14)) return null;
  if (gtin14.startsWith("00")) return gtin14.slice(2);
  return gtin14.startsWith("0") ? gtin14.slice(1) : gtin14;
}

/* ---------- eBay draft upload (Seller Hub → Reports → Upload) ---------- */

export const EBAY_COLUMNS = [
  "Action(SiteID=US|Country=US|Currency=USD|Version=1193|CC=UTF-8)", "Custom label (SKU)", "Category ID", "Title", "UPC", "Price",
  "Quantity", "Item photo URL", "Condition ID", "Description", "Format",
];

/** Titles over eBay's 80 characters are cut at a word. */
export function ebayTitle(title: string): string {
  const t = title.trim().replace(/\s+/g, " ");
  if (t.length <= 80) return t;
  const cut = t.slice(0, 81);
  return cut.slice(0, cut.lastIndexOf(" ") > 40 ? cut.lastIndexOf(" ") : 80).trim();
}

/** The file takes only NEW or USED. Anything not plainly one of them stays blank, to be picked in eBay's draft. */
export function ebayCondition(condition: string | null): "NEW" | "USED" | "" {
  const c = (condition ?? "").trim().toLowerCase();
  if (/^(new|sealed|mint on card|mint in box|new in box)$/.test(c)) return "NEW";
  if (/^used\b|^opened\b|^loose\b/.test(c)) return "USED";
  return "";
}

export function ebayDraftRow(p: ListingProduct, onHand: number, categoryId: string, gtin: string | null, labels: Record<string, string> = {}): Record<string, string> {
  const upc = printedGtin(gtin);
  return Object.fromEntries(EBAY_COLUMNS.map((c, i) => [c, [
    "Draft", p.sku, categoryId, ebayTitle(p.title), upc?.length === 12 ? upc : "", p.list_price ? Number(p.list_price).toFixed(2) : "",
    String(Math.max(0, Math.floor(onHand))), p.image_url ? p.image_url.replace(/ /g, "%20") : "", ebayCondition(p.condition),
    listingHtml(p, labels), "FixedPrice",
  ][i]]));
}
