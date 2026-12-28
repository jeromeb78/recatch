// Requests to a WooCommerce store's REST API (wc/v3), shared by sales-sync, woo-catalog and channel-sync. Every hop must resolve to
// a public address, so a store URL can't be used to reach private networks.
import { assertPublicHost, isPublicHost, wooAuthHeader } from "./woo.ts";

/** A problem with the store itself (address, keys, its answer). Its message is written for the user. */
export class StoreError extends Error {
  /**
   * auth: the keys or permissions are wrong, nothing else will work either · unanswered: a write may or may not have
   * happened · otherwise the store's own error code.
   */
  constructor(message: string, readonly code: string | null = null, readonly detail: string | null = null) {
    super(message);
  }
}

/** Text without its HTML tags. No "<" can be left over, whatever the input. */
export const plainText = (html: string) => html.split("<").map((part, i) => (i ? part.slice(part.indexOf(">") + 1) : part)).join("").trim();

/** GET from the store, following at most 3 redirects and only to public https hosts. */
export function wooGet(base: string, path: string, key: string, secret: string, params: Record<string, string> = {}) {
  return wooRequest("GET", base, path, key, secret, params);
}

/**
 * POST a JSON body to the store (a write: needs a Read/Write key). Redirects aren't followed: a store that redirects its
 * API would turn a POST into a GET, so the address has to be the final one.
 */
export function wooSend(base: string, path: string, key: string, secret: string, body: unknown) {
  return wooRequest("POST", base, path, key, secret, {}, body);
}

async function wooRequest(method: "GET" | "POST", base: string, path: string, key: string, secret: string, params: Record<string, string>, payload?: unknown) {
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
        method,
        headers: {
          Authorization: wooAuthHeader(key, secret), Accept: "application/json", "User-Agent": "ReceiptCatcher/1.0",
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        },
        body: method === "POST" ? JSON.stringify(payload ?? {}) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(method === "POST" ? 55000 : 25000),
      });
    } catch {
      throw new StoreError("Couldn't reach the store. Check the address and that the site is online.", "unanswered");
    }
    if (res.status >= 300 && res.status < 400) {
      if (method !== "GET") throw new StoreError("The store redirected the update. Check the store address in Sales.");
      const next = new URL(res.headers.get("location") ?? "", url);
      if (next.protocol !== "https:" || !isPublicHost(next.hostname)) throw new StoreError("The store redirected somewhere unexpected");
      url = next;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new StoreError(method === "GET"
        ? "The store didn't accept those keys. Create a Read key under WooCommerce → Settings → Advanced → REST API."
        : "These keys can't change products. Create a Read/Write key under WooCommerce → Settings → Advanced → REST API.", "auth");
    }
    if (res.status === 404) throw new StoreError("No WooCommerce found at that address. Use your store's home page address.");
    if (!res.ok) {
      const said = await res.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
      throw new StoreError(`The store answered with an error (${res.status})`,
        res.status >= 500 ? "unanswered" : typeof said?.code === "string" ? said.code : null,
        typeof said?.message === "string" ? plainText(said.message).slice(0, 200) : null);
    }
    const body = await res.json().catch(() => null);
    if (body === null) throw new StoreError("The store didn't send WooCommerce data. Check the address.", "unanswered");
    return { body, totalPages: Number(res.headers.get("x-wp-totalpages")) || 1 };
  }
  throw new StoreError("The store redirected too many times");
}
