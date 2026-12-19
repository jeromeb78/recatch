// GENERATED from web/src/lib/inventory.ts by scripts/sync-profit-lib.mjs — edit the original, then re-run the script.
// Master inventory math: lot cost allocation, count variance, buy check and SKU suggestions. Pure; tested in
// web/tests/inventory_test.ts. Design: docs/inventory/03-master-inventory.md and 00-collectibles.md.

export type MovementKind =
  | "receive" | "sale" | "return" | "adjust" | "count" | "transfer_out" | "transfer_in" | "damage" | "personal";

export const MOVEMENT_LABEL: Record<MovementKind, string> = {
  receive: "Received",
  sale: "Sold",
  return: "Returned",
  adjust: "Adjusted",
  count: "Counted",
  transfer_out: "Moved out",
  transfer_in: "Moved in",
  damage: "Damaged",
  personal: "Personal use",
};

export interface LotItem {
  key: string;
  quantity: number;
  /** What one unit should sell for; used by "by value". Missing values count as the average of the others. */
  estValue?: number | null;
  /** Typed unit cost; used by "manual". */
  manualUnitCost?: number | null;
}

export type Allocation = "equal" | "by_value" | "manual";

const cents = (n: number) => Math.round(n * 100);

/**
 * Splits a lot's total cost across its items and returns a unit cost per item key (4 decimals). The total of
 * unit cost × quantity always equals the lot total to the cent: any rounding is put on the largest line.
 * "manual" keeps typed costs and spreads what's left equally over items without one.
 */
export function allocateLot(total: number, items: LotItem[], method: Allocation): Map<string, number> {
  const out = new Map<string, number>();
  const live = items.filter((i) => i.quantity > 0);
  if (!live.length) return out;
  const totalCents = cents(total);

  let weights: number[];
  let fixedCents = 0;
  const fixed = new Map<string, number>();
  if (method === "manual") {
    for (const i of live) {
      if (i.manualUnitCost != null && i.manualUnitCost >= 0) {
        fixed.set(i.key, i.manualUnitCost);
        fixedCents += cents(i.manualUnitCost * i.quantity);
      }
    }
    weights = live.map((i) => (fixed.has(i.key) ? 0 : i.quantity));
  } else if (method === "by_value") {
    const known = live.filter((i) => i.estValue != null && i.estValue > 0);
    const avg = known.length ? known.reduce((s, i) => s + (i.estValue as number), 0) / known.length : 1;
    weights = live.map((i) => i.quantity * (i.estValue != null && i.estValue > 0 ? i.estValue : avg));
  } else {
    weights = live.map((i) => i.quantity);
  }

  const remaining = Math.max(0, totalCents - fixedCents);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const lineCents = live.map((i, n) => (fixed.has(i.key) ? cents(fixed.get(i.key)! * i.quantity) : wsum > 0 ? Math.round((remaining * weights[n]) / wsum) : 0));
  // Put rounding on the biggest share so line totals add up exactly.
  if (wsum > 0) {
    const drift = totalCents - lineCents.reduce((a, b) => a + b, 0);
    if (drift !== 0 && method !== "manual") {
      let big = 0;
      lineCents.forEach((c, n) => { if (c > lineCents[big]) big = n; });
      lineCents[big] += drift;
    } else if (drift !== 0) {
      const free = live.map((_, n) => n).filter((n) => !fixed.has(live[n].key));
      if (free.length) {
        const big = free.reduce((b, n) => (lineCents[n] > lineCents[b] ? n : b), free[0]);
        lineCents[big] += drift;
      }
    }
  }
  live.forEach((i, n) => {
    out.set(i.key, fixed.has(i.key) ? fixed.get(i.key)! : Math.round((lineCents[n] / 100 / i.quantity) * 10000) / 10000);
  });
  return out;
}

export interface VarianceRow {
  productId: string;
  expected: number;
  counted: number;
  difference: number;
}

