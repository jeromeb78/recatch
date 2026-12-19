// GENERATED from web/src/lib/wooImport.ts by scripts/sync-profit-lib.mjs — edit the original, then re-run the script.
// Building the master inventory from a WooCommerce store: one Woo product (or variation) → one import row with the
// seven details, then a plan that says, for each row, whether it creates a product, links to one you already have,
// or was imported before. Pure; tested in web/tests/wooImport_test.ts. Shared with the woo-catalog edge function.
// Design: docs/inventory/04-channel-sync.md, "Switching WooCommerce over".
import { parseScan } from "./barcode.ts";
import { guessTemplate } from "./lookup.ts";
import { manufacturerFor, normalizeYear, suggestSku } from "./inventory.ts";

export interface WooMeta { key?: string; value?: unknown }

export interface WooCatalogProduct {
  id: number;
  name?: string;
  sku?: string | null;
  status?: string;
  type?: string;
  price?: string | null;
  manage_stock?: boolean | string | null;
  stock_quantity?: number | null;
  global_unique_id?: string | null;
  images?: { src?: string }[];
  image?: { src?: string } | null; // variations have one image
  brands?: { name?: string }[];
  attributes?: { name?: string; option?: string; options?: string[] }[];
  meta_data?: WooMeta[];
}

export interface ImportRow {
  /** Woo product id, or "parent:variation" for a variation (same as sales_products.external_id). */
  externalId: string;
  wooSku: string | null;
  title: string;
  live: boolean;
  brand: string;
  manufacturer: string;
  collection: string;
  series: string;
  year: string;
  mpn: string;
  gtin: string | null;
  template: string;
  variant: string | null;
  isChase: boolean;
  scale: string;
  price: number | null;
  /** Woo's stock, or null when Woo doesn't track stock for it. */
  stock: number | null;
  cost: number | null;
  imageUrl: string | null;
}

const clean = (v: unknown): string => {
  if (v == null) return "";
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim();
  if (typeof v === "number") return String(v);
  return "";
};

/** The first non-empty value among these meta keys. */
export function metaValue(meta: WooMeta[] | undefined, ...keys: string[]): string {
  for (const k of keys) {
    const v = clean((meta ?? []).find((m) => m.key === k)?.value);
    if (v) return v;
  }
  return "";
}

/** A meta key that ends with this suffix (some schema plugins number their keys, e.g. product-36506-mpn). */
function metaBySuffix(meta: WooMeta[] | undefined, suffix: string): string {
  for (const m of meta ?? []) if (m.key && m.key.endsWith(suffix) && !m.key.endsWith(`${suffix}-fieldtype`)) {
    const v = clean(m.value);
    if (v) return v;
  }
  return "";
}

function attribute(p: WooCatalogProduct, name: RegExp): string {
  for (const a of p.attributes ?? []) if (a.name && name.test(a.name)) {
    const v = clean(a.option ?? a.options?.[0]);
    if (v) return v;
  }
  return "";
}

/** Treasure Hunt, Super Treasure Hunt or Chase, as the listing title says. */
export function variantFromTitle(title: string): string | null {
  if (/super treasure hunt|\$TH\b|\bSTH\b/i.test(title)) return "Super Treasure Hunt";
  if (/treasure hunt/i.test(title) || /\bTH\b/.test(title)) return "Treasure Hunt";
  if (/\bchase\b/i.test(title)) return "Chase";
  return null;
}

const MATTEL_TOY_NUMBER = /^[A-Z]{3}\d{2}$/;

