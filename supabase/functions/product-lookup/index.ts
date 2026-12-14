// Turns a scanned barcode, a photo of the item, or typed words into product candidates for the inventory scanner.
// Body: { code?: string, photos?: [{ mime, data (base64) }], query?: string, account?: owner id }
// Order (docs/inventory/02-product-lookup.md): your products → your receipts and store → shared cache → UPC database
// → Claude reads the photo. Paid steps (UPC database, photo) are capped per account per day (LOOKUP_DAILY_LIMIT).
import { parseScan, displayGtin } from "../_shared/profit/barcode.ts";
import { fromUpcItemDb, guessTemplate, mergeCandidates, type Candidate } from "../_shared/profit/lookup.ts";
import { IMAGE_TYPES, photoCandidate, readPhoto, type Template } from "../_shared/identify.ts";
import { accountFor, adminClient, base64ToBytes, corsHeaders, json, publicError, userFromRequest, UserError } from "../_shared/utils.ts";

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const CACHE_DAYS = 90;

function lookupLimit(): number {
  const n = Number(Deno.env.get("LOOKUP_DAILY_LIMIT"));
  return Number.isFinite(n) && n > 0 ? n : 300;
}

type Db = ReturnType<typeof adminClient>;

interface ProductRow {
  id: string; sku: string; title: string; brand: string | null; mpn: string | null; template: string; variant: string | null;
  is_chase: boolean; condition: string | null; grade: Candidate["grade"]; attributes: Record<string, string>; image_url: string | null;
}

const PRODUCT_COLS = "id, sku, title, brand, mpn, template, variant, is_chase, condition, grade, attributes, image_url";

async function ownCandidates(db: Db, owner: string, products: ProductRow[], gtin: string | null): Promise<Candidate[]> {
  if (!products.length) return [];
  const { data: stock } = await db.from("inventory_on_hand").select("product_id, on_hand, avg_cost")
    .in("product_id", products.map((p) => p.id)).eq("user_id", owner);
  const by = new Map((stock ?? []).map((s) => [s.product_id, s]));
  return products.map((p) => {
    const s = by.get(p.id);
    const c: Candidate = {
      productId: p.id, sku: p.sku, gtin, title: p.title, brand: p.brand, mpn: p.mpn, template: p.template, variant: p.variant,
      isChase: p.is_chase, condition: p.condition, grade: p.grade, attributes: p.attributes ?? {}, imageUrl: p.image_url,
      onHand: s ? Number(s.on_hand) : 0, unitCost: s?.avg_cost != null ? Number(s.avg_cost) : null,
      sources: {}, confidence: 1,
    };
    for (const f of ["title", "brand", "mpn", "template", "variant", "sku", "gtin", "imageUrl", "condition"] as const) if (c[f]) c.sources[f] = "own";
    return c;
  });
}

/** Products whose identifiers match a GTIN or a printed/typed code. */
async function findOwn(db: Db, owner: string, gtin: string | null, text: string | null): Promise<ProductRow[]> {
  const ids = new Set<string>();
  if (gtin) {
    const { data } = await db.from("product_identifiers").select("product_id").eq("user_id", owner).eq("kind", "gtin").eq("value", gtin);
    (data ?? []).forEach((r) => ids.add(r.product_id));
  }
  if (text) {
    const t = text.trim();
    const [{ data: idRows }, { data: skuRows }] = await Promise.all([
      db.from("product_identifiers").select("product_id").eq("user_id", owner).in("kind", ["mpn", "store_sku", "cert", "custom"]).ilike("value", t),
      db.from("products").select("id").eq("user_id", owner).or(`sku.ilike.${pgLiteral(t)},mpn.ilike.${pgLiteral(t)}`),
    ]);
    (idRows ?? []).forEach((r) => ids.add(r.product_id));
    (skuRows ?? []).forEach((r) => ids.add(r.id));
  }
  if (!ids.size) return [];
  const { data } = await db.from("products").select(PRODUCT_COLS).eq("user_id", owner).is("archived_at", null).in("id", [...ids]).limit(50);
  return (data ?? []) as ProductRow[];
}

