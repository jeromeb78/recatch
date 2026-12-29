# Module 4: Channel sync (platforms and marketplaces)

[← Overview](README.md)

## Scope

Publish products from the master inventory to each place you sell, keep their quantity and price in step, and bring
orders back so stock is right everywhere (no overselling the last unit on two sites).

**In:** adapter framework, sync job queue, listing records, per-channel quantity rules, error inbox, and these channels
in phase order: WooCommerce (read/write), eBay, Shopify, Etsy, Google Merchant Center feed, generic CSV export, Amazon.
**Out:** auctions, best-offer negotiation, messaging buyers, label buying (Easyship stays as is).

## What's built

| Channel | Publish products | Stock out | Orders in | How |
|---|---|---|---|---|
| WooCommerce | yes | yes | yes | REST key |
| Shopify | yes | yes | yes | Dev Dashboard app keys, for stores in the app's own organization |
| eBay | draft CSV only | no | no | uploaded by hand in Seller Hub |
| Etsy, Amazon, Google Merchant Center | no | no | no | need developer accounts and approval |

The code is simpler than the plan below: `channel-publish` (adding and updating), `channel-sync` (stock and orders) and
`_shared/shopify*.ts`, `_shared/woo*.ts`, with no job queue. `claim_listing` stops two people adding the same product at
once and, when a store doesn't answer, holds the product for five minutes so a retry finds it by SKU instead of adding
it twice.

## Adapter interface

```ts
interface ChannelAdapter {
  kind: 'woocommerce' | 'ebay' | 'shopify' | 'etsy' | 'amazon' | 'google_merchant' | 'csv';
  capabilities: { createListing: boolean; updateQty: boolean; updatePrice: boolean; pullOrders: boolean;
                  delist: boolean; bulk: boolean; feedOnly: boolean };
  connect(input): Promise<ConnectionResult>;               // OAuth or API key → Vault
  matchExisting(products): Promise<ListingMatch[]>;        // by SKU, then GTIN, then title
  upsertListing(product, listing, opts): Promise<ListingResult>;
  setQuantity(listing, qty): Promise<void>;
  setPrice(listing, price): Promise<void>;
  delist(listing): Promise<void>;
  pullOrders(since): Promise<ChannelOrder[]>;              // → sales_orders/sales_lines → sale movements
  validate(product): Issue[];                              // missing fields per channel before pushing
}
```

Each adapter lives in `supabase/functions/_shared/channels/<kind>.ts`, with a pure mapping file (`<kind>.map.ts`:
product → channel payload, channel order → our order) that is unit-tested with recorded payloads.

## Tables

```sql
-- Extends the existing sales_channels (kind gains 'ebay','shopify','etsy','amazon','google_merchant','csv_export';
-- mode adds 'read' | 'read_write'). Tokens stay in Vault via sales_secret_set/get.

create table public.channel_listings (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  product_id     uuid not null references public.products (id) on delete cascade,
  channel_id     uuid not null references public.sales_channels (id) on delete cascade,
  external_id    text,                    -- Woo product id, eBay offer/listing id, Shopify variant id…
  status         text not null default 'draft'
                 check (status in ('draft','queued','live','ended','error')),
  price          numeric(12,2),
  qty_published  numeric(12,3),
  qty_rule       jsonb not null default '{"mode":"all"}',  -- all | cap:n | buffer:n | percent:p
  title_override text, description_override text, category_id text, attributes jsonb,
  last_pushed_at timestamptz, last_error text,
  unique (channel_id, product_id)
);

create table public.sync_jobs (
  id          bigint generated always as identity primary key,
  user_id     uuid not null,
  channel_id  uuid not null references public.sales_channels (id) on delete cascade,
  listing_id  uuid references public.channel_listings (id) on delete cascade,
  action      text not null check (action in ('upsert','qty','price','delist','pull_orders')),
  payload     jsonb,
  status      text not null default 'pending' check (status in ('pending','running','done','failed')),
  attempts    int not null default 0,
  run_after   timestamptz not null default now(),
  last_error  text,
  created_at  timestamptz not null default now()
);
create index sync_jobs_pending on public.sync_jobs (status, run_after);
```

## Flows

**Stock change → every channel.** A trigger on `stock_movements` enqueues one `qty` job per live listing of that
product (coalesced: a pending `qty` job for the same listing is updated, not duplicated). The `channel-sync` worker
(pg_cron every minute, and on demand) claims jobs with `for update skip locked`, computes
`publish_qty = rule(available)`, calls the adapter, and retries with backoff (1m, 5m, 30m, 2h, then `failed` and shown
in the error inbox).

**Order on a channel.** `pull_orders` runs every 5 minutes for channels with order APIs (webhooks where the platform
offers them: Woo, Shopify, eBay notifications). New paid orders write `sales_orders`/`sales_lines` (existing tables) and
a `sale` movement, which then fans out quantity to the other channels. That is the oversell guard; for very fast-moving
last units, `qty_rule: buffer:1` keeps one back.

