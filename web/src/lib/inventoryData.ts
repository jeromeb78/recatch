// Reads and writes for the inventory pages and scanner.
import { supabase } from "./supabase";
import { accountId } from "./account";
import { nudgeChannelSync } from "./channelSync";
import type { Candidate, LookupResult } from "./lookup";
import type { ParsedCode } from "./barcode";

export interface Product {
  id: string;
  user_id: string;
  sku: string;
  title: string;
  template: string;
  brand: string | null;
  mpn: string | null;
  variant: string | null;
  is_chase: boolean;
  condition: string | null;
  condition_note: string | null;
  grade: { grader: string; grade: string; cert: string } | null;
  attributes: Record<string, string>;
  image_url: string | null;
  cost_override: number | null;
  list_price: number | null;
  description: string | null;
  archived_at: string | null;
  created_at: string;
}

export interface Stock {
  product_id: string;
  on_hand: number;
  avg_cost: number | null;
  first_received_at: string | null;
  last_counted_at: string | null;
  last_movement_at: string | null;
}

export interface Template {
  key: string;
  name: string;
  fields: { key: string; label: string }[];
  conditions: string[];
  id_label: string | null;
}

export interface Location { id: string; name: string; code: string | null }

export interface Identifier { id: string; product_id: string; kind: string; value: string }

export interface Movement {
  id: string;
  product_id: string;
  location_id: string | null;
  kind: string;
  quantity: number;
  counted: number | null;
  unit_cost: number | null;
  note: string | null;
  acquisition_id: string | null;
  line_item_id: string | null;
  occurred_at: string;
}

export interface Acquisition {
  id: string;
  kind: string;
  source: string | null;
  total_cost: number;
  allocation: "equal" | "by_value" | "manual";
  acquired_on: string;
}

export interface LookupResponse extends LookupResult {
  parsed: (ParsedCode & { display: string | null }) | null;
  quotaHit?: boolean;
  note?: string | null;
  error?: string;
}

const PRODUCT_COLS = "id, user_id, sku, title, template, brand, mpn, variant, is_chase, condition, condition_note, grade, attributes, image_url, cost_override, list_price, description, archived_at, created_at";

const num = (v: unknown) => (v == null ? null : Number(v));

export async function loadTemplates(): Promise<Template[]> {
  const { data } = await supabase.from("category_templates").select("key, name, fields, conditions, id_label").order("position");
  return (data ?? []) as Template[];
}

export async function loadLocations(): Promise<Location[]> {
  const { data } = await supabase.from("locations").select("id, name, code").eq("user_id", accountId()).order("name");
  return (data ?? []) as Location[];
}

export async function addLocation(name: string): Promise<Location> {
  const { data, error } = await supabase.from("locations").insert({ user_id: accountId(), name: name.trim() }).select("id, name, code").single();
  if (error) throw new Error(error.code === "23505" ? "There's already a location with that name." : error.message);
  return data as Location;
}

export async function loadProducts(): Promise<{ products: Product[]; stock: Map<string, Stock> }> {
  const [{ data: p, error }, { data: s }] = await Promise.all([
    supabase.from("products").select(PRODUCT_COLS).eq("user_id", accountId()).is("archived_at", null).order("created_at", { ascending: false }).limit(5000),
    supabase.from("inventory_on_hand").select("product_id, on_hand, avg_cost, first_received_at, last_counted_at, last_movement_at").eq("user_id", accountId()).limit(5000),
  ]);
  if (error) throw new Error(error.message);
  const stock = new Map<string, Stock>((s ?? []).map((r) => [r.product_id, { ...r, on_hand: Number(r.on_hand), avg_cost: num(r.avg_cost) } as Stock]));
  return { products: (p ?? []) as Product[], stock };
}

export async function loadProduct(id: string) {
  const [{ data: product }, { data: ids }, { data: moves }, { data: stock }, { data: byLoc }] = await Promise.all([
    supabase.from("products").select(PRODUCT_COLS).eq("id", id).maybeSingle(),
    supabase.from("product_identifiers").select("id, product_id, kind, value").eq("product_id", id),
    supabase.from("stock_movements").select("id, product_id, location_id, kind, quantity, counted, unit_cost, note, acquisition_id, line_item_id, occurred_at")
      .eq("product_id", id).order("occurred_at", { ascending: false }).limit(200),
    supabase.from("inventory_on_hand").select("product_id, on_hand, avg_cost, first_received_at, last_counted_at, last_movement_at").eq("product_id", id).maybeSingle(),
    supabase.from("inventory_by_location").select("location_id, on_hand").eq("product_id", id),
  ]);
  return {
    product: product as Product | null,
    identifiers: (ids ?? []) as Identifier[],
    movements: (moves ?? []).map((m) => ({ ...m, quantity: Number(m.quantity), counted: num(m.counted), unit_cost: num(m.unit_cost) })) as Movement[],
    stock: stock ? ({ ...stock, on_hand: Number(stock.on_hand), avg_cost: num(stock.avg_cost) } as Stock) : null,
    byLocation: (byLoc ?? []).map((r) => ({ location_id: r.location_id as string | null, on_hand: Number(r.on_hand) })),
  };
}