/** PostgREST filter values with commas, dots or parentheses must be double-quoted. */
function pgLiteral(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Purchases on receipts whose store SKU is this barcode (Walmart and Target often print the UPC). */
async function receiptCandidates(db: Db, owner: string, gtin: string): Promise<Candidate[]> {
  const forms = [...new Set([gtin, gtin.replace(/^0+/, ""), gtin.slice(1), gtin.slice(2)])].filter((f) => f.length >= 8);
  const { data } = await db.from("inventory_lines").select("description, woo_sku, units, landed_total, purchase_date")
    .eq("user_id", owner).in("store_sku", forms).order("purchase_date", { ascending: false }).limit(10);
  return (data ?? []).map((l) => {
    const units = Number(l.units) || 1;
    const c: Candidate = {
      gtin, title: String(l.description).slice(0, 200), sku: l.woo_sku ?? null,
      unitCost: l.landed_total != null ? Math.round((Number(l.landed_total) / units) * 10000) / 10000 : null,
      template: guessTemplate(String(l.description)), sources: { title: "receipt" }, confidence: 0.5,
    };
    if (c.sku) c.sources.sku = "receipt";
    return c;
  });
}

/** The shared cache, then UPCitemdb (paid key if UPCITEMDB_KEY is set, else its free trial endpoint). */
async function externalCandidates(db: Db, owner: string, gtin: string): Promise<{ candidates: Candidate[]; quotaHit: boolean }> {
  const { data: cached } = await db.from("barcode_cache").select("payload, fetched_at").eq("gtin", gtin).eq("provider", "upcitemdb").maybeSingle();
  if (cached && Date.now() - Date.parse(cached.fetched_at) < CACHE_DAYS * 86_400_000) {
    const list = (cached.payload as Candidate[]).map((c) => ({ ...c, sources: Object.fromEntries(Object.keys(c.sources).map((k) => [k, "cache"])) }));
    return { candidates: list as Candidate[], quotaHit: false };
  }
  const { data: ok } = await db.rpc("take_lookup_quota", { p_user: owner, p_limit: lookupLimit() });
  if (!ok) return { candidates: [], quotaHit: true };

  const key = Deno.env.get("UPCITEMDB_KEY");
  const upc = gtin.startsWith("00") ? gtin.slice(2) : gtin.slice(1);
  // Fixed host; the code is digits only (checked by parseScan), and URL encodes it anyway.
  const url = new URL(key ? "https://api.upcitemdb.com/prod/v1/lookup" : "https://api.upcitemdb.com/prod/trial/lookup");
  url.searchParams.set("upc", upc);
  const headers: Record<string, string> = { Accept: "application/json" };
  if (key) {
    headers.user_key = key;
    headers.key_type = "3scale";
  }
  let items: Record<string, unknown>[] = [];
  try {
    const res = await fetch(url.href, { headers, signal: AbortSignal.timeout(8000) });
    if (res.status === 429) return { candidates: [], quotaHit: true };
    if (res.ok) {
      const body = await res.json();
      items = Array.isArray(body?.items) ? body.items : [];
    } else if (res.status !== 404) {
      console.warn("upcitemdb", res.status);
      return { candidates: [], quotaHit: false };
    }
  } catch (e) {
    console.warn("upcitemdb", e instanceof Error ? e.message : e);
    return { candidates: [], quotaHit: false };
  }
  const list = items.map((i) => fromUpcItemDb(gtin, i)).filter((c): c is Candidate => !!c)
    .map((c) => ({ ...c, template: guessTemplate(c.title, c.brand) }));
  // Cache misses too, so the same unknown barcode doesn't cost a call every scan.
  await db.from("barcode_cache").upsert({ gtin, provider: "upcitemdb", payload: list, fetched_at: new Date().toISOString() });
  return { candidates: list, quotaHit: false };
}

/** Typed words: your own products by title, SKU or MPN. */
async function searchOwn(db: Db, owner: string, query: string): Promise<ProductRow[]> {
  const words = query.trim().split(/\s+/).filter(Boolean).slice(0, 5);
  if (!words.length) return [];
  let q = db.from("products").select(PRODUCT_COLS).eq("user_id", owner).is("archived_at", null);
  for (const w of words) {
    const lit = pgLiteral(`%${w.replace(/[%_]/g, "")}%`);
    q = q.or(`title.ilike.${lit},sku.ilike.${lit},mpn.ilike.${lit}`);
  }
  const { data } = await q.limit(20);
  return (data ?? []) as ProductRow[];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const user = await userFromRequest(req);
  if (!user) return json({ error: "Unauthorized" }, 401);

  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "Send a code, photo or query" }, 400);
    const owner = await accountFor(user, body.account, "inventory", "view");
    if (!owner) return json({ error: "You don't have access to inventory in this account" }, 403);
    const db = adminClient();

    const code = typeof body.code === "string" ? body.code.slice(0, 200) : "";
    const query = typeof body.query === "string" ? body.query.slice(0, 120) : "";
    const parsed = code ? parseScan(code) : null;
    if (parsed?.badCheckDigit) return json({ parsed, error: "That barcode didn't read cleanly. Scan it again." }, 422);
    const gtin = parsed?.gtin ?? null;

    const all: Candidate[] = [];
    let quotaHit = false;
    let note: string | null = null;
    const own = await findOwn(db, owner, gtin, parsed?.text ?? null);
    all.push(...await ownCandidates(db, owner, own, gtin));
    if (query) all.push(...await ownCandidates(db, owner, await searchOwn(db, owner, query), null));

    if (gtin && !own.length) {
      all.push(...await receiptCandidates(db, owner, gtin));
      const ext = await externalCandidates(db, owner, gtin);
      all.push(...ext.candidates);
      quotaHit ||= ext.quotaHit;
    }

    const photos = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];
    if (photos.length) {
      const decoded = photos.map((p: { mime?: unknown; data?: unknown }) => {
        if (typeof p?.mime !== "string" || !IMAGE_TYPES.has(p.mime) || typeof p?.data !== "string") throw new UserError("Use a JPEG, PNG or WebP photo.");
        const bytes = base64ToBytes(p.data);
        if (bytes.length > MAX_PHOTO_BYTES) throw new UserError("That photo is too large (5 MB at most).");
        return { mime: p.mime, bytes };
      });
      const { data: ok } = await db.rpc("take_lookup_quota", { p_user: owner, p_limit: lookupLimit() });
      if (!ok) {
        quotaHit = true;
      } else {
        const { data: templates } = await db.from("category_templates").select("key, name, fields, conditions, id_label, photo_hint").order("position");
        const read = await readPhoto(decoded, (templates ?? []) as Template[], {
          barcodeTitle: all.find((c) => !c.productId)?.title,
          candidates: all.filter((c) => c.productId).map((c) => `${c.title}${c.mpn ? ` (${c.mpn})` : ""}${c.variant ? ` – ${c.variant}` : ""}`),
        });
        const fromPhoto = photoCandidate(read, gtin);
        if (fromPhoto) {
          // A printed number we already know points straight at the product.
          if (fromPhoto.mpn) {
            const match = await findOwn(db, owner, null, fromPhoto.mpn);
            const sameVariant = match.filter((p) => !!p.is_chase === !!fromPhoto.isChase);
            all.push(...await ownCandidates(db, owner, sameVariant.length ? sameVariant : [], gtin));
          }
          all.push(fromPhoto);
        }
        if (read.notes) note = read.notes;
      }
    }

    const result = mergeCandidates(all);
    return json({
      parsed: parsed ? { ...parsed, display: gtin ? displayGtin(gtin) : null } : null,
      ...result,
      quotaHit,
      note,
    });
  } catch (e) {
    return publicError("product-lookup", e, e instanceof UserError ? 400 : 500);
  }
});
