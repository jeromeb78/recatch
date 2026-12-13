# Module 4: Channel sync (platforms and marketplaces)

[← Overview](README.md)

## Scope

Publish products from the master inventory to each place you sell, keep their quantity and price in step, and bring
orders back so stock is right everywhere (no overselling the last unit on two sites).

**In:** adapter framework, sync job queue, listing records, per-channel quantity rules, error inbox, and these channels
in phase order: WooCommerce (read/write), eBay, Shopify, Etsy, Google Merchant Center feed, generic CSV export, Amazon.
**Out:** auctions, best-offer negotiation, messaging buyers, label buying (Easyship stays as is).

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
