# Module 2: Product identification (barcode → UPC, MPN, name)

[← Overview](README.md)

## Scope

Given a scanned code (or a photo, or typed words), return a **product candidate list** with: GTIN/UPC, MPN, brand,
title, category, image, attributes (scale, series, year, color), and where each field came from with a confidence.
If one candidate is clearly right, it is used; otherwise the scanner shows the picker (module 1).

## Resolver chain

Stops at the first step that returns a confident single match; otherwise merges candidates.

| Step | Source | Cost | Notes |
|---|---|---|---|
| 1 | **Your products** (`product_identifiers`) | free | Exact GTIN / store SKU / your SKU. Most re-scans end here. |
| 2 | **Your receipts and store** | free | `line_items.store_sku` (Walmart/Target item numbers, Amazon ASINs), `sales_products` (Woo SKU, GTIN meta). Gives a name and your cost even for a product never scanned. |
| 3 | **Shared barcode cache** (`barcode_cache`) | free | Results of past external lookups from any account. Product facts only, never who scanned them. TTL 90 days. |
| 4 | **UPC database API** | paid per call | One configured provider (e.g. UPCitemdb, Barcode Lookup, Go-UPC, EAN-Search). Returns title, brand, MPN/model, images. Behind a per-account daily cap. |
| 5 | **Marketplace catalogs** | free with dev account | eBay Browse API search by GTIN (titles, item specifics incl. MPN, category); Amazon SP-API Catalog Items by UPC/EAN (brand, model/part number) once an Amazon seller account is connected. |
| 6 | **Claude photo read** | Claude call | Photo of the package: brand, product name, MPN / toy number, series, year, scale, condition notes. Uses structured output like the receipt extractor. Also picks among candidates from steps 1–5. |
| 6b | **Grader cert lookup** | free / per grader | For slabs: cert # → card, set, grade, where the grader offers a public lookup. |
| 6c | **Shared collectibles catalog** | free | Facts contributed by opted-in resellers (P6). Strongest source for assortment UPCs and variants. |
| 7 | **Manual** | — | Type a name; the product is created and the barcode linked to it for next time. |

Provider choice, pricing and rate limits must be checked against each provider's current terms before P1; the
adapter interface (`UpcProvider.lookup(gtin) → Candidate[]`) keeps them swappable.

## One barcode, many products

Retail UPCs are not always one-to-one with what you sell:

- **Assortment UPCs:** some die-cast lines print one UPC for a whole case mix, so every casting scans the same. The MPN /
  toy number on the card is what tells them apart.
- **Re-used UPCs** across years or colors.
- **Multi-packs** with their own UPC containing several products.

So `product_identifiers` is **not unique** on GTIN. A GTIN with more than one product is marked `ambiguous`, and the
resolver returns all of them plus a photo option. Claude's photo read is asked specifically for the distinguishing
number (toy number / MPN / collector number) printed on the package, and that number is stored as an `mpn` identifier so
the next scan + photo resolves instantly. For items you handle often, module 1 can print your own SKU label to scan
instead.

## Template-driven photo read

The Claude photo prompt and output schema come from the item's **category template**
([collectibles](00-collectibles.md#category-templates)). A die-cast read asks for the toy #, series and series #,
year and color, plus chase signs. A card read asks for set, card #, parallel and language. A slab read asks for grader,
grade and cert #. A photo of the back of a die-cast card, where the toy # is printed, is supported, as are several
photos of one item.

The **chase / variant guard**: the photo read returns `chase_signals[]`, such as a Treasure Hunt flame logo, Real
Riders or a chase sticker. Any signal stops automatic matching to the common version and asks for a confirm.

## Candidate shape

```ts
interface ProductCandidate {
  productId?: string;            // set when it's already in your inventory
  gtin?: string;                 // GTIN-14
  upc?: string;                  // 12-digit form for display
  mpn?: string;
  brand?: string;
  title: string;
  category?: string;
  imageUrls: string[];
  attributes: Record<string, string>;   // per category template: casting, series #, set, card #, box #…
  template?: string;             // 'diecast' | 'tcg_single' | 'tcg_sealed' | 'funko' | 'lego' | 'comic' | …
  variant?: string;              // 'Treasure Hunt', 'Holo', 'Chase', 'Error: no tampo'…
  chaseSignals?: string[];
  grade?: { grader: string; grade: string; cert: string };
  sources: { field: string; source: 'own' | 'receipt' | 'store' | 'cache' | 'upcdb' | 'ebay' | 'amazon' | 'claude' | 'manual'; confidence: number }[];
  yourCost?: { unit: number; from: string };   // via costs.ts
  onHand?: number;
}
```

## Server

- Edge function `product-lookup` (JWT, `inventory` view): `POST { code?, photo?, query? } → { candidates, ambiguous }`.
- `_shared/lookup/` with one file per provider and a pure `merge.ts` that unions candidates, picks the best value per
  field by source priority (own > store > amazon/ebay > upcdb > claude > manual) and computes confidence. Unit-tested
  with recorded responses.
- API keys for providers are app secrets (one account for the whole app), so lookups are metered per user with the same
  quota pattern as `capture_log` (`LOOKUP_DAILY_LIMIT`).
- Images: external image URLs are fetched once, re-checked (content type, size ≤ 5 MB, public IP like the Woo fetches),
  and stored in a `product-images` bucket so listings don't hotlink.

## Table

```sql
create table public.barcode_cache (       -- shared across accounts, service role writes only
  gtin        text not null,
  provider    text not null,
  payload     jsonb not null,             -- normalized ProductCandidate[]
  fetched_at  timestamptz not null default now(),
  primary key (gtin, provider)
);
```

## Screen: product match review

Shown when confidence is below threshold, or on "Edit details" from the scan card.

```
┌─────────────────────────────────────────────────────┐
│ New product                                          │
├──────────┬──────────────────────────────────────────┤
│ [image]  │ Title  [ Hot Wheels '71 Datsun 510 (2024) ] │
│          │ Brand  [ Hot Wheels ]   MPN [ HKG47 ]      │
│  ◀ 1/3 ▶ │ UPC    0 27084 04938 1  ⚠ shared by 8      │
│          │ Series [ J-Imports 3/10 ]  Scale [ 1:64 ]  │
├──────────┴──────────────────────────────────────────┤
│ Where this came from                                 │
│  Title  eBay catalog · 92%     MPN   Photo (Claude)  │
│  Brand  UPC database · 99%     Image UPC database    │
├─────────────────────────────────────────────────────┤
│ [ Cancel ]                         [ Save product ]  │
└─────────────────────────────────────────────────────┘
```
