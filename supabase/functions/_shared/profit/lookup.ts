// GENERATED from web/src/lib/lookup.ts by scripts/sync-profit-lib.mjs — edit the original, then re-run the script.
// Product identification: what each lookup source returns, and how candidates from several sources are merged.
// Shared with the product-lookup edge function (scripts/sync-profit-lib.mjs copies it). Pure; tested in
// web/tests/lookup_test.ts. Design: docs/inventory/02-product-lookup.md.

export type LookupSource = "own" | "receipt" | "store" | "cache" | "upcdb" | "claude" | "manual";

/** Most trusted first: a field from an earlier source wins over the same field from a later one. */
export const SOURCE_RANK: LookupSource[] = ["own", "store", "receipt", "cache", "upcdb", "claude", "manual"];

export interface Grade {
  grader: string;
  grade: string;
  cert: string;
}

export interface Candidate {
  /** Set when the product is already in this account's inventory. */
  productId?: string;
  gtin?: string | null;
  mpn?: string | null;
  brand?: string | null;
  title: string;
  template?: string | null;
  variant?: string | null;
  isChase?: boolean;
  chaseSignals?: string[];
  condition?: string | null;
  grade?: Grade | null;
  attributes?: Record<string, string>;
  imageUrl?: string | null;
  sku?: string | null;
  /** Your landed unit cost, when receipts or the store know it. */
  unitCost?: number | null;
  onHand?: number | null;
  /** Where each field came from, for the "Where this came from" panel. */
  sources: Partial<Record<string, LookupSource>>;
  confidence: number; // 0–1
}

export interface LookupResult {
  candidates: Candidate[];
  /** More than one product shares this barcode: the scanner shows the picker and offers a photo. */
  ambiguous: boolean;
  /** The barcode is known to stand for a case mix (several products in your inventory or the cache say so). */
  sharedBarcode: boolean;
  /** Chase signs were seen: never auto-match to the common version. */
  needsConfirm: boolean;
}

const FIELDS = ["gtin", "mpn", "brand", "title", "template", "variant", "imageUrl", "sku", "condition"] as const;

const rank = (s: LookupSource | undefined) => (s ? SOURCE_RANK.indexOf(s) : SOURCE_RANK.length);

function norm(s: string | null | undefined): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Two candidates describe the same product: same product id, same MPN (toy #), or same title when neither has an MPN. */
export function sameProduct(a: Candidate, b: Candidate): boolean {
  if (a.productId && b.productId) return a.productId === b.productId;
  if (a.mpn && b.mpn) return norm(a.mpn) === norm(b.mpn) && norm(a.variant) === norm(b.variant);
  if (a.mpn || b.mpn) return false;
  return norm(a.title) === norm(b.title) && norm(a.variant) === norm(b.variant);
}

/** Combine two descriptions of one product, field by field, keeping the more trusted source's value. */
export function mergePair(a: Candidate, b: Candidate): Candidate {
  const out: Candidate = { ...a, sources: { ...a.sources }, attributes: { ...(b.attributes ?? {}), ...(a.attributes ?? {}) } };
  for (const f of FIELDS) {
    const av = a[f];
    const bv = b[f];
    if (bv == null || bv === "") continue;
    if (av == null || av === "" || rank(b.sources[f]) < rank(a.sources[f])) {
      (out as unknown as Record<string, unknown>)[f] = bv;
      if (b.sources[f]) out.sources[f] = b.sources[f];
    }
  }
  out.productId = a.productId ?? b.productId;
  out.unitCost = a.unitCost ?? b.unitCost ?? null;
  out.onHand = a.onHand ?? b.onHand ?? null;
  out.grade = a.grade ?? b.grade ?? null;
  out.isChase = !!(a.isChase || b.isChase);
  out.chaseSignals = [...new Set([...(a.chaseSignals ?? []), ...(b.chaseSignals ?? [])])];
  out.confidence = Math.min(1, Math.max(a.confidence, b.confidence) + 0.05);
  return out;
}

/** Merge candidates from every source into one list of distinct products, best first. */
export function mergeCandidates(all: Candidate[]): LookupResult {
  const merged: Candidate[] = [];
  for (const c of all) {
    const i = merged.findIndex((m) => sameProduct(m, c));
    if (i < 0) merged.push({ ...c, sources: { ...c.sources } });
    else merged[i] = mergePair(merged[i], c);
  }
  merged.sort((x, y) =>
    Number(!!y.productId) - Number(!!x.productId) || y.confidence - x.confidence || x.title.localeCompare(y.title)
  );
  const owned = merged.filter((m) => m.productId);
  const sharedBarcode = owned.length > 1 || merged.length > 1;
  const needsConfirm = merged.some((m) => (m.chaseSignals?.length ?? 0) > 0 && !m.isChase);
  const ambiguous = merged.length > 1 || (merged.length === 1 && merged[0].confidence < 0.6);
  return { candidates: merged, ambiguous, sharedBarcode, needsConfirm };
}

/** Raw UPCitemdb item → a candidate. Fields we can't trust stay empty. */
export function fromUpcItemDb(gtin: string, item: Record<string, unknown>): Candidate | null {
  const title = typeof item.title === "string" ? item.title.trim() : "";
  if (!title) return null;
  const images = Array.isArray(item.images) ? item.images.filter((u): u is string => typeof u === "string" && u.startsWith("https://")) : [];
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : null);
  const c: Candidate = {
    gtin,
    title: title.slice(0, 200),
    brand: str(item.brand),
    mpn: str(item.model) ?? str(item.mpn),
    imageUrl: images[0] ?? null,
    attributes: {},
    sources: {},
    confidence: 0.7,
  };
  for (const f of ["gtin", "title", "brand", "mpn", "imageUrl"] as const) if (c[f]) c.sources[f] = "upcdb";
  return c;
}

/** Guess the category template from words in a title (used when an external source names the product). */
export function guessTemplate(title: string, brand?: string | null): string {
  const t = `${brand ?? ""} ${title}`.toLowerCase();
  if (/hot ?wheels|matchbox|\bm2 machines\b|greenlight|johnny lightning|mini ?gt|auto ?world|diecast|die-cast|1:64/.test(t)) return "diecast";
  if (/funko|\bpop!/.test(t)) return "funko";
  if (/\blego\b/.test(t)) return "lego";
  if (/booster|elite trainer|\betb\b|blister pack|tin\b|collection box/.test(t) && /pok[eé]mon|magic|one piece|yu-gi-oh|lorcana|topps|panini/.test(t)) return "tcg_sealed";
  if (/pok[eé]mon|magic: the gathering|\bmtg\b|one piece card|yu-gi-oh|topps|panini|psa \d|bgs|cgc/.test(t)) return "tcg_single";
  if (/\bcomic|marvel|dc comics|image comics|#\d+ cover/.test(t)) return "comic";
  return "generic";
}
