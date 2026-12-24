// Pure helpers for pushing stock to WooCommerce and turning its orders into stock movements (channel-sync).

export interface WooStockOrder {
  id: number;
  number?: string;
  status: string;
  date_created_gmt?: string | null;
  line_items?: { product_id?: number; variation_id?: number; quantity?: number }[];
}

export interface OrderStockRow {
  order_id: string;
  order_number: string | null;
  external_id: string;
  quantity: number;
  state: "sold" | "void";
  at: string;
}

// Woo lowers its own stock when an order is paid or put on hold, and puts it back when the order is cancelled or fails.
const SOLD = new Set(["processing", "completed", "on-hold"]);
const VOID = new Set(["cancelled", "failed", "trash"]);

/** The listing id a line belongs to: the product id, or "parent:variation" (as channel_listings.external_id). */
export function lineExternalId(l: { product_id?: number; variation_id?: number }): string | null {
  if (!l.product_id) return null;
  return l.variation_id ? `${l.product_id}:${l.variation_id}` : String(l.product_id);
}

/**
 * Stock rows for one order, one per listing (lines for the same listing are added up). Refunded orders keep their sale:
 * whether the item came back is for the seller to record. Other statuses (pending, drafts, shipping-plugin statuses
 * without a payment) change nothing.
 */
export function orderStockRows(o: WooStockOrder): OrderStockRow[] {
  const state = SOLD.has(o.status) || /^(shipped|delivered|wc-shipped|wc-delivered|awaiting-pickup)$/.test(o.status)
    ? "sold" : VOID.has(o.status) ? "void" : null;
  const at = o.date_created_gmt ? `${o.date_created_gmt.replace(/Z$/, "")}Z` : null;
  if (!state || !at || Number.isNaN(Date.parse(at))) return [];
  const qty = new Map<string, number>();
  for (const l of o.line_items ?? []) {
    const ext = lineExternalId(l);
    const q = Math.abs(Number(l.quantity) || 0);
    if (ext && q > 0) qty.set(ext, (qty.get(ext) ?? 0) + q);
  }
  return [...qty].map(([external_id, quantity]) => ({
    order_id: String(o.id), order_number: o.number ? String(o.number) : null, external_id, quantity, state, at,
  }));
}

export type QtyRule = { mode?: string; qty?: number; pct?: number; keep?: number };

/**
 * What a listing shows for this much stock on hand. all: everything · fixed: at most qty · percent: that share (rounded
 * down, at least 1 while any is on hand) · reserve: everything but keep (held back for shows or another channel).
 */
export function publishedQty(onHand: number, rule: QtyRule | null | undefined): number {
  const have = Math.max(0, Math.floor(Number(onHand) || 0));
  const r = rule ?? {};
  switch (r.mode) {
    case "fixed":
      return Math.min(have, Math.max(0, Math.floor(Number(r.qty) || 0)));
    case "percent": {
      const pct = Math.min(100, Math.max(0, Number(r.pct) || 0));
      return have === 0 || pct === 0 ? 0 : Math.max(1, Math.floor((have * pct) / 100));
    }
    case "reserve":
      return Math.max(0, have - Math.max(0, Math.floor(Number(r.keep) || 0)));
    default:
      return have;
  }
}

export interface PushItem { listing: string; external_id: string; quantity: number }
export interface PushBatch { path: string; items: (PushItem & { wooId: number })[] }

/** Groups updates by the batch endpoint they go to (products, or one parent's variations), at most 100 per call. */
export function pushBatches(items: PushItem[], size = 100): PushBatch[] {
  const groups = new Map<string, (PushItem & { wooId: number })[]>();
  for (const it of items) {
    const m = it.external_id.match(/^(\d+)(?::(\d+))?$/);
    if (!m) continue;
    const path = m[2] ? `products/${m[1]}/variations/batch` : "products/batch";
    const list = groups.get(path) ?? [];
    list.push({ ...it, wooId: Number(m[2] ?? m[1]) });
    groups.set(path, list);
  }
  const out: PushBatch[] = [];
  for (const [path, list] of groups) {
    for (let i = 0; i < list.length; i += size) out.push({ path, items: list.slice(i, i + size) });
  }
  return out;
}

/** The request body for a batch: turns on stock tracking and sets the number. */
export function batchBody(b: PushBatch) {
  return { update: b.items.map((it) => ({ id: it.wooId, manage_stock: true, stock_quantity: it.quantity })) };
}

/**
 * Per item: null when the store took the update, else its error. Woo answers 200 even when single items fail, with
 * { id, error: { message } } in their place; an item missing from the answer counts as failed.
 */
export function batchResults(b: PushBatch, body: unknown): Map<string, string | null> {
  const got = new Map<number, { error?: { message?: string; code?: string } } & Record<string, unknown>>();
  const list = (body as { update?: unknown })?.update;
  if (Array.isArray(list)) {
    for (const r of list) {
      const id = Number((r as { id?: unknown })?.id);
      if (id) got.set(id, r as { error?: { message?: string } });
    }
  }
  const out = new Map<string, string | null>();
  for (const it of b.items) {
    const r = got.get(it.wooId);
    if (!r) out.set(it.listing, "The store didn't confirm this update");
    else if (r.error) out.set(it.listing, String(r.error.message || r.error.code || "Refused by the store").slice(0, 300));
    else out.set(it.listing, null);
  }
  return out;
}

/** The store's stock for a product or variation: a whole number, or null when the store doesn't track it. */
export function storeStock(p: { manage_stock?: boolean | string | null; stock_quantity?: number | null }): number | null {
  // A variation can say "parent": the parent product tracks stock for it, so its own number isn't the item's.
  if (p.manage_stock !== true || p.stock_quantity == null) return null;
  const n = Number(p.stock_quantity);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : null;
}
