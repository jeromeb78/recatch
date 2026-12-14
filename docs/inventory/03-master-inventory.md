# Module 3: Master inventory

[← Overview](README.md)

## Scope

**In:**
- Products with all their identifiers.
- Variants by condition.
- Optional locations.
- An append-only stock ledger.
- Available vs reserved quantity.
- Serialized units for one-of-a-kind items.
- Cost per unit linked to receipts.
- Inventory list, product page, adjustments, CSV import and export.
- Migration of existing SKUs (Woo catalog, `woo_sku` on receipts, `sku_costs`).

**Out:** multi-warehouse transfers between businesses, purchase orders to suppliers, kitting/bundles (later).

## Data model

```
products ─┬─< product_identifiers     (gtin, upc, ean, mpn, asin, store_sku, woo_sku, custom)
          ├─< product_images
          ├─< stock_movements >── locations
          │        └── line_item_id → line_items (receipt cost)
          │        └── sales_line_id → sales_lines (what sold)
          ├─< serial_units             (optional: one row per physical item)
          ├─< channel_listings          (module 4)
          └─< price_recommendations     (module 5)
```

```sql
create table public.products (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade,
  business_id   uuid references public.businesses (id) on delete set null,
  sku           text not null,                     -- your SKU; = woo_sku for existing products
  title         text not null,
  brand         text,
  mpn           text,
  category      text,
  condition     text not null default 'new',       -- a value from the template's condition scale
  condition_note text,
  attributes    jsonb not null default '{}',       -- validated against the category template
  template      text not null default 'generic',   -- category template key
  variant       text,                              -- Treasure Hunt, Holo, Chase, error…
  is_chase      boolean not null default false,
  grade         jsonb,                             -- {grader, grade, cert} for graded products
  description   text,
  weight_oz     numeric(8,2), length_in numeric(6,2), width_in numeric(6,2), height_in numeric(6,2),
  serialized    boolean not null default false,
  cost_override numeric(12,2),                     -- else costs.ts chain
  reorder_point numeric(12,3),
  archived_at   timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (user_id, sku)
);

create table public.product_identifiers (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  kind       text not null check (kind in ('gtin','mpn','asin','epid','store_sku','custom')),
  value      text not null,                        -- gtin stored as GTIN-14
  unique (product_id, kind, value)                 -- NOT unique per user: shared UPCs allowed
);
create index product_identifiers_lookup on public.product_identifiers (user_id, kind, value);

create table public.locations (
  id      uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name    text not null,                           -- "Garage shelf 2", "Tote B-3"
  code    text,                                    -- scannable location label
  unique (user_id, name)
);

-- Where stock came from when there is no store receipt: lots, trades, estates, shows.
create table public.acquisitions (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  business_id uuid references public.businesses (id) on delete set null,
  kind        text not null check (kind in ('receipt','lot','trade','show','estate','other')),
  receipt_id  uuid references public.receipts (id) on delete set null,
  source      text,                              -- "Saturday flea market", seller name
  total_cost  numeric(12,2) not null,
  allocation  text not null default 'by_value' check (allocation in ('equal','by_value','manual')),
  acquired_on date not null,
  note        text
);

-- One row per physical item for graded slabs and one-of-a-kind pieces.
create table public.serial_units (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  product_id  uuid not null references public.products (id) on delete cascade,
  serial      text,                              -- slab cert #, or your own tag
  grader      text, grade text,
  condition   text, photos text[],
  unit_cost   numeric(12,2),
  status      text not null default 'in_stock' check (status in ('in_stock','listed','sold','gone'))
);

create table public.stock_movements (
  id            uuid primary key default gen_random_uuid(),
  client_id     uuid unique,                       -- from the scanner queue: idempotent replays
  user_id       uuid not null references auth.users (id) on delete cascade,
  product_id    uuid not null references public.products (id) on delete restrict,
  location_id   uuid references public.locations (id) on delete set null,
  kind          text not null check (kind in
                  ('receive','sale','return','adjust','count','transfer_out','transfer_in','damage','personal')),
  quantity      numeric(12,3) not null,            -- signed: + in, − out
  unit_cost     numeric(12,4),                     -- receive only
  line_item_id  uuid references public.line_items (id) on delete set null,
  acquisition_id uuid references public.acquisitions (id) on delete set null,
  sales_line_id uuid references public.sales_lines (id) on delete set null,
  serial_unit_id uuid,
  note          text,
  created_by    uuid references auth.users (id),
  occurred_at   timestamptz not null default now(),
  created_at    timestamptz not null default now()
);
create index stock_movements_product on public.stock_movements (user_id, product_id, occurred_at);
```

Views:

- `inventory_on_hand(product_id, location_id, on_hand, reserved, available, avg_cost, value, oldest_receive_at)`.
  `reserved` = units in channel orders that are paid but not yet shipped. `available = on_hand − reserved`.
- `inventory_value` per business for Write-offs' ending inventory (replaces the bought − sold estimate for products
  that have movements; the estimate stays for SKUs never scanned).

Rules (DB triggers, same style as `check_sales_owner`): every row stays within one account; movements are insert-only
for members (corrections are new `adjust` movements); `count` movements store the counted quantity in `note` and post
the difference as `quantity`.

## Cost

Receive movements carry a `unit_cost`:
1. If received from a receipt line ("Receive from receipt" button on a receipt), that line's landed unit cost.
2. Else `products.cost_override`, then the existing chain in `web/src/lib/costs.ts` (SKU cost → store cost → receipts
   → product line).

3. From a **lot**: the acquisition's total cost is split across its items. *By value* uses each item's estimated
   price from module 5, so a $40 lot with one $25 chase car doesn't cost every car $0.80. You can see and adjust the
   split before saving. When values change later, the split is not redone, so cost stays stable for taxes.

Average cost = weighted average of receive movements still on hand (moving average). FIFO layers can be added later
without schema changes since each receive carries its cost.

## Connecting what already exists

- **Backfill:** one-time "Build inventory from my store" creates a product for each `sales_products` row (SKU, name,
  price), adds its GTIN if the store has one, and posts an opening `count` movement equal to the store's stock (or the
  bought − sold estimate). You review the list before it's saved.
- **Receipts:** line items with `woo_sku` link to the product with that SKU. A receipt gets **Receive these items**,
  which posts receive movements with landed cost.
- **Sales:** `sales-sync` and CSV imports post `sale` movements for lines whose SKU matches a product (and `return`
  movements on refunds that restock). Idempotent by `sales_line_id`.
- **MCP:** new tools `lookup_barcode`, `inventory_search`, `adjust_stock`, `receive_items`.

## Screens

### Inventory list

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Inventory        [🔍 search title, SKU, UPC, MPN ]  [Scan] [+ Product] [⋯]   │
│ Business [All ▾]  Location [All ▾]  Channel [All ▾]  Status [In stock ▾]     │
├──────────────────────────────────────────────────────────────────────────────┤
│ 1,284 units · 412 products · $1,903 at cost · est. $5,880 at list            │
├────┬───────────────────────────────┬────────┬─────┬──────┬───────┬─────────┤
│    │ Product                       │ SKU    │ On  │ Avail│ Cost  │ Listed  │
├────┼───────────────────────────────┼────────┼─────┼──────┼───────┼─────────┤
│ 🖼 │ '71 Datsun 510 · HKG47        │ HW-0412│  3  │  2   │ $1.07 │ W e  $6 │
│ 🖼 │ Porsche 911 GT3 · HKH58       │ HW-0377│  1  │  1   │ $1.07 │ W    $5 │
│ 🖼 │ M2 '70 Chevelle SS            │ M2-0110│  0  │  0   │ $6.12 │ W e  —  │
└────┴───────────────────────────────┴────────┴─────┴──────┴───────┴─────────┘
  Listed: W = WooCommerce, e = eBay, a = Amazon … grey = listed with 0 qty
```

### Product page

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ◀ '71 Datsun 510 (2024)                         [Edit] [Print label]     │
├───────────┬──────────────────────────────────────────────────────────────┤
│  [image]  │ SKU HW-0412 · Hot Wheels · MPN HKG47 · New                    │
│           │ UPC 0 27084 04938 1 (shared) · eBay EPID —                    │
├───────────┴───────────────┬──────────────────────────────────────────────┤
│ Stock                     │ Channels                     Price  Qty     │
│ On hand 3 · Reserved 1    │ WooCommerce  ● live          $6.00   2      │
│ Tote B-3: 2 · Shelf 1: 1  │ eBay         ● live          $7.49   2      │
│ Avg cost $1.07            │ Etsy         ○ not listed   [List]          │
│ [Receive] [Adjust] [Move] │ Recommended  $6.50 – $7.99  [See why]       │
├───────────────────────────┴──────────────────────────────────────────────┤
│ History                                                                  │
│ 12/10  sale    −1   eBay #12-345   $7.49                                 │
│ 12/02  receive +4   Walmart receipt  $1.07 ea   Tote B-3   (scan)        │
└──────────────────────────────────────────────────────────────────────────┘
```

## Permissions

New team area **Inventory** (`no access / view / edit`) added to `account_members.permissions` and the presets
(Assistant: edit; Bookkeeper: view; Accountant: view). RLS on every new table uses `can_access(user_id, 'inventory', …)`.