**Listing a product.** From the product page or bulk-select in the list: pick channels → per-channel form pre-filled
from the product (title, description, images, category suggestion, item specifics such as Brand/MPN/UPC/Scale) →
`validate()` shows what is missing → **Publish** enqueues `upsert`.

## Channel notes

| Channel | API | Auth | P | Notes |
|---|---|---|---|---|
| WooCommerce | REST v3 products/variations | key + secret (needs **Read/Write** key; today's is Read) | P2 | Match existing products by SKU; GTIN via `global_unique_id` (Woo 9.2+) or plugin meta. Webhooks for orders. |
| eBay | Sell Inventory API (inventory_item → offer → publish), Fulfillment API for orders | OAuth user token (refresh token in Vault) | P4 | Needs business policies (payment/return/fulfillment) on the account; item specifics per category via Taxonomy API. |
| Shopify | Admin GraphQL (productSet, inventorySetQuantities), orders webhooks | custom app token | P5 | Location-based inventory; map our default location to one Shopify location. |
| Etsy | Open API v3 listings + inventory | OAuth 2 (PKCE) | P5 | Listing fee per publish/renew is a cost to model in pricing. |
| Google Merchant | Merchant API products, or a scheduled feed file | OAuth / service account | P5 | Free listings; feeds Woo items to Shopping. Reuses existing GMC-compliant descriptions. |
| CSV export | file download per template | — | P5 | Mercari, Whatnot, Facebook Marketplace, Poshmark… where no open listing API exists. Quantity changes must be done by hand there; the app shows a "to update" list. |
| Whatnot | seller tools / CSV | — | P5 | Live-show inventory. Use an API if Whatnot offers one to sellers, else CSV export and a sold-report import. Show sales post `sale` movements. |
| TCGplayer | seller API (partners) or CSV | — | P5 | Card sellers. Quantities by condition and printing. |
| COMC / hobbyDB marketplace | CSV / partner | — | P5+ | Consignment (COMC): items sent in become a `transfer_out` to that location, then sales. |
| Show (in person) | built in | — | P4 | Show mode in the scanner. Its own sales channel, offline-first. |
| Amazon | SP-API Listings Items + Orders | LWA OAuth, developer registration | P5+ | Heaviest approval; toys category may be gated. Matching to existing ASINs by UPC. |

API details and fees must be checked against each platform's current docs when its phase starts.

## Switching WooCommerce over

The Woo store keeps running the whole time. Customers notice nothing.

*(Built: `/inventory/sync`, the `channel-sync` function and migration `channel_sync`. Steps 1, 4 and 5 below are how
it works; the notes under "As built" say where it differs from the first design.)*

1. **Read/Write key.** Replace today's Read key (Settings → Sales). The app checks it can write before going on.
2. **Opening balance.** *Build inventory from my store* (module 3) creates one product for each Woo product or
   variation, matched by SKU. Its opening count is Woo's current stock, which you review and edit before saving. You
   can also count the shelf with the scanner and use that instead. The difference between the two is shown so you can
   see where Woo was wrong.
3. **Link listings.** Each Woo product becomes a `channel_listing` with its Woo id, so the link doesn't depend on the
   SKU. Woo products with no SKU get one made up here (brand + toy #), and a SKU Woo uses on several products gets
   `-2`, `-3`… here; both are flagged *Need a look* in the review and can be edited before importing. *(Built: the
   `woo-catalog` function, `/inventory/import`, migration `channel_listings`. Listings have `sync_enabled = false`
   until cutover.)*
4. **Turn on stock management in Woo** for each linked product (`manage_stock = true`). The app sets this when it
   pushes, so Woo shows the right in-stock / out-of-stock state and blocks sales past 0.
5. **Cutover.** From this moment the app pushes `stock_quantity` to Woo on every change. A short read-only window,
   about a minute, makes sure no order lands between the opening count and the first push. Orders placed in that
   minute are pulled and applied in the usual way.
6. **Prices** stay as they are in Woo until you approve recommendations (module 5). Titles and descriptions are not
   overwritten unless you choose *Manage listing content here* for each product. JTC's existing SEO descriptions are
   safe.

**As built.**
- *Switch over* reads the store's stock a page at a time (100 products, with their variations). For each linked listing:
  - A product with no movements here but its import takes the store's number now (a count, *Stock in WooCommerce at
    switch-over*), which also covers orders since the import.
  - A product already scanned or counted here keeps this app's number. A different store number is listed as
    *Different at switch-over*.
  - A product whose stock the store doesn't track waits until it's counted here, then joins the sync on the next push.
- There is no read-only window. Each listing records when its store stock was read (`stock_from`), and only orders
  placed after that become sales here. Orders the store's number already included are never counted twice.
- **Push** (`sync`) always brings in store orders first, then sends changed stock with `products/batch` or
  `products/{id}/variations/batch` (up to 100 at a time): `manage_stock: true` and `stock_quantity` from the listing's
  quantity rule. A stock movement marks the product's listings dirty (trigger), and a push clears that only if nothing
  changed while it ran. Items the store refuses wait 2, 4, 8… minutes (up to 6 hours), and are listed after three tries.
- **When it runs:**
  - a few seconds after a stock change here (product page, or scans sent from the scanner queue);
  - every 5 minutes, while the store's **Sync automatically** switch is on (the default once it's switched over).
    pg_cron calls `channel-sync` with `{ action: "cron" }` and an `x-cron-secret` header; the secret is made inside the
    database (Vault `channel_sync_cron_secret`) and checked with `channel_sync_cron_ok`. The job does nothing while no
    store is switched over with the switch on. A run syncs the longest-waiting stores first and stops starting new
    ones after 100 seconds. Migration `channel_sync_schedule`; it needs the `project_url` Vault entry first.
  - **Sync now** and **Check the store's stock** on the page.

  With the switch off, store orders reach this app's counts only when someone changes stock here or presses Sync now.
  Woo still lowers its own stock on each order, so the store doesn't oversell while it waits. The page shows when the
  last sync ran and why it failed, if it did.
