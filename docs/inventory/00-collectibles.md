# Collectibles: what changes for collectibles resellers

[← Overview](README.md)

The first user is **JTC Collectibles**, a die-cast store on WooCommerce. The product is for **any reseller of
collectibles**, so nothing below is hard-coded to one brand or category.

Collectibles break several assumptions that general inventory tools make:

| General inventory assumes | Collectibles reality | Design response |
|---|---|---|
| One barcode = one product | Assortment UPCs (die-cast case mixes), card packs vs singles, comics share a UPC across issues | Barcode narrows to candidates. The **distinguishing number** settles it: toy #, set + card #, issue # add-on, Funko box #, LEGO set #. That comes from a photo read or a second scan. |
| Product = SKU | The same casting differs by **variant**: Treasure Hunt / Super TH / chase, color, wheel, error, first edition, parallel, exclusive sticker | `variant` fields and a `chase` flag on the product. Variant is part of identity and of pricing. |
| Condition = new/used | Card/blister condition, sealed vs loose, **graded slabs** (PSA, BGS, CGC, SGC) with a grade and cert # | A condition scale for each category, plus **graded units** as serialized items with grader, grade and cert number. |
| Cost comes from a supplier invoice | Retail peg hunting (receipts), **lots** ("50 cars for $40"), trades, estates, garage sales | **Acquisitions** with cost allocation across a lot. Receipts stay one source. |
| List price = cost + markup | Value is set by the **market**: recent sold comps for the exact variant and grade | Pricing anchors on sold comps and price guides. Cost is only the floor. |
| Sell on Amazon/Shopify | **eBay, Whatnot (live), Mercari, TCGplayer, COMC, hobbyDB, own store, shows and conventions** | Channels for those places, plus CSV for places without an API. **Show mode** handles in-person sales. |

## Category templates

Each item type has a template that defines its identity fields, its condition scale and what to read from a photo.
Templates are data (`category_templates` table, seeded), so a new collectible type needs no code.

| Template | Identity fields (beyond brand/title) | Condition scale | Distinguishing number read from photo |
|---|---|---|---|
| Die-cast (Hot Wheels, Matchbox, M2, Greenlight, Johnny Lightning, Mini GT…) | casting, series, series #, mainline #, year, color, wheels, scale, **chase/TH/STH**, card variant | Carded: mint card / soft corners / creased / cracked blister; Loose: mint / play wear | toy # (e.g. `HKG47`), series # |
| Trading cards (Pokémon, sports, MTG, One Piece…) | set, card #, parallel/finish, language, year | Raw: NM / LP / MP / HP / DMG; Graded: grader + grade | set symbol + card #; slab cert # |
| Sealed TCG product | set, product type (booster box, ETB, pack), language | Sealed / damaged seal | UPC is usually unique |
| Funko Pop | line, box #, exclusive sticker, chase | Box: mint / minor / damaged; OOB | box # |
| LEGO | set #, year, sealed/used, complete | Sealed / opened complete / incomplete | set # |
| Comics | title, issue #, cover/variant, printing | Raw: CGC-style scale; Graded: grader + grade | EAN-5 add-on (issue, cover, printing), slab cert # |
| Action figures / other | line, wave, figure | Carded / loose | item # |

## New capabilities this adds

1. **Buy check (scan in store before buying).** Scan an item on a store peg or at a show and type the asking price.
   The app shows recent sold comps, the estimated sale price after fees and shipping, profit, and how many you already
   have on hand. It saves nothing unless you tap **Bought it**. Peg hunters use this most. It ships in P1, using
   comps from P3 as soon as they exist and your own sales until then.
2. **Lots and acquisitions.** Record a purchase that has no receipt: a lot, trade, estate or show buy. Scan its items
   in, and its total cost is spread across them one of three ways: equally, by estimated value (recommended), or by
   hand. Receipts become one kind of acquisition.
3. **Graded slabs.** Scan the slab label barcode or type the cert #. Grader cert lookup fills in the card and grade
   where the grader offers a public lookup (PSA does; check each grader). Each slab is a serialized unit with its own
   listing.
4. **Show mode.** For a convention table: a fast pull mode. Scan, the sale price is filled in from your listing, and you
   can take a discount. Payment is recorded as cash, card or trade. Stock updates offline and sends to every channel
   when back online. Show sales go into the sales tables as their own channel, so profit reports include them.
5. **Shared collectibles catalog.** Resellers who opt in share **product facts only**, never cost, stock or sales:
   barcode → candidates, toy/card numbers, variant names, photos. Every reseller who resolves an ambiguous UPC improves
   it for the next. This is the main reason one shared app beats a separate tool for each store.
6. **Chase / variant guard.** When Claude's photo read sees signs of a chase or variant (Treasure Hunt flame logo,
   Real Riders, a chase sticker, a parallel finish), it flags the item for a second look before it is priced as the
   common version. Underpricing a chase is the costliest mistake in this business.

## Market data sources for collectibles

All must be checked for current access, terms and price before their phase. Each one plugs into the pricing comps
adapter (module 5).

| Source | Covers | Notes |
|---|---|---|
| eBay sold + active (Browse / Marketplace Insights) | everything | Sold data needs approved API access. Without it: active listings, plus sold data you import from Terapeak/CSV. |
| PriceCharting API | trading cards, sealed TCG, video games, comics, Funko | paid subscription |
| hobbyDB / Pop Price Guide | die-cast, Funko, many collectibles | check whether API access is available |
| TCGplayer | trading cards (market price) | API access limited to approved partners |
| Grader pop reports / cert lookup (PSA, CGC…) | graded items | identity and grade verification |
| Your own and other opted-in resellers' sales | everything | anonymized sale prices by product + variant + condition, at least 5 sellers per figure so no one store's prices show |

## Multi-tenant notes

- Data stays per account, with RLS like today. The shared catalog is a separate table that only the service role
  writes. Reseller contributions go through a review/merge step, so one bad edit can't corrupt the catalog.
- Category templates and fee profiles are seeded for everyone. Each account can add its own.
- Plans and limits: lookups, Claude photo reads and comp refreshes are metered per account, using the existing
  `capture_log` quota pattern. This is the basis for pricing tiers if this is sold to other resellers.
- Onboarding gains a step: *What do you sell?* Picking categories turns on their templates, channels and price sources.