export async function lookup(body: { code?: string; query?: string; photos?: { mime: string; data: string }[] }): Promise<LookupResponse> {
  const { data, error } = await supabase.functions.invoke("product-lookup", { body: { ...body, account: accountId() } });
  if (error) {
    // The function answers 4xx with { error }: show its message.
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === "function") {
      try {
        const b = await ctx.json();
        if (b?.error) return { candidates: [], ambiguous: false, sharedBarcode: false, needsConfirm: false, parsed: b.parsed ?? null, error: b.error };
      } catch { /* fall through */ }
    }
    throw new Error(error.message);
  }
  return data as LookupResponse;
}

export async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export interface NewProduct {
  sku: string;
  title: string;
  template: string;
  brand?: string | null;
  mpn?: string | null;
  variant?: string | null;
  is_chase?: boolean;
  condition?: string | null;
  grade?: Candidate["grade"];
  attributes?: Record<string, string>;
  image_url?: string | null;
  list_price?: number | null;
  gtin?: string | null;
}

/** Creates a product and its identifiers (barcode, printed number, slab cert). */
export async function createProduct(p: NewProduct): Promise<Product> {
  const { gtin, ...fields } = p;
  const { data, error } = await supabase.from("products").insert({
    ...fields,
    user_id: accountId(),
    image_url: fields.image_url?.startsWith("https://") ? fields.image_url : null,
    attributes: fields.attributes ?? {},
  }).select(PRODUCT_COLS).single();
  if (error) throw new Error(error.code === "23505" ? `SKU ${p.sku} is already used by another product.` : error.message);
  await addIdentifiers(data.id, [
    gtin ? { kind: "gtin", value: gtin } : null,
    p.mpn ? { kind: "mpn", value: p.mpn } : null,
    p.grade?.cert ? { kind: "cert", value: p.grade.cert } : null,
  ]);
  return data as Product;
}

export async function addIdentifiers(productId: string, ids: ({ kind: string; value: string } | null)[]) {
  const rows = ids.filter((x): x is { kind: string; value: string } => !!x && !!x.value.trim())
    .map((x) => ({ user_id: accountId(), product_id: productId, kind: x.kind, value: x.value.trim() }));
  if (!rows.length) return;
  const { error } = await supabase.from("product_identifiers").upsert(rows, { onConflict: "product_id,kind,value", ignoreDuplicates: true });
  if (error) throw new Error(error.message);
}

export async function updateProduct(id: string, patch: Partial<Product>) {
  const { error } = await supabase.from("products").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) throw new Error(error.code === "23505" ? "That SKU is already used by another product." : error.message);
}

export async function createAcquisition(a: Omit<Acquisition, "id">): Promise<Acquisition> {
  const { data, error } = await supabase.from("acquisitions").insert({ ...a, user_id: accountId() })
    .select("id, kind, source, total_cost, allocation, acquired_on").single();
  if (error) throw new Error(error.message);
  return { ...data, total_cost: Number(data.total_cost) } as Acquisition;
}

export async function loadAcquisitions(): Promise<Acquisition[]> {
  const { data } = await supabase.from("acquisitions").select("id, kind, source, total_cost, allocation, acquired_on")
    .eq("user_id", accountId()).neq("kind", "receipt").order("acquired_on", { ascending: false }).limit(20);
  return (data ?? []).map((a) => ({ ...a, total_cost: Number(a.total_cost) })) as Acquisition[];
}

/** Posts one movement straight away (product page). The scanner uses the offline queue instead. */
export async function recordMovement(m: { product_id: string; kind: string; quantity: number; counted?: number | null; unit_cost?: number | null; location_id?: string | null; note?: string | null; line_item_id?: string | null }) {
  const { error } = await supabase.from("stock_movements").insert({
    ...m, user_id: accountId(), client_id: crypto.randomUUID(), counted: m.counted ?? null, location_id: m.location_id ?? null,
  });
  if (error) throw new Error(error.message);
  nudgeChannelSync();
}

/** Sold units of a SKU in the last 90 days and the average price, from sales already synced (for buy check). */
export async function recentSales(sku: string | null | undefined): Promise<{ units: number; avgPrice: number | null }> {
  if (!sku) return { units: 0, avgPrice: null };
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const { data } = await supabase.from("sales_lines").select("quantity, total, sales_orders!inner(order_date, status)")
    .eq("user_id", accountId()).ilike("sku", sku).gte("sales_orders.order_date", since).eq("sales_orders.status", "paid").limit(500);
  let units = 0;
  let total = 0;
  for (const l of data ?? []) {
    units += Number(l.quantity) || 0;
    total += Number(l.total) || 0;
  }
  return { units, avgPrice: units > 0 ? Math.round((total / units) * 100) / 100 : null };
}

/** Receipt lines that bought this product, newest first: receive straight from a receipt with its landed cost. */
export async function receiptLinesForSku(sku: string): Promise<{ id: string; description: string; units: number; unit_cost: number | null; purchase_date: string | null; merchant: string | null }[]> {
  const { data } = await supabase.from("inventory_lines").select("id, description, units, landed_total, purchase_date, merchant")
    .eq("user_id", accountId()).ilike("woo_sku", sku).order("purchase_date", { ascending: false }).limit(10);
  return (data ?? []).map((l) => ({
    id: l.id, description: l.description, units: Number(l.units), merchant: l.merchant, purchase_date: l.purchase_date,
    unit_cost: l.landed_total != null && Number(l.units) > 0 ? Math.round((Number(l.landed_total) / Number(l.units)) * 10000) / 10000 : null,
  }));
}