/** Woo product (or variation) → an import row. `extra` carries what the caller reads elsewhere: cost, parent. */
export function mapWooProduct(
  p: WooCatalogProduct,
  extra: { cost?: number | null; parent?: WooCatalogProduct | null } = {},
): ImportRow | null {
  const parent = extra.parent ?? null;
  const meta = [...(p.meta_data ?? []), ...(parent?.meta_data ?? [])];
  const options = (p.attributes ?? []).map((a) => clean(a.option)).filter(Boolean).join(", ");
  const title = clean(parent ? [parent.name, options].filter(Boolean).join(" — ") : p.name).slice(0, 200);
  if (!title) return null;
  const wooSku = clean(p.sku) || null;

  const brand = clean(p.brands?.[0]?.name) || clean(parent?.brands?.[0]?.name) ||
    metaValue(meta, "_wc_gla_brand") || attribute(p, /^(pa_)?brand$/i) || (parent ? attribute(parent, /^(pa_)?brand$/i) : "") ||
    metaBySuffix(meta, "-brand-name");
  let mpn = metaValue(meta, "_wc_gla_mpn", "wc_gla_mpn", "yoast_wpseo_mpn") || metaBySuffix(meta, "-mpn");
  // Mattel SKUs at most resellers are the toy number itself (e.g. JJM13).
  if (!mpn && wooSku && MATTEL_TOY_NUMBER.test(wooSku.toUpperCase()) && manufacturerFor(brand) === "Mattel") mpn = wooSku.toUpperCase();

  let gtin: string | null = null;
  for (const raw of [clean(p.global_unique_id), metaValue(meta, "_global_unique_id", "_wc_gla_gtin", "_alg_ean", "_jtc_gtin")]) {
    const g = raw ? parseScan(raw.replace(/\D/g, "")).gtin : null;
    if (g) { gtin = g; break; }
  }

  const ctype = metaValue(meta, "_jtc_collectible_type", "_jtc_schema_collectible_type");
  const variant = variantFromTitle(title);
  const chaseMeta = /^(yes|true|1)$/i.test(metaValue(meta, "_jtc_chase_variant", "_jtc_schema_chase_variant"));
  const managed = p.manage_stock === true || p.manage_stock === "parent" || p.manage_stock === "yes";
  const stock = managed && typeof p.stock_quantity === "number" && Number.isFinite(p.stock_quantity) ? p.stock_quantity : null;
  const price = Number(p.price);
  const img = p.images?.find((i) => i.src?.startsWith("https://"))?.src ?? (p.image?.src?.startsWith("https://") ? p.image.src : null) ??
    parent?.images?.find((i) => i.src?.startsWith("https://"))?.src ?? null;

  return {
    externalId: parent ? `${parent.id}:${p.id}` : String(p.id),
    wooSku,
    title,
    live: (p.status ?? parent?.status ?? "publish") === "publish",
    brand: brand.slice(0, 80),
    manufacturer: (metaValue(meta, "_jtc_schema_manufacturer", "_manufacturer") || manufacturerFor(brand)).slice(0, 120),
    collection: metaValue(meta, "_jtc_schema_product_line", "_jtc_product_line", "_jtc_schema_collection").slice(0, 120),
    series: metaValue(meta, "_jtc_schema_series").slice(0, 120),
    year: normalizeYear(metaValue(meta, "_jtc_schema_release_year", "_jtc_release_year")),
    mpn: mpn.slice(0, 80),
    gtin,
    template: /die-?cast/i.test(ctype) ? "diecast" : guessTemplate(title, brand),
    variant,
    isChase: chaseMeta || variant !== null,
    scale: metaValue(meta, "_jtc_scale", "_jtc_schema_scale").slice(0, 40),
    price: Number.isFinite(price) && price > 0 ? Math.round(price * 100) / 100 : null,
    stock,
    cost: extra.cost ?? null,
    imageUrl: img,
  };
}

export type PlanKind = "new" | "link" | "imported";
export type ImportFlag = "no_sku" | "dup_sku" | "untracked" | "negative";

export interface PlannedRow extends ImportRow {
  plan: PlanKind;
  /** The SKU the product will have here. */
  sku: string;
  productId?: string;
  flags: ImportFlag[];
  /** Opening stock to record (never below 0); null when Woo doesn't track it. */
  opening: number | null;
}

export const FLAG_TEXT: Record<ImportFlag, string> = {
  no_sku: "No SKU in Woo: one was made up",
  dup_sku: "Woo uses this SKU on more than one product",
  untracked: "Woo doesn't track stock for this one: count it",
  negative: "Woo shows less than 0: starting at 0",
};

function uniqueSku(base: string, taken: Set<string>): string {
  if (!taken.has(base.toUpperCase())) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`.toUpperCase())) return `${base}-${n}`;
}

/**
 * Decide what happens to each row. A product you already have (same SKU) is linked, never duplicated; a row whose
 * Woo id was linked before is left alone. SKUs Woo lacks, or uses twice, get a unique one here.
 */
export function planImport(rows: ImportRow[], existing: { id: string; sku: string }[], linked: Set<string>): PlannedRow[] {
  const bySku = new Map(existing.map((e) => [e.sku.toUpperCase(), e.id]));
  const taken = new Set(bySku.keys());
  const uses = new Map<string, number>();
  for (const r of rows) if (r.wooSku) uses.set(r.wooSku.toUpperCase(), (uses.get(r.wooSku.toUpperCase()) ?? 0) + 1);

  return rows.map((r) => {
    const flags: ImportFlag[] = [];
    if (r.stock === null) flags.push("untracked");
    else if (r.stock < 0) flags.push("negative");
    const opening = r.stock === null ? null : Math.max(0, r.stock);
    const up = r.wooSku?.toUpperCase() ?? "";
    const dup = !!r.wooSku && (uses.get(up) ?? 0) > 1;
    if (!r.wooSku) flags.push("no_sku");
    if (dup) flags.push("dup_sku");

    if (linked.has(r.externalId)) return { ...r, plan: "imported", sku: r.wooSku ?? "", flags, opening };
    if (r.wooSku && !dup && bySku.has(up)) return { ...r, plan: "link", sku: r.wooSku, productId: bySku.get(up), flags, opening };

    const sku = r.wooSku
      ? uniqueSku(r.wooSku.slice(0, 96), taken)
      : suggestSku({ brand: r.brand, mpn: r.mpn, title: r.title, isChase: r.isChase, variant: r.variant }, taken);
    taken.add(sku.toUpperCase());
    return { ...r, plan: "new", sku, flags, opening };
  });
}
