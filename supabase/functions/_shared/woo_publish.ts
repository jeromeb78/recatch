// Product → WooCommerce product (wc/v3). Pure; used by channel-publish.
import type { Detail } from "./profit/listing.ts";

export interface WooListing {
  title: string; html: string; sku: string; price: number; quantity: number; gtin: string | null; image: string | null;
  details: Detail[]; live: boolean;
}

export function wooCreateBody(l: WooListing) {
  return {
    name: l.title, type: "simple", status: l.live ? "publish" : "draft", sku: l.sku, regular_price: l.price.toFixed(2), description: l.html,
    manage_stock: true, stock_quantity: l.quantity,
    ...(l.gtin ? { global_unique_id: l.gtin } : {}),
    ...(l.image ? { images: [{ src: l.image, alt: l.title }] } : {}),
    attributes: l.details.map((d) => ({ name: d.name, options: [d.value], visible: true })),
  };
}

export interface WooFound { id: number; sku?: string | null; type?: string; parent_id?: number; status?: string }

/** The store products with exactly this SKU, as listing ids. A variation belongs to its parent. */
export function wooMatches(found: WooFound[], sku: string): { external_id: string; live: boolean }[] {
  return found.filter((p) => p.sku?.trim().toUpperCase() === sku.trim().toUpperCase())
    .map((p) => ({ external_id: p.type === "variation" && p.parent_id ? `${p.parent_id}:${p.id}` : String(p.id), live: p.status === "publish" }));
}

/** What to retry without when the store refuses a new product, from Woo's error code. */
export function wooRetryWithout(code: string | null): "gtin" | "image" | null {
  if (/global_unique_id/.test(code ?? "")) return "gtin";
  if (/image/.test(code ?? "")) return "image";
  return null;
}
