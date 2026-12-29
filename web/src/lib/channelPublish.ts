// Calls the channel-publish function and reads which products are in which store.
import { supabase } from "./supabase";
import { accountId } from "./account";

export interface PublishStore { id: string; kind: "woocommerce" | "shopify"; name: string; store_url: string; stock_sync: "off" | "on" | "paused" }
export interface PublishResult { product: string; result: "created" | "linked" | "updated" | "unchanged" | "error"; message: string | null }
export type UpdatePart = "price" | "text";

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("channel-publish", { body: { ...body, account: accountId() } });
  if (error) {
    const msg = await (error as { context?: Response }).context?.json?.().then((b: { error?: string }) => b.error).catch(() => null);
    throw new Error(msg || error.message);
  }
  return data as T;
}

export const loadPublishStores = () => call<{ stores: PublishStore[] }>({ action: "targets" }).then((r) => r.stores);

/** Sends products a few at a time so progress shows. Stops when the store's keys don't work; `onResults` has what was done. */
export async function publishProducts(
  o: { channel: string; products: string[]; live: boolean; update: UpdatePart[] },
  onResults: (r: PublishResult[]) => void,
): Promise<void> {
  for (let i = 0; i < o.products.length; i += 5) {
    const r = await call<{ results: PublishResult[]; stopped?: string }>({ action: "publish", ...o, products: o.products.slice(i, i + 5) });
    onResults(r.results);
    if (r.stopped) throw new Error(r.stopped);
  }
}

/** product id → its status in this store. */
export async function loadListings(channel: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from("channel_listings").select("product_id, status").eq("user_id", accountId()).eq("channel_id", channel)
      .order("id").range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const l of data ?? []) out.set(l.product_id, l.status);
    if ((data ?? []).length < 1000) return out;
  }
}

/** product id → barcode, for the eBay file. */
export async function loadGtins(products: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < products.length; i += 100) {
    const { data, error } = await supabase.from("product_identifiers").select("product_id, value").eq("user_id", accountId()).eq("kind", "gtin").in("product_id", products.slice(i, i + 100));
    if (error) throw new Error(error.message);
    for (const r of data ?? []) out.set(r.product_id, r.value);
  }
  return out;
}
