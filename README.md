# Receipt Catcher

Automatically capture receipts from Walmart, Target, Amazon and other stores into one searchable,
exportable ledger. It works like Tailride: receipts are pulled from your inbox, read by Claude,
and stored as structured data with line items.

**Three ways in:**

| Source | How it works |
|---|---|
| **Gmail sync** | Read-only OAuth. Every 30 min, it searches for receipt emails from known store domains (online orders, Target Circle / Walmart in-store e-receipts). PDF attachments are read too. |
| **Forwarding address** | Each user gets `inbound+<token>@yourdomain`. Forward a receipt email, or email a photo, and it gets captured. |
| **Photo / PDF upload** | Snap a paper receipt from your phone in the web app. |
| **Browser extension** | Bulk-imports Walmart, Target and Amazon order history (online and in-store purchases linked to the account) from your own signed-in browser. See [`extension/`](extension/README.md). |

Every receipt is deduplicated by email ID and by merchant + order number. The original PDF, image or HTML
is kept in private storage. Receipts that look off are flagged as **Needs review**: low confidence,
a missing total or date, or line items that don't add up to the subtotal.

## Stack

- **Supabase**: Postgres (with RLS), Auth (magic link), Storage, Edge Functions (Deno), pg_cron
- **Claude API**: receipt extraction with structured outputs (JSON schema), so the output is always strict JSON (text, PDFs and images). Model is `claude-opus-5-5` by default; override with `CLAUDE_MODEL`
- **Gmail REST API**: no SDK dependency
- **Postmark Inbound**: forwarding address (any inbound-email provider works with small changes)
- **React + Vite** dashboard

```
recatch/
├── supabase/
│   ├── config.toml
│   ├── migrations/
│   │   ├── 20261007021643_init.sql        # tables, RLS, storage bucket, views
│   │   └── 20261008000000_cron_sync.sql   # pg_cron job (apply after Vault secrets exist)
│   └── functions/
│       ├── _shared/        # extract (Claude), ingest pipeline, gmail helpers, utils, tests
│       ├── gmail-oauth/    # start consent + OAuth callback
│       ├── gmail-sync/     # cron + "Sync now" button
│       ├── inbound-email/  # Postmark webhook
│       ├── process-upload/ # photo/PDF uploads
│       ├── ingest-page/    # order pages sent by the browser extension
│       └── categorize-items/ # Schedule C categorization for older line items
├── extension/              # Chrome/Edge extension (Manifest V3, no build step)
└── web/                    # React dashboard
```

## Setup

### 1. Supabase project

```bash
npm i -g supabase            # or: brew install supabase/tap/supabase
supabase login
supabase link --project-ref <your-project-ref>
supabase db push             # applies the init migration (and the cron one, see step 5)
```

> To apply only the first migration now, temporarily move `20261008000000_cron_sync.sql` out of the
> folder, or just finish step 5 (the Vault secrets) before running `db push`.

In **Authentication → URL Configuration**, set the Site URL to your dashboard URL and add `https://<your-domain>/**`
(and `http://localhost:5173/**` for development) to the redirect URLs, so sign-up confirmation (`/welcome`),
password reset (`/reset-password`) and email-change links work. Under **Authentication → Sign In / Providers → Email**,
keep **Confirm email** on. To make the app invite-only, turn off **Allow new users to sign up** and invite people from
**Authentication → Users**. For real use, set up custom SMTP (Authentication → Emails): Supabase's built-in sender
is rate-limited to a few emails an hour.

### 2. Google OAuth (Gmail)

