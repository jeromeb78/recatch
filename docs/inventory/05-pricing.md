# Module 5: Pricing recommendations

[← Overview](README.md)

## Scope

For each product and each channel, recommend a price (and a range) with the reasons shown: what it cost you, what the
channel takes, what similar items sell for, and how fast yours sell. You accept, edit or ignore; accepted prices go to
the channel through module 4.

**In:** fee profiles per channel, cost floor, market comps, own-sales history, recommendation engine, review screen,
bulk apply, optional rules (stock-age markdown, min margin). **Out (v1):** automatic repricing against competitors in
real time.

## Inputs

| Input | Source |
|---|---|
| Unit cost | Module 3 average cost (from receipts' landed cost via `costs.ts`) |
| Channel fees | `fee_profiles` per channel: percent of sale (incl. shipping where the channel charges on it), fixed per order, listing fee, payment processing. Seeded with typical values, editable, and corrected from real fees already imported (eBay report, Stripe). |
| Shipping | Who pays (free shipping or charged), average label cost by weight from `shipments` (Easyship) |
| Market comps | eBay Browse API active listings by GTIN/EPID or keywords (+ sold data only where the account has access); Amazon competitive pricing (SP-API) once connected; own past sales (`sales_lines`) |
| Velocity | Units sold per 30 days per product and channel; days on hand from oldest receive movement |
| Price guides | PriceCharting (cards, sealed, comics, Funko), hobbyDB / Pop Price Guide, TCGplayer market price, opted-in resellers' pooled sales (see [collectibles](00-collectibles.md#market-data-sources-for-collectibles)) |
| Your settings | Minimum margin %, minimum profit $, rounding (.99 / .49 / whole), per-channel markup |

## Recommendation

For product *p* on channel *c*:

```
floor   = (cost + ship_absorbed + fixed_fee + listing_fee) / (1 − pct_fee − min_margin)
          and at least cost + min_profit after fees

market  = weighted median of matched comps
          weights: same condition ×1.0, near ×0.5; recency (half-life 30 days); sold > active;
          drop outliers outside 1.5×IQR; need ≥ 3 comps, else confidence low

anchor  = market            if confidence ≥ medium
        = own_last_sale     if any sale in 90 days
        = floor × 1.5       otherwise

adjust  = slow movers (no sale in 60 days and > 90 days on hand): −5% per 30 days, not below floor
          fast movers (sold out ≥ 2× in 60 days or only 1 left and selling): +5%

price   = round(max(floor, anchor × (1 + adjust) × channel_markup))
range   = [max(floor, p25 of comps), p75 of comps]
```

Outputs per channel: recommended price, range, expected fees, expected profit and margin, confidence
(high/medium/low), and a plain-language reason list. Logic lives in `web/src/lib/pricing.ts` (pure, Deno-tested with
fixed comp sets) and is copied to `_shared` with the existing sync script, so the app, the worker and the MCP tool
`recommend_price` compute the same thing.

### Collectibles rules

- Comps must match **variant and grade** to count. A Super Treasure Hunt is never priced off mainline comps, and a
  PSA 10 never off a PSA 9 or raw copy. Near grades (PSA 9 for a PSA 10) count only as low-weight hints.
- **Chase flag:** if the item has chase signals but too few chase comps, confidence is low and the price is never
  set below the median common-version price × a chase floor (default 3×, editable). It goes to review, never to auto-push.
- **Raw vs graded:** for raw cards above a value you set, the recommendation also shows whether **grading pays**:
  expected graded value × chance of each grade, minus the grading fee and shipping, against selling raw.
- **Live auctions (Whatnot):** the recommendation gives a **start price** and a **minimum you'd accept**, not a list
  price.
- **Lots out:** for low-value commons that don't sell alone, it suggests **lot** listings (e.g. 10 mainline cars) priced
  from lot comps.

### Matching comps

Comp titles are messy ("HOT WHEELS LOT 5 cars Datsun 510 Skyline…"). Lots, wrong variants and different conditions
skew the median. Claude classifies each comp against the product (same item / same item different condition / lot /
different item) with structured output, in one batched call per product, cached 7 days. Only "same item" (and
"different condition", down-weighted) are used. The review screen shows which comps were kept.

## Tables

```sql
create table public.fee_profiles (
  channel_id   uuid primary key references public.sales_channels (id) on delete cascade,
  user_id      uuid not null,
  pct_fee      numeric(6,4) not null,       -- e.g. 0.1325
  pct_on_shipping boolean not null default true,
  fixed_fee    numeric(8,2) not null default 0,
  listing_fee  numeric(8,2) not null default 0,
  markup       numeric(6,4) not null default 0,  -- channel-specific uplift
  updated_at   timestamptz not null default now()
);

create table public.price_comps (           -- cache, per product
  id          bigint generated always as identity primary key,
  user_id     uuid not null, product_id uuid not null references public.products (id) on delete cascade,
  source      text not null,                -- ebay_active, ebay_sold, amazon, own_sale
  title       text, price numeric(12,2), shipping numeric(12,2), condition text,
  sold        boolean not null default false, observed_at timestamptz not null,
  match       text,                         -- same | condition | lot | different
  url         text
);

create table public.price_recommendations (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null, product_id uuid not null references public.products (id) on delete cascade,
  channel_id  uuid not null references public.sales_channels (id) on delete cascade,
  price numeric(12,2) not null, low numeric(12,2), high numeric(12,2), floor numeric(12,2),
  expected_profit numeric(12,2), confidence text, reasons jsonb,
  status      text not null default 'proposed' check (status in ('proposed','accepted','edited','dismissed')),
  created_at  timestamptz not null default now()
);
```

Recommendations are recomputed nightly (pg_cron) for products in stock, and on demand from the product page.
Comps refresh at most weekly per product to stay inside API limits.

## Screens

### Product page: "See why"

```
┌──────────────────────────────────────────────────────────────┐
│ Price for eBay                          Recommended  $7.49   │
│                                         Range $5.99 – $8.99  │
├──────────────────────────────────────────────────────────────┤
│ Your cost           $1.07                                    │
│ eBay fees          −$1.30   (13.25% + $0.30, editable)       │
│ Shipping (free)    −$4.10   avg label for 3 oz               │
│ Profit              $1.02   (14%)   ⚠ low                    │
├──────────────────────────────────────────────────────────────┤
│ Market: 9 comps used, 6 ignored (lots, different color)      │
│  ▁▂▅█▅▂▁   median $7.25 · sold 4 in 30 days                  │
│ Yours: sold 2 on Woo at $6.00 in last 60 days                │
├──────────────────────────────────────────────────────────────┤
│ 💡 Charge shipping or bundle: free-shipping single cars       │
│    leave $1.02. Charging $4.50 shipping → profit $4.92.      │
├──────────────────────────────────────────────────────────────┤
│ [ Dismiss ]  [ Edit price ]                 [ Use $7.49 ]    │
└──────────────────────────────────────────────────────────────┘
```

### Repricing review (bulk)

```
┌───────────────────────────────────────────────────────────────────────────┐
│ Price suggestions · 37 products              Channel [eBay ▾] [Woo] [All] │
├───┬────────────────────────┬────────┬──────────┬────────┬───────┬────────┤
│ ☑ │ Product                │ Now    │ Suggest  │ Profit │ Conf. │ Why    │
├───┼────────────────────────┼────────┼──────────┼────────┼───────┼────────┤
│ ☑ │ M2 '70 Chevelle SS     │ $14.99 │ $12.49 ↓ │ $2.10  │ high  │ 120 d  │
│ ☑ │ RLC Datsun Bluebird    │ $45.00 │ $59.99 ↑ │ $31.40 │ med   │ comps  │
│ ☐ │ Car Culture Porsche    │ $11.99 │ $11.99 = │ $3.05  │ low   │ 2 comps│
├───┴────────────────────────┴────────┴──────────┴────────┴───────┴────────┤
│ [ Dismiss selected ]                          [ Apply 2 prices to eBay ] │
└───────────────────────────────────────────────────────────────────────────┘
```

## Limits to be honest about

- eBay's sold-listing data is not open to every developer account; without it, comps are active listings plus your own
  sales, and confidence is capped at medium.
- Fee percentages vary by category, store subscription and promotions; seeded values are a starting point and the
  profile corrects itself from fees actually charged.
- Recommendations are estimates to help decide, not guarantees of sale.