/** Count mode: what the ledger expects at a location vs what was scanned. Unscanned products count as 0. */
export function countVariance(expected: Map<string, number>, counted: Map<string, number>): VarianceRow[] {
  const ids = new Set([...expected.keys(), ...counted.keys()]);
  const rows: VarianceRow[] = [];
  for (const id of ids) {
    const e = expected.get(id) ?? 0;
    const c = counted.get(id) ?? 0;
    if (e === 0 && c === 0) continue;
    rows.push({ productId: id, expected: e, counted: c, difference: c - e });
  }
  return rows.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference) || a.productId.localeCompare(b.productId));
}

export interface FeeProfile {
  pct: number;          // e.g. 0.1325
  fixed: number;        // per order
  pctOnShipping: boolean;
}

/** Starting points only: each channel's real fees vary by category, store plan and promotions. Editable later. */
export const DEFAULT_FEES: Record<string, FeeProfile> = {
  ebay: { pct: 0.1325, fixed: 0.3, pctOnShipping: true },
  woocommerce: { pct: 0.029, fixed: 0.3, pctOnShipping: true },
};

export interface BuyCheckInput {
  ask: number;
  /** Expected sale price (median of matched comps, or your own recent sale price). */
  salePrice: number | null;
  shippingCharged?: number;  // what the buyer pays for shipping
  labelCost?: number;        // what the label costs you
  fees?: FeeProfile;
}

export interface BuyCheckResult {
  fees: number;
  net: number;     // what you keep after fees and shipping, before cost
  profit: number;  // net − ask
  margin: number | null;
  verdict: "buy" | "thin" | "pass" | "unknown";
}