- **Orders:** paid, on-hold and shipped orders are sales; cancelled and failed orders put back exactly what their
  sale took, once. Refunded orders keep their sale (whether the item came back is for you to record). Changing the
  quantity on an order that was already brought in isn't picked up.
- **Check the store's stock** compares the store with what was last sent, for every product not waiting to be sent.
  Orders are brought in after each page is read, so a sale isn't mistaken for an edit. A difference is listed as
  *Changed in the store*, and this app's number is sent back.
- **Pause** keeps bringing orders in but stops changing the store.

Today's **Profit → Inventory on hand** estimate (bought − sold) stays for products without movements. Once a product
has a count, its on-hand figure comes from the ledger.

## When a channel's stock doesn't match

Woo (and other channels) change their own stock when an order is placed, and people can still edit stock in Woo
admin. Neither may change the truth here:

- **Orders:** Woo lowers its own stock, the app pulls the order (webhook, else every 5 min), posts a `sale` movement and
  pushes the new available quantity. That is the same number Woo already has, so nothing jumps.
- **Manual edits in Woo admin, or any channel stock that differs from ours** with no order to explain it: the next
  sync check (every 15 min, comparing each channel's stock with what was last pushed) finds it. The app **pushes
  its own number back** and logs the mismatch in the sync problems inbox: *"Woo showed 5 for HW-0412, inventory has 3.
  Reset to 3."* If you were the one who was right (you found 2 more in a tote), use **Adjust** or a count here, and it
  goes to every channel.
- **Oversell** (two channels sell the last unit before the push lands): the second order is flagged *Short*. The
  app suggests cancelling or refunding it on that channel, or substituting stock. Stock never goes below 0 silently;
  `available` can go negative only until you resolve the order.
- The `sales_products.stock` that `sales-sync` already reads is what powers this check, so it needs no new Woo calls.

## Collectibles listing details

- **Item specifics** come from the category template: eBay's die-cast and trading-card categories expect fields
  such as Vehicle Make, Scale, Series, Card Number, Set, Graded, Grade and Professional Grader. The template maps its
  fields to each channel's names.
- **Photos matter more than for retail.** A product's listing photos are per unit for graded or one-of-a-kind items, or
  a stock photo plus your own photos for common carded items.
- **Titles** are built from a pattern for each template, e.g.
  `{brand} {year} {casting} {variant} {series} {series#} {toy#}`, editable, and kept within each channel's limit.

## Screens

### Channels (Settings → Sales, extended)

```
┌───────────────────────────────────────────────────────────────────┐
│ Where you sell                                         [+ Connect] │
├───────────────────────────────────────────────────────────────────┤
│ ● WooCommerce  jtc…com   Read/Write  412 listed  synced 1 min ago │
│ ● eBay         jtc_coll  —           188 listed  synced 3 min ago │
│ ○ Etsy         not connected                         [Connect]    │
│ ▣ Mercari      CSV export            40 to update   [Download]    │
├───────────────────────────────────────────────────────────────────┤
│ ⚠ 3 sync problems                                         [Review] │
└───────────────────────────────────────────────────────────────────┘
```

### Publish to channels

```
┌──────────────────────────────────────────────────────────────┐
│ List 12 products                                             │
│ ☑ WooCommerce   ☑ eBay   ☐ Etsy   ☐ Shopify                  │
├──────────────────────────────────────────────────────────────┤
│ Product              Woo          eBay                       │
│ '71 Datsun 510       ✔ $6.00      ✔ $7.49                    │
│ Porsche 911 GT3      ✔ $5.00      ⚠ needs eBay category       │
│ …                                                            │
├──────────────────────────────────────────────────────────────┤
│ Quantity: [ All available ▾ ]   Price: [ Recommended ▾ ]     │
│ [ Cancel ]                                 [ Publish 23 ]    │
└──────────────────────────────────────────────────────────────┘
```

### Sync problems inbox

One row per failed job: channel, product, the platform's message in plain words, **Retry**, **Edit listing**,
**Stop syncing this listing**.
