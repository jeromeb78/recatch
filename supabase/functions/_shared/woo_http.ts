// GET requests to a WooCommerce store's REST API (wc/v3), shared by sales-sync and woo-catalog. Every hop must resolve to
// a public address, so a store URL can't be used to reach private networks.
import { assertPublicHost, isPublicHost, wooAuthHeader } from "./woo.ts";

/** A problem with the store itself (address, keys, its answer). Its message is written for the user. */
export class StoreError extends Error {}

/** GET from the store, following at most 3 redirects and only to public https hosts. */
export async function wooGet(base: string, path: string, key: string, secret: string, params: Record<string, string> = {}) {
  let url = new URL(`${base}/wp-json/wc/v3/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let hop = 0; hop < 4; hop++) {
    // Checked on every hop: the resolved addresses must be public, not just the name.
    try {
      await assertPublicHost(url.hostname);
    } catch (e) {
      throw new StoreError((e as Error).message);
    }
    let res: Response;
    try {
      // url is a URL object whose host was checked just above (every resolved address public).
      res = await fetch(url.href, {
        headers: { Authorization: wooAuthHeader(key, secret), Accept: "application/json", "User-Agent": "ReceiptCatcher/1.0" },
        redirect: "manual",
        signal: AbortSignal.timeout(25000),
      });
    } catch {
      throw new StoreError("Couldn't reach the store. Check the address and that the site is online.");
    }
    if (res.status >= 300 && res.status < 400) {
      const next = new URL(res.headers.get("location") ?? "", url);
      if (next.protocol !== "https:" || !isPublicHost(next.hostname)) throw new StoreError("The store redirected somewhere unexpected");
      url = next;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new StoreError("The store didn't accept those keys. Create a Read key under WooCommerce → Settings → Advanced → REST API.");
    }
    if (res.status === 404) throw new StoreError("No WooCommerce found at that address. Use your store's home page address.");
    if (!res.ok) throw new StoreError(`The store answered with an error (${res.status})`);
    const body = await res.json().catch(() => null);
    if (body === null) throw new StoreError("The store didn't send WooCommerce data. Check the address.");
    return { body, totalPages: Number(res.headers.get("x-wp-totalpages")) || 1 };
  }
  throw new StoreError("The store redirected too many times");
}