/** Scan in a store or at a show: is it worth buying at this price? */
export function buyCheck(i: BuyCheckInput): BuyCheckResult {
  if (i.salePrice == null || !(i.salePrice > 0)) return { fees: 0, net: 0, profit: 0, margin: null, verdict: "unknown" };
  const fees = i.fees ?? DEFAULT_FEES.ebay;
  const ship = i.shippingCharged ?? 0;
  const feeBase = i.salePrice + (fees.pctOnShipping ? ship : 0);
  const feeAmt = round2(feeBase * fees.pct + fees.fixed);
  const net = round2(i.salePrice + ship - feeAmt - (i.labelCost ?? 0));
  const profit = round2(net - i.ask);
  const margin = i.salePrice > 0 ? round2(profit / i.salePrice) : null;
  const verdict = profit >= Math.max(3, i.ask) ? "buy" : profit > 0 ? "thin" : "pass";
  return { fees: feeAmt, net, profit, margin, verdict };
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** A SKU for a new product: brand prefix + MPN (toy #), with a variant suffix for chases. Unique against `taken`. */
export function suggestSku(p: { brand?: string | null; mpn?: string | null; title: string; isChase?: boolean; variant?: string | null }, taken: Set<string>): string {
  const brandCode = brandPrefix(p.brand ?? p.title);
  const core = (p.mpn ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "") ||
    p.title.toUpperCase().replace(/[^A-Z0-9 ]/g, "").split(/\s+/).filter(Boolean).slice(0, 3).map((w) => w.slice(0, 4)).join("");
  const suffix = p.isChase ? `-${variantCode(p.variant)}` : "";
  const base = `${brandCode}-${core || "ITEM"}${suffix}`.slice(0, 60);
  const upper = new Set([...taken].map((t) => t.toUpperCase()));
  if (!upper.has(base)) return base;
  for (let n = 2; ; n++) if (!upper.has(`${base}-${n}`)) return `${base}-${n}`;
}

function brandPrefix(s: string): string {
  const t = s.toLowerCase();
  if (/hot ?wheels/.test(t)) return "HW";
  if (/matchbox/.test(t)) return "MB";
  if (/\bm2\b/.test(t)) return "M2";
  if (/greenlight/.test(t)) return "GL";
  if (/johnny lightning/.test(t)) return "JL";
  if (/funko/.test(t)) return "FK";
  if (/lego/.test(t)) return "LG";
  if (/pok[eé]mon/.test(t)) return "PKM";
  const w = s.toUpperCase().replace(/[^A-Z ]/g, "").split(/\s+/).filter(Boolean);
  return (w.length > 1 ? w.slice(0, 2).map((x) => x[0]).join("") : (w[0] ?? "X").slice(0, 3)) || "X";
}

function variantCode(v?: string | null): string {
  const t = (v ?? "").toLowerCase();
  if (/super/.test(t)) return "STH";
  if (/treasure/.test(t)) return "TH";
  if (/chase/.test(t)) return "CH";
  return "VAR";
}

/** Days since a date, for stock age. */
export function daysSince(iso: string | null | undefined, now = new Date()): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.max(0, Math.floor((now.getTime() - t) / 86_400_000));
}

/* ---------- the seven details shown after every scan ---------- */

export type CoreKey = "title" | "brand" | "manufacturer" | "collection" | "series" | "year" | "mpn";

/** Shown in this order after a scan. title, brand and mpn are product columns; the rest live in products.attributes. */
export const CORE_FIELDS: { key: CoreKey; label: string; hint: string }[] = [
  { key: "title", label: "Item name", hint: "e.g. '71 Datsun 510" },
  { key: "brand", label: "Brand", hint: "e.g. Hot Wheels" },
  { key: "manufacturer", label: "Manufacturer", hint: "e.g. Mattel" },
  { key: "collection", label: "Collection", hint: "e.g. Mainline, Car Culture" },
  { key: "series", label: "Series", hint: "e.g. HW J-Imports" },
  { key: "year", label: "Year", hint: "e.g. 2024" },
  { key: "mpn", label: "MPN / toy #", hint: "e.g. HKG47" },
];

export const ATTRIBUTE_CORE_KEYS = ["manufacturer", "collection", "series", "year"] as const;

export type CoreValues = Record<CoreKey, string>;

/** The seven details of a product or lookup candidate, "" where unknown. */
export function coreValues(p: { title?: string | null; brand?: string | null; mpn?: string | null; attributes?: Record<string, string> | null }): CoreValues {
  const a = p.attributes ?? {};
  const v = (s: string | null | undefined) => (s ?? "").trim();
  return {
    title: v(p.title), brand: v(p.brand), mpn: v(p.mpn),
    manufacturer: v(a.manufacturer), collection: v(a.collection), series: v(a.series), year: v(a.year),
  };
}

/** Which of the seven are still blank, in display order. */
export function missingCore(values: CoreValues): CoreKey[] {
  return CORE_FIELDS.map((f) => f.key).filter((k) => !values[k]);
}

const MAKERS: [RegExp, string][] = [
  [/hot ?wheels|matchbox|mattel|barbie/i, "Mattel"],
  [/greenlight/i, "GreenLight Collectibles"],
  [/johnny lightning|racing champions|auto ?world|\bm2\b/i, ""], // several owners over the years: ask
  [/mini ?gt/i, "TSM Model"],
  [/funko/i, "Funko"],
  [/lego/i, "The LEGO Group"],
  [/maisto/i, "May Cheong Group"],
  [/jada/i, "Jada Toys"],
  [/majorette/i, "Majorette"],
  [/tomica|takara/i, "Takara Tomy"],
];

/** A brand's usual manufacturer, or "" when it isn't certain (the user is asked instead). */
export function manufacturerFor(brand: string | null | undefined): string {
  if (!brand?.trim()) return "";
  for (const [re, maker] of MAKERS) if (re.test(brand)) return maker;
  return "";
}

/** A year as printed (2024, '24, ©2024) → "2024", or "" when it isn't a plausible year. */
export function normalizeYear(s: string | null | undefined, now = new Date()): string {
  const m = (s ?? "").match(/(?:19|20)\d{2}/);
  if (!m) return "";
  const y = Number(m[0]);
  return y >= 1950 && y <= now.getFullYear() + 1 ? String(y) : "";
}