1. Go to [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Gmail API**.
2. Set up the **OAuth consent screen**: User type *External*, then add the scopes `gmail.readonly` and `userinfo.email`.
3. Go to **Credentials → Create OAuth client ID → Web application** and add this authorized redirect URI:
   `https://<project-ref>.supabase.co/functions/v1/gmail-oauth`
4. Copy the client ID and secret.

> ⚠️ **Refresh tokens in "Testing" mode expire after 7 days.** For personal or family use, set the consent
> screen's publishing status to **In production** without submitting for verification. You'll click
> through an "unverified app" warning once, and unverified apps are capped at 100 users.
> `gmail.readonly` is a *restricted* scope. Offering this to the public as a SaaS
> requires Google verification plus an annual third-party security assessment (CASA).

### 3. Postmark inbound (forwarding address)

1. Create a Postmark server, then open its **Inbound** stream to get an address like `abc123@inbound.postmarkapp.com`.
   (Optional: point a custom domain's MX at Postmark so you can use `receipts@yourdomain.com`.)
2. Set the inbound webhook URL to
   `https://postmark:<INBOUND_SECRET>@<project-ref>.supabase.co/functions/v1/inbound-email`
   (HTTP Basic auth, so the secret stays out of access logs). The older `?secret=<INBOUND_SECRET>` form still works;
   once the webhook uses Basic auth, set `INBOUND_ALLOW_QUERY_SECRET=false` on the functions to turn it off.
3. Users forward to `abc123+<their token>@inbound.postmarkapp.com`. The Settings page shows each user their own address.

### 4. Edge function secrets + deploy

```bash
cp supabase/functions/.env.example supabase/functions/.env   # fill it in
supabase secrets set --env-file supabase/functions/.env
supabase functions deploy gmail-oauth --no-verify-jwt
supabase functions deploy gmail-sync --no-verify-jwt
supabase functions deploy inbound-email --no-verify-jwt
supabase functions deploy process-upload
supabase functions deploy ingest-page --no-verify-jwt
supabase functions deploy categorize-items
supabase functions deploy sales-sync
supabase functions deploy payments-sync
supabase functions deploy shipping-sync
supabase functions deploy mcp --no-verify-jwt
supabase functions deploy product-lookup
supabase functions deploy woo-catalog
supabase functions deploy channel-sync --no-verify-jwt
supabase functions deploy channel-publish
```

(`supabase functions deploy` with no name deploys all of them using the settings in `supabase/config.toml`.)

Gmail's OAuth callback doesn't save the connection itself: it sends the code back to the app, which finishes it with
the signed-in user's session (`action: "finish"`), so a consent link started from another account can't attach your
inbox to it.

New receipt captures that call Claude (forwarding address, extension, phone Shortcut, uploads, Claude connector; not
Gmail sync) are capped per account per 24 hours by `DAILY_CAPTURE_LIMIT` (default 500; migration `capture_quota`).
WooCommerce store addresses are checked by the IP addresses they resolve to, on every redirect, so they can't point
at private networks. Unexpected errors are logged and answered with a generic message.

The `--no-verify-jwt` functions are called by Google, Postmark, pg_cron, the extension or Claude. They verify callers themselves
with an HMAC-signed OAuth state, a shared secret, a hashed connection code / OAuth token, or the user's JWT checked in code.

`APP_URL` must be the real app domain (e.g. `https://recatch.vercel.app`). The Claude connector's OAuth issuer and
resource URLs are built from it.

### 5. Schedule the sync (pg_cron)

Run this in the SQL editor using your real values:

```sql
select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
select vault.create_secret('<same CRON_SECRET as the function env>', 'cron_secret');
```

Then apply `20261008000000_cron_sync.sql` (`supabase db push`, or paste it into the SQL editor).

### 6. Dashboard

```bash
cd web
cp .env.example .env.local     # Supabase URL + anon key + Postmark inbound address
npm install
npm run dev                    # http://localhost:5173
```

To deploy, import the repo into Vercel or Netlify, set the root to `web/`, and add the three `VITE_*` env vars.
SPA rewrites are already included (`vercel.json`, `public/_redirects`). Remember to update `APP_URL` and the Supabase Auth URLs to the production domain.

### Checks

```bash
cd web && npm run build                       # typecheck + production build
deno test supabase/functions/_shared          # validation rules, HTML→text, signed OAuth state
deno test --allow-env --allow-net supabase/functions/mcp   # OAuth + MCP end-to-end against a mock database
deno test --sloppy-imports web/tests                       # write-off rules, scenarios, mileage, missed write-offs
deno check supabase/functions/*/index.ts      # typecheck the edge functions
```

## Using it

1. Sign in with the magic link, open **Settings**, and click **Connect Gmail**. Then click **Backfill 12 months**.
   Each run handles up to 20 new emails per account (`SYNC_MAX_PER_RUN`). Click again, or let the
   30-minute cron catch up.
2. Copy your **forwarding address** for other inboxes. You can also add a Gmail filter that auto-forwards store emails to it.
3. Use **Add → Take photo** for paper receipts. iPhone HEIC photos need *Settings › Camera › Formats › Most Compatible*.
4. Categorize receipts and line items. Business categories (seeded: *Inventory (COGS)*, *Shipping Supplies*,
   *Office & Software*) roll up into the **Business** total.
5. Export **receipts CSV** or **line items CSV** for your accountant or QuickBooks import. Line items have a
   `woo_sku` field, so you can map store purchases to your own product SKUs and track per-unit cost.

## Accounts

- **Sign up / sign in** with email + password, or a one-time email link. Email addresses are confirmed before first sign-in.
- **Forgot password** emails a reset link that opens *Choose a new password*.
- **Setup guide** (`/welcome`) runs once after sign-up: business description → Gmail → forwarding address → browser extension → first photo.
- **Settings → Account**: change password or email, sign out (or sign out on every device), re-run the setup guide.

## Taxes, inventory and accounting exports

- Every line item gets a **Schedule C line**, **business / personal / mixed** flag and a confidence score from Claude,
  guided by *Settings → Your business*. Older items: **Reports → Taxes → Categorize now**. Edit any item on its receipt.
  These are organizing suggestions, not tax advice.
- **Pack size** turns a 24-count case into 24 units. **Landed cost** spreads each order's tax, shipping and discounts across its items.
- **Reports → Inventory & COGS**: units, spend, average and latest landed cost per Woo SKU, and unmapped inventory items.
- **Reports → Export**: QuickBooks Online bank upload, QuickBooks itemized expenses, Xero bank statement and Xero bills CSVs,
  with an account mapping per tax line and personal items left out by default. Check the columns against your import screen the first time.

## Browser extension

`extension/` is a Manifest V3 Chrome extension that bulk-imports Walmart, Target and Amazon order history from the
user's own signed-in browser. `./extension/build.sh` zips it to `extension/dist/` and copies the zip to
`web/public/receipt-catcher-extension.zip`, which Settings offers as a download (Load unpacked) until it's in the store.
To publish, follow `extension/STORE_LISTING.md` (listing text, permission justifications, screenshots in `extension/store/`,
privacy policy at `/privacy`), then set `VITE_EXTENSION_STORE_URL` and `VITE_CONTACT_EMAIL` in Vercel.

## Claude connector (MCP)

The `mcp` function is a remote MCP server with its own OAuth 2.1 (dynamic client registration, PKCE, rotating refresh
tokens, all stored hashed). Users add it in Claude under **Settings → Connectors → Add custom connector** with
`https://<your-app-domain>/mcp`, then approve on the app's `/oauth/authorize` screen. Tools: `add_receipt`,
`check_imported`, `search_receipts`, `get_receipt`, `spending_summary`, `inventory_costs`, `update_line_item`, and for
sellers `profit_summary`, `product_profit`, `stripe_reconciliation`, `shipping_costs`, `inventory_on_hand`, `get_order`,
`set_sku_cost`.

- The profit tools compute exactly what Reports → Profit shows: `supabase/functions/_shared/profit/` holds generated copies
  of `web/src/lib/{pnl,costs,reconcile,shipping,…}.ts`. After editing those, run `node scripts/sync-profit-lib.mjs`
  (a test fails while the copies are stale) and redeploy `mcp`.

- OAuth discovery must live at the domain root, so `web/vercel.json` (and `public/_redirects`) proxy `/mcp`,
  `/.well-known/oauth-*` and `/oauth/register|token` to the function. **They hardcode the Supabase project ref**; change it if you fork.
- With Claude in Chrome, Claude can open order pages and call `add_receipt` — the same dedupe key as the extension, so nothing is imported twice.
- Settings → Claude lists connected apps; Disconnect revokes their tokens.

## Write-offs and mileage

**Reports → Write-offs** runs the year's line items through that year's IRS rules (`web/src/lib/taxrules.ts`, with sources)
and shows three ways to claim:
- **Conservative:** clear business items only.
- **Balanced:** recommended.
- **Maximum:** everything you can document.

Below the scenarios:
- **Totals by Schedule C line**, side by side for all three scenarios.
- **Missed write-offs**, with one-click fixes you review first:
  - personal items that look like your inventory
  - business supplies marked personal
  - unconfirmed items and mixed-use items without a %
  - de minimis / Section 179 equipment
  - un-logged store trips
  - home office, phone and internet, platform fees, ending inventory
- **Your answers for the year**, used in the calculations.
- **How to claim:** step-by-step directions for each line, including the de minimis election statement text.

**Reports → Mileage** turns store receipts into a mileage log. You set the round-trip distance to each store, review the
suggested trips, and add them to the log. Each trip uses the IRS rate for its date (2026 changed mid-year). Manual trips
can be added too, and the log exports as CSV.

**Updating the rules each year:**
1. Add the new year's figures to `TAX_RULES` once the IRS publishes them (inflation adjustments in Oct–Nov, mileage in December).
2. Run `deno test --sloppy-imports web/tests`.

These are estimates for organizing records, not tax advice.

## Team access

Settings → **Team** lets the account owner invite people (a bookkeeper, assistant or accountant) and choose, per area,
what they can do:

| Area | Covers | Levels |
| --- | --- | --- |
| Receipts | receipts, line items, photos, review queue, snapping | no access / view / edit |
| Reports & taxes | write-offs, mileage, inventory/COGS, exports | no access / view / edit |
| Settings | business description, categories | no access / view / edit |
| Team | inviting people and changing access | no access / manage |

Presets (Bookkeeper, Assistant, Accountant read-only, Admin) fill these in; "Fine-tune" sets each area by hand.
Creating an invite gives a one-time link (valid 7 days) to copy or email. The person opens it, signs up or signs in
**with the invited email**, and accepts. People who belong to more than one account pick one from the account bar under
the top navigation. Gmail and the forwarding address always stay with the owner. Members can set up the phone app /
iPhone Shortcut, the browser extension and the Claude connector for the account they're working in: the connection stores
that account (`api_tokens.account_id`, `oauth_tokens.account_id`) and every request re-checks the member's current access
(Shortcut/extension need receipts edit; Claude tools are filtered by receipts/reports access), so removing a member or
lowering their access takes effect immediately.

Access is enforced in the database: every table and the receipt files bucket check `can_access(owner, area, level)`
in row-level security (migration `team`), invite tokens are stored only as SHA-256 hashes, only the owner can grant or
remove team management, and nobody can change their own access. `process-upload` and `categorize-items` take an optional
`account` (owner id) and check the caller's access before acting on it.

## Receipts overview, stores and items

The Receipts page opens with an **overview** for a chosen period (this month, last 3 months, this year, last year,
last 12 months or all time), and respects the business filter:
- **Headline numbers:** spent, inventory, business expenses, personal and average order, each with the change vs the
  previous period of the same length.
- **To tidy up:** quick links for receipts that need review, receipts not assigned to a business, inventory items
  without a SKU, and spend not yet sorted into business or personal.
- **Spend by month:** stacked by inventory, business, personal and unsorted; hover or tap a month for its numbers.
- **Top stores:** tap one to see its receipts.

Below the overview are three views:
- **Receipts:** the list. Each row shows its item count and business and opens in place to show its items.
- **Stores:** one card per store with spend, orders, average basket, last visit, business share and top items.
  Spellings like "Walmart" and "WALMART.COM" are merged.
- **Items:** every product bought, merged across receipts by Woo SKU, then store SKU, then name. Shows times bought,
  units, spend, average and lowest landed unit cost (and where), last bought, and the purchase history, with search,
  filters and sorting.

Analytics are computed in the browser from `receipts` and the `inventory_lines` view (`web/src/lib/analytics.ts`,
unit-tested).

## Importing receipts (CSV, Excel, PDF)

The **Import** button (right of Snap in the phone tab bar, next to Snap in the desktop header) opens `/import`: pick or
drop CSV, Excel (.xlsx) and PDF files, several at once. Spreadsheets open the importer below (one at a time, with a preview);
PDFs are each uploaded and read as one receipt by process-upload, like Snap. Excel workbooks are read in the browser without
a library (`web/src/lib/xlsx.ts`: zip + XML, first sheet with data, date-formatted cells → YYYY-MM-DD) and converted to CSV;
old binary .xls files get a message to re-save as .xlsx or CSV. CSV/Excel files picked on Snap or shared to the installed app
on Android open the same importer. Presets: **Amazon order history** (Request your data → Retail.OrderHistory CSV: one receipt per order with items,
ASINs as store SKUs, cancelled orders skipped), **bank / card statements** (one receipt per charge; payments, transfers and
deposits skipped; refunds optional; the charge sign is detected; descriptions cleaned to store names), and **any CSV** with
picked columns (one row per purchase, or one row per item grouped by order number). Parsing is in the browser
(`web/src/lib/receiptImport.ts`). Purchases already present (same source row, same order number, or same store + amount within
3 days) are skipped, so re-importing or overlapping with Gmail is safe. Imported items then go through categorize-items.

## Phone

- **Installable app:** a web app manifest plus `public/sw.js`. "Add to Home Screen" (iPhone) or "Install app" (Android)
  gives a full-screen app with a Snap shortcut. The service worker caches nothing, so deploys are live immediately and
  no receipt data stays on the device.
- **Android Share menu:** once installed, Receipt Catcher appears when sharing photos, screenshots or PDFs from any app
  (Photos, Gmail, store apps). Shared files go to `/share-target`; the service worker parks them, and the Snap page
  uploads them.
- **iPhone Shortcut:** Settings → Phone creates a connection code and shows the setup steps. The Shortcut posts the image to
  the `upload-receipt` function (raw JPEG/PNG/WebP/PDF or multipart `file`, `Authorization: Bearer rc_…`), which replies
  in plain text such as "Added to Receipt Catcher: Walmart $42.18".
- **No duplicates:** uploads are named by a fingerprint of the file's contents, so picking or sharing the same photo again
  returns "Already captured".

## Multiple businesses

Settings → **Businesses**: add each business (name, type, optional EIN, what it sells or does). For automatic
assignment, add the cards used for it (last 4 digits only) and the stores that are always for it.
- New receipts are assigned by card first, then by store (a database trigger, so it works for every import route).
  "Apply card/store rules" assigns existing receipts.
- On a receipt, pick its business. With two or more businesses, single items can be allocated to a different
  business than the rest of the receipt.
- **Expense categories per business:** Claude categorizes each item using the description of the business it belongs
  to. Use "Re-check expense categories with Claude" after adding a business or editing what it does.
- Reports has a **Business** picker. Write-offs, mileage, inventory, accounting export and IRS receipt images are
  worked out per business, each with its own answers (home office, inventory counts, store distances). Each sole
  proprietorship files its own Schedule C. S-corps, partnerships and C-corps get a reminder that they file a different return.
- Receipts can be filtered by business or "Not assigned", and Reports warns when receipts aren't assigned yet.

## Inventory and barcode scanner

**Inventory** (top bar, or **Stock** on the phone tab bar) is the master stock record for collectibles: WooCommerce and
the other channels will follow it once channel sync is built (phase 2; design in `docs/inventory/`). Migration
`inventory` adds category templates (die-cast, trading cards, sealed product, Funko, LEGO, comics, other), products,
barcodes and other identifiers, locations, lots and an append-only stock ledger (`stock_movements`). On hand and
average cost are views over the ledger; mistakes are fixed with an adjustment or a count, never by editing history.

**Scan** (`/scan`) works with the phone camera, or with any USB or Bluetooth scanner that types like a keyboard,
or by typing the code:

- **Receive:** scan items into a batch, optionally as one lot with a total price split equally, by what each sells for,
  or with some typed costs. The batch stays on the device until you save.
- **Count:** scan a shelf or tote; saving sets each product's stock at that location to what you counted, and can set
  unscanned items to 0.
- **Look up** and **Buy check:** what is it, how many do you have, and is it worth buying at the asking price
  (from your own sales, or your price; eBay's 13.25% + $0.30 fee as a starting assumption).

Every scan goes through the `product-lookup` function: your own products first, then your receipts, a shared cache,
then UPCitemdb. When one barcode is on several products (a Hot Wheels case mix) or shows chase signs, the scanner asks
you to pick or to **Snap the card** so Claude can read the toy number; the barcode is then remembered for that product.
Scans made offline are queued on the device and sent once, each with its own id, when the connection is back.

Secrets for `product-lookup`: `UPCITEMDB_KEY` (optional; without it the free trial endpoint is used, about 100 lookups
a day) and `LOOKUP_DAILY_LIMIT` (paid lookups and photo reads per account per day, default 300). Team members need the
new **Inventory** permission: view to see stock, edit to scan and count.

**Import from Woo** (`/inventory/import`) builds the inventory from a connected WooCommerce store without changing the
store. The `woo-catalog` function reads every product and variation (50 a page), maps each to the seven details
(brand, MPN, year, collection and series from WooCommerce's own fields and the Google Listings and JTC schema fields),
and the app shows the plan: new products, products you already have (same SKU: linked, blanks filled in) and ones that
need a look. Woo products with no SKU get one made up, and a SKU Woo uses on several products gets `-2`, `-3`… here,
with Woo's SKU kept as a store SKU. Woo's stock becomes the opening stock (a receive at Woo's cost of goods when it has
one, else a count). Each Woo product is linked to its product in `channel_listings` (migration `channel_listings`),
so running the import again skips what's already in. Nothing is pushed back to Woo until the store is switched over.

**Publish** (`/inventory/publish`) sends products from the inventory to a connected WooCommerce or Shopify store
(`channel-publish` function). New products go in as drafts unless you choose to put them on sale. Before adding
anything it looks for the SKU in the store: a match is linked and not changed, so nothing is added twice. For products
already in the store you choose what to send: the price, or the name and description. A barcode shared by several of
your products (a case mix) is left out. **eBay** has no live connection: the page makes a draft-listing CSV to upload
in Seller Hub, for one eBay category at a time. Etsy and Amazon aren't built.

**Shopify** connects in Settings → Sales with a Dev Dashboard app's Client ID and secret (scopes `write_products`,
`write_inventory`, `read_locations`, `read_orders`, and `write_publications` to show products on the Online Store).
Shopify only gives such an app access to stores in its own organization, so letting other sellers connect their stores
needs a public Shopify app with OAuth, which isn't built. Orders older than 60 days need `read_all_orders`. Shopify
stock is written to one location, chosen on the Store sync page. The Admin API version is `SHOPIFY_VERSION` in
`_shared/shopify.ts`; Shopify retires versions after about a year, so move it up at least yearly.

**Store sync** (`/inventory/sync`) switches a WooCommerce or Shopify store over so this app's stock is what the store shows. A
WooCommerce store needs a *Read/Write* key (the page checks the saved key and can replace it; that needs Sales edit too). Switching over
reads the store's stock once: products not yet worked on here take the store's number, products already scanned or
counted here keep theirs. From then on the `channel-sync` function brings store orders in as sales (cancellations put
the stock back) and sends changed stock to the store, turning on the store's stock tracking for each product. The app asks
for a push a few seconds after each stock change, and while a store's **Sync automatically** switch is on a pg_cron job
(migration `channel_sync_schedule`, which needs the `project_url` Vault entry) syncs it every 5 minutes. `channel-sync`
runs with the gateway's JWT check off so the schedule can call it with its own secret; user requests are checked in
the function. Differences, oversells and refused updates are listed on the page.
Store sync doesn't change prices, titles or descriptions. Details: `docs/inventory/04-channel-sync.md`.

## Profit: sales, cost of goods and inventory on hand

Connect where you sell in **Settings → Sales** and **Reports → Profit** shows what you actually make, built from your receipts.

- **WooCommerce:** create a *Read* REST API key (WooCommerce → Settings → Advanced → REST API) and paste the store address, key and
  secret. The `sales-sync` function checks the key, stores it encrypted in Vault (`sales_secret_set/get`, service role only) and copies
  every order by id (a few pages per call), then on each sync the orders changed since the last one plus the product catalog with SKUs and stock. Fees come from the payment plugin's
  order notes (Stripe, WooPayments, PayPal, Square…). Stores re-sync when Profit opens if the last sync is over an hour old, or with
  **Sync now**. Store addresses must be public https sites; redirects are re-checked.
- **eBay, Etsy, Shopify or any CSV:** imported in the browser. eBay's transaction report brings fees, refunds and shipping labels;
  Etsy's order-items file and Shopify's orders export bring sales; *Other* lets you pick the columns. Re-importing the same orders
  updates them.
- **Stripe (source of truth for money):** paste a *restricted* key with Read on Charges and Refunds and on Balance (full secret
  keys are refused). `payments-sync` imports the account's charge history, then charges, refunds and disputes since the last sync,
  with Stripe's actual fee, into `payments`. Each charge is matched to its WooCommerce order by the transaction id Woo saves
  (`ch_…`/`pi_…`), else the `order_id` in the charge metadata (checked against the store's `site_url`). A matched order takes
  Stripe's amount, refunds, fee and outcome; it keeps its items (for cost of goods) and sales tax. Charges with no store order count
  as sales of their own. **Checked against Stripe** on the Profit tab lists charges with no order, Stripe-paid orders with no charge,
  amount differences and status disagreements. Logic: `web/src/lib/reconcile.ts`, `supabase/functions/_shared/stripe.ts`;
  migration `20261015152151_payments.sql`.
- **Easyship (shipping costs):** paste an API access token (shipment read). `shipping-sync` imports every shipment's label cost
  (bought labels only; voided or cancelled labels cost nothing), courier, tracking number and the store order number it was
  bought for into `shipments`. Labels are matched to orders by that number (WooCommerce orders first), after Stripe's corrections.
  Label costs count as a "Shipping labels" expense (receipts from Easyship are then left out so they aren't counted twice), and
  **Shipping vs. Easyship labels** on the Profit tab compares what customers paid for shipping against label cost and lists
  orders that lost money on shipping, refunded orders already shipped, labels with no order, and paid orders with no label (only
  for channels that ship with Easyship). Logic: `web/src/lib/shipping.ts`, `supabase/functions/_shared/easyship.ts`; migration
  `20261015173704_shipping.sql`.
- Only order totals, dates, SKUs and product names are kept — never buyer names, emails, addresses or card details.

Profit = sales (items + shipping, without sales tax) − refunds − cost of goods − fees − business expenses on receipts − mileage.
Cost of goods is units sold × each SKU's average landed cost across everything bought with that SKU, so purchases need the SKU they
sell under: **Match purchases to products** suggests SKUs from the store catalog and sold items. The tab also shows profit per
product, the Schedule C lines (1, 2, 4, 10 and 41), and inventory on hand (bought − sold per SKU at cost, next to the store's own
stock count); one click saves the year-end inventory and fees into Write-offs. Home shows this month's profit once sales are connected.

Tables: `sales_channels`, `sales_orders`, `sales_lines`, `sales_products` (migration `20261015132707_sales.sql`), in the *Reports*
area for team access. Pure logic and tests: `web/src/lib/pnl.ts`, `salesImport.ts`, `skuMatch.ts`, `supabase/functions/_shared/woo.ts`.

### Cost of goods: product lines and SKU costs

Reseller receipts rarely name the exact item ("Hot Wheels single pack – styles may vary"), so each product sold is costed
from the most specific source available (`web/src/lib/costs.ts`):

1. **Your cost** for that SKU (`sku_costs`): set inline in *Profit by product*, or upload/paste a `sku,cost` CSV.
2. **The store's cost**, when WooCommerce keeps one (its cost-of-goods field, or the `_wc_cog_cost` / `_alg_wc_cog_cost` meta
   of common cost plugins), synced into `sales_products.cost`.
3. **Receipts tagged** with the SKU (`line_items.woo_sku`): their average landed cost.
4. **Its product line** (`cost_pools`): the first line whose *store product words* match the product's name (or a SKU pinned to
   a line). A line's unit cost is its own `unit_cost` if typed, else the average landed cost per unit of untagged inventory
   receipts matching its *receipt words*. *Suggest product lines* proposes common lines (Car Culture, Monster Jam, M2,
   Matchbox Moving Parts, Hot Wheels mainline…) found in both your receipts and your store.

Setting a SKU's cost later simply replaces its product-line cost. Inventory on hand counts tagged SKUs by bought − sold,
product lines by their purchases − units sold from that line, and SKUs costed by your/store cost by the store's own stock.
Migration `20261015182418_costs.sql`.

## Receipt images for the IRS

Every receipt has **Download for IRS (JPG)**, and Reports → Export has **Receipt images for the IRS**, which downloads a
year as a ZIP. Each JPG is a US-letter page (150 dpi) with the store, date, order number, payment (last 4 only),
each item with its business use, and the totals. Below that is the **original document exactly as captured**: the
photo, the email, or the text of the store's order page. Long receipts continue onto more pages, and original PDFs are
included unchanged. The ZIP holds folders of at most 40 files (the IRS Document Upload Tool takes JPG/PNG/PDF,
15 MB each, 40 per upload), plus `index.csv` and a README. Everything is drawn in the browser; nothing is uploaded.

Receipts aren't sent with a tax return. Keep them, and send only what an IRS letter or auditor asks for.

## Getting in-store receipts by email

- **Target:** In-store purchases linked to your Target Circle account appear in the app's purchase history. Target can email receipts at checkout, and those emails are picked up by Gmail sync.
- **Walmart:** Paying with Walmart Pay or a card linked to your Walmart account puts receipts in the app. You can share them to your email or forwarding address.
- **Everything else:** Use the photo upload.

## Extending

- **More stores:** set `RECEIPT_SENDERS=walmart.com,target.com,...` on the functions.
- **Different inbound provider** (SendGrid, Mailgun, Cloudflare Email Workers): adapt the payload parsing in `inbound-email/index.ts`.
- **QuickBooks / Xero push:** add a function that reads `receipts` where `status = 'ready'` and posts expenses.
- **Server-side portal scraping** (logging in to store accounts from a server) was deliberately left out: it breaks often,
  trips bot detection and needs stored passwords. The browser extension reads order pages from the user's own signed-in browser instead,
  at a slow, user-started pace. If a store changes its order pages, update the link patterns in `extension/stores.js`.

## Security notes

- **Row-level security everywhere.** Every table and the receipt-files bucket check `can_access(owner, area, level)`,
  so people only see their own account or what an owner shared with them (see Team access).
- **Two-step sign-in (TOTP).** Settings → Two-step sign-in. Once on, the database (restrictive `two-step sign-in`
  policies) and every edge function refuse sessions that skipped the code — a stolen password alone opens nothing,
  including the Claude connector consent and extension codes. Owners can require it for their whole team.
- **Confirm it's you.** Changing email, connecting Gmail or Claude, making an extension code, giving someone team
  management and turning off two-step sign-in ask for the 6-digit code (or password) again. This is a client-side
  guard against a computer left signed in; the server-side protections above don't depend on it.
- **Gmail refresh tokens live in Supabase Vault**, encrypted with a key kept outside the database. Only the
  service role can read them (`gmail_token_get`); disconnecting deletes the secret.
- **Short-lived file links.** Receipt photos/PDFs are private; the app signs 5-minute links and renews them while a
  receipt is open.
- **Security headers** (`vercel.json`, `public/_headers`): a strict Content-Security-Policy (scripts only from this
  site, plus WebAssembly for the barcode reader; data only to Supabase), no framing, HSTS, nosniff, a strict referrer policy and a locked-down permissions policy.
  If you move Supabase projects, update the project URL in the CSP.
- Extension codes, Claude connector tokens and invite links are random tokens stored only as SHA-256 hashes.
- Extraction never stores full card numbers; the model is told to keep only "Visa ending 1234".
