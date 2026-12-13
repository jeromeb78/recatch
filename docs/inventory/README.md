# Master inventory, barcode scanner, channel sync and pricing: design

Status: **proposal, not built yet.** This folder scopes each module and shows its screens before any code is written.
Product names, codes and prices in the mockups are illustrative. Review it, answer the [open questions](#open-questions), and the modules get built in the order under [Phases](#phases).

## Goal

Scan an item → identify it (UPC, MPN, product name) → add it to one master inventory → publish it to the places it sells
→ get a recommended price for each place.

Receipt Catcher already knows what was **bought** (receipts, landed cost per unit, `woo_sku`) and what was **sold**
(WooCommerce, eBay/Etsy/Shopify CSVs, Stripe, Easyship). What it does not have is a record of the **physical items on
hand**: one row per product, with its identifiers, its stock count and where it is listed. These modules add that record
and connect it to what already exists, rather than building a separate app.

## Modules

| # | Module | Doc | What it does |
|---|---|---|---|
| 1 | Barcode scanner | [01-scanner.md](01-scanner.md) | Phone camera and Bluetooth/USB scanners read UPC/EAN/Code 128/QR. Receive, count, look up and pull modes. Works offline. |
| 2 | Product identification | [02-product-lookup.md](02-product-lookup.md) | Turns a barcode into a product: UPC, MPN, name, brand, image. Checks your own data first, then a shared cache, then UPC databases and marketplaces, then a photo read by Claude. Handles one UPC that covers many products. |
| 3 | Master inventory | [03-master-inventory.md](03-master-inventory.md) | Products, identifiers, locations and a stock ledger. On hand = sum of movements. Ties receipts (cost) and sales (units out) to each product. |
| 4 | Channel sync | [04-channel-sync.md](04-channel-sync.md) | One adapter per platform (WooCommerce, eBay, Etsy, Shopify, Amazon, Google Merchant, CSV). Pushes listings, quantities and prices; pulls orders back so stock stays right everywhere. |
| 5 | Pricing | [05-pricing.md](05-pricing.md) | Recommends a price per product per channel from cost, fees, shipping, market comps and your own sales speed, with the reasons shown. You approve before anything changes. |

## How they fit together

```
            ┌──────────────┐   barcode    ┌─────────────────────┐
 phone cam ─▶ 1 Scanner     ├─────────────▶ 2 Identification     │◀── UPC APIs, eBay/Amazon catalog,
 BT/USB gun │ (PWA, offline)│◀──product───┤  (resolver chain)   │    Claude photo read, shared cache
            └──────┬───────┘              └─────────────────────┘
                   │ movement (receive / count / pull)
                   ▼
            ┌───────────────────────────────────────────────┐
 receipts ─▶│ 3 Master inventory                            │◀─ sales orders (existing sales-sync,
 (cost)     │ products · identifiers · locations · ledger   │   CSV imports) become "sale" movements
            └──────┬───────────────────────────┬────────────┘
                   │ available qty, listing     │ cost, stock age, sales speed
                   ▼                            ▼
            ┌──────────────────┐   price  ┌──────────────────┐
            │ 4 Channel sync   │◀─────────┤ 5 Pricing        │◀── comps: eBay, Amazon, own sales
            │ adapters + queue │          │ recommendations  │
            └──────┬───────────┘          └──────────────────┘
                   ▼
     WooCommerce · eBay · Etsy · Shopify · Amazon · Google Merchant · CSV export
```

## Principles

1. **One source of truth for stock.** The master inventory owns quantity. Channels receive it; they never set it.
   Orders coming back from a channel become ledger movements.
2. **Ledger, not a counter.** Every change is an append-only movement (receive, sale, return, adjust, count, transfer)
   with who, when, why and cost. On hand is computed. Nothing is silently overwritten, and counts can be audited.
3. **Your data before paid data.** Lookups check your own products, receipts and store catalog before spending an API call.
4. **Humans approve outward changes.** Price changes and new listings are proposed, then approved, unless you turn on
   auto-publish per channel.
5. **Same platform as today.** Supabase (Postgres + RLS + Edge Functions + pg_cron + Vault for keys), React/Vite PWA,
   Claude for reading photos and matching comps. Team access gets a new **Inventory** area. MCP tools are added so Claude
   can scan-look-up, adjust stock and price items too.

## Phases

| Phase | Ships | Depends on |
|---|---|---|
| **P1 – Scan & count** | Products, identifiers, locations, ledger (module 3 core). Scanner with camera + HID scanner, receive/count/lookup (module 1). Lookup chain: own data → shared cache → one UPC API → Claude photo (module 2). Inventory list and product page. Link receipts' landed cost to receive movements. | — |
| **P2 – WooCommerce two-way** | Adapter framework + sync queue. WooCommerce read/write: create/update products, push stock and price, map existing Woo products by SKU/GTIN. Sales from `sales-sync` post "sale" movements. | P1 |
| **P3 – Pricing v1** | Cost floor per channel, fee profiles, own-sales history, eBay active-listing comps, recommendation + approve/push. | P1 (P2 to push) |
| **P4 – eBay listing** | eBay OAuth, Inventory API (inventory item → offer → publish), order pull, quantity sync. | P2 |
| **P5 – More channels** | Shopify, Etsy, Google Merchant feed, generic CSV export (Mercari, Whatnot, Facebook…). Amazon SP-API last (heaviest approval). | P2 |
| **P6 – Pricing v2** | Sold comps where available, Amazon competitive pricing, stock-age markdown rules, scheduled repricing. | P3, P5 |

Each phase ends with tests (pure logic in `web/src/lib/*.ts` with Deno tests, like the existing `pnl`/`costs` code) and
an update to the main README.

## Open questions

These change the design. Defaults in **bold** are what gets built if there is no answer.

1. **Which marketplaces, in what order?** Default: **WooCommerce → eBay → Shopify/Etsy → Amazon.**
2. **Scanner hardware:** phone camera only, or also a Bluetooth/USB scanner? Default: **both** (a HID scanner costs
   nothing extra to support).
3. **UPC database budget:** free tiers only, or a paid plan (roughly $20–$100/month depending on provider and volume)?
   Default: **one paid provider behind the shared cache**, with free tiers as fallback.
4. **Is this app the master, or is WooCommerce?** Default: **this app is the master**; Woo becomes one channel.
5. **Condition / grading:** new vs used only, or collector card condition (mint, soft corners, cracked blister)?
   Default: **condition + free-text notes**, with condition affecting price comps.
6. **Locations:** do you need bins/shelves/totes, or one location? Default: **optional locations**, single default.
7. **Auto-publish:** should approved price rules push automatically, or always ask? Default: **always ask** at first.
8. **Unique items:** do you sell one-of-a-kind items (graded cars, customs) that need one listing per physical item
   instead of a quantity? Default: **supported** via serialized units (module 3).
