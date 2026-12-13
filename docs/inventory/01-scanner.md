# Module 1: Barcode scanner

[← Overview](README.md)

## Scope

**In:**
- Scanning with the phone camera inside the installed web app. No native app is needed.
- Bluetooth and USB scanners in keyboard mode (HID "keyboard wedge"). These work on phone, tablet and desktop.
- Barcode types:
  - UPC-A and UPC-E
  - EAN-13 and EAN-8
  - ITF-14 (cases)
  - Code 128 and Code 39 (store and warehouse labels)
  - QR and Data Matrix, including GS1 Digital Link
  - EAN-5 and EAN-2 add-ons (comics: issue, cover and printing). Only the WebAssembly decoder reads these, so it is used for comics.
  - Barcodes on grading slab labels (PSA, CGC, BGS…), read as cert numbers
- Four modes:
  - **Receive:** add stock.
  - **Count:** cycle count.
  - **Lookup:** look only, change nothing.
  - **Pull:** remove stock for a sale, damage or personal use.
  - **Buy check:** scan in a store or at a show, type the asking price, and see comps, profit after fees and what you
    already own. Nothing is saved unless you tap **Bought it** (see [collectibles](00-collectibles.md)).
  - **Show mode:** fast in-person selling at a table. The price comes from the listing, you can take a discount, and
    payment is recorded as cash, card or trade. Works offline.
  - **Receive into a lot:** scans attach to an acquisition so the lot's total cost can be spread across the items.
- Running quantity per scan, a batch summary, and undo.
- An offline queue. You can scan in a storage unit with no signal, and the scans sync when you are back online.
- Printing your own SKU labels (Code 128) for items with no barcode or a shared barcode.

**Out (for now):** reading many barcodes at once in one frame, native iOS or Android apps, and RFID.

## Camera first

The phone camera is the main way to scan. USB and Bluetooth scanners are supported, but the camera path must be fast
and reliable without them.

- **One decoder everywhere.** A ZXing-C++ WebAssembly decoder is the default on every phone. Using one decoder gives
  the same results on iPhone and Android, and reads UPC/EAN add-ons. The browser's built-in `BarcodeDetector` is used
  only as a faster first try where it exists. The decoder loads when the app opens, so the first scan isn't slow.
- **Reads glossy blisters and small cards:**
  - It decodes the center region first, then the full frame.
  - It tries several image sizes and inverted contrast.
  - It reads continuously at about 10–15 frames a second.
  - Focus is continuous, and you can tap to focus. The torch can stay on through a session.
- **One-handed use:**
  - The shutter-free scan area fills the top half of the screen.
  - Controls sit within thumb reach at the bottom.
  - A successful read gives a vibration (Android) and a sound (both), plus a green flash.
  - Each scan card shows for about 1.5 s, then the camera is ready for the next one, with no tapping needed.
- **Barcode + photo in one pass.** When the barcode is ambiguous or not found, the same camera view takes the photo
  for Claude, without switching screens. Each read also keeps a still frame, so "snap the card" can often use the frame
  just captured.
- **Speed target:** under 1 s from pointing the camera to the confirm card for a product you already have, on a
  mid-range phone.
- **Testing:** a fixture set of real photos (blister cards, slabs, comics with add-ons, Funko boxes, low light, glare),
  run through the decoder in CI. On-device checks on iPhone Safari (installed app) and Android Chrome before each
  release.

**USB and Bluetooth scanners (secondary):**
- They work as keyboards. A Bluetooth scanner paired to the phone types into the scanner screen. On a desktop, a USB
  scanner works the same way, for scanning at a desk.
- **iPhone keyboard:** when a Bluetooth scanner is connected, iOS hides the on-screen keyboard. The scanner screen
  shows a "Type code" button that briefly disconnects focus so you can still type.
- **Prefix and suffix:** the scanner should send Enter after each code (most do by default). Settings → Phone shows a
  scan-to-configure barcode for common scanners, plus a test box that confirms the scanner is being read.

## How scanning works

```
camera frame / HID keystrokes
        │
        ▼
 decode ──▶ normalize ──▶ validate ──▶ dedupe ──▶ resolve (module 2) ──▶ confirm card ──▶ movement queued
```

- **Decode, camera:**
  - Use the browser's built-in `BarcodeDetector` where it exists (Chrome on Android).
  - Elsewhere, including iPhone Safari, fall back to a ZXing WebAssembly decoder (about 1 MB, loaded only when the
    scanner opens).
  - The rear camera runs at 1280×720 with continuous focus, tap-to-focus, and a torch toggle when the camera has one.
- **Decode, HID scanner:**
  - A hidden input with focus catches the scanner's keystrokes.
  - It treats a burst of at least 6 characters typed less than 30 ms apart, ending in Enter or Tab, as one scan.
  - Normal typing in other fields is left alone.
- **Normalize:**
  - UPC-E is expanded to UPC-A.
  - UPC-A and EAN are converted to GTIN-14 for storage.
  - The code is also stored exactly as scanned.
  - GS1 Application Identifiers in Code 128 or Data Matrix are parsed: (01) GTIN, (10) lot, (21) serial.
- **Validate:**
  - The check digit is verified for GTINs.
  - A bad check digit shows "Rescan" and is never saved.
- **Dedupe:**
  - The same code within 1.5 s is ignored, because cameras re-read the same barcode many times.
  - In Receive mode, a deliberate re-scan, or tapping **+1**, adds one more.
- **Queue:**
  - Each confirmed scan becomes a pending movement in IndexedDB, with its own client id (a UUID).
  - The queue sends pending movements to the server, which inserts each one only once by that id. Retrying is therefore
    always safe.

## Screens

### Scan (Receive mode)

```
┌──────────────────────────────────────┐
│ ◀  Receive            📍 Tote B-3  ▾ │  ← mode + destination location
├──────────────────────────────────────┤
│ ┌──────────────────────────────────┐ │
│ │                                  │ │
│ │        [ camera viewfinder ]     │ │
│ │      ───────────────────────     │ │  ← aiming line, green flash on read
│ │                                  │ │
│ └──────────────────────────────────┘ │
│  🔦 Torch   ⌨ Type code   📷 Photo   │
├──────────────────────────────────────┤
│ ✔ Hot Wheels '71 Datsun 510          │  ← last scan card
│   UPC 0 27084 04938 1 · MPN HKG47    │
│   Cost $1.07 (Walmart 12/02)         │
│   Condition [New ▾]   Qty [ − 3 + ]  │
├──────────────────────────────────────┤
│ This batch: 14 items · 9 products    │
│ [ Review batch ]        [ Done ]     │
└──────────────────────────────────────┘
```

### One barcode matches several products

Common with die-cast assortments, where every car in a case shares one UPC.

```
┌──────────────────────────────────────┐
│ This barcode matches 8 products      │
│ UPC 0 27084 04938 1 (Hot Wheels      │
│ Mainline assortment)                 │
├──────────────────────────────────────┤
│ 📷 Snap the card to pick for me      │  ← Claude reads toy # / name off the card
├──────────────────────────────────────┤
│ ○ '71 Datsun 510      HKG47   ×2 own │
│ ○ Nissan Skyline GT-R HKK02          │
│ ○ Porsche 911 GT3     HKH58   ×1 own │
│ …                                    │
│ ＋ New product with this barcode     │
└──────────────────────────────────────┘
```

The choice is remembered for this batch. If the next 10 scans are the same UPC, it asks once and offers
**Same as last**.

### Not found

```
┌──────────────────────────────────────┐
│ Not found: 0 12345 67890 5           │
│ [ 📷 Photo the product ]  ← Claude    │
│ [ Type the name ]                    │
│ [ Search eBay / Amazon by keywords ] │
└──────────────────────────────────────┘
```

### Count mode

- Scan everything in a location.
- When done, a variance table compares **expected vs counted** for each product.
- Each line can be accepted or rejected. Accepted lines post `count` movements.
- Products that are expected but were not scanned are listed as possibly missing.

### Review batch

- A list of every queued movement, editable (quantity, condition, location, cost) and removable before submitting.
- Shows the sync status of each one: queued, sent or failed.

### Buy check

```
┌──────────────────────────────────────┐
│ ◀  Buy check                         │
├──────────────────────────────────────┤
│ Hot Wheels '71 Datsun 510 · HKG47    │
│ ⚠ Looks like a Treasure Hunt (flame  │
│   logo on card). Confirm?  [Yes][No] │
├──────────────────────────────────────┤
│ Asking   [ $1.25 ]                   │
│ Sells for  $6.50–$9.00 (eBay, 30 d)  │
│ After fees & shipping   ≈ $4.10      │
│ Profit ≈ $2.85 · You own 0           │
│ Sells in ~ 9 days (12 sold, 30 d)    │
├──────────────────────────────────────┤
│ [ Skip ]                [ Bought it ]│
└──────────────────────────────────────┘
```

## Data and API

- **Client:** `web/src/lib/barcode.ts`, pure and tested. It handles check digits, UPC-E expansion, GTIN-14 conversion,
  GS1 AI parsing and HID burst detection.
- **Client:** `web/src/lib/scanQueue.ts`. It stores pending movements in IndexedDB and replays them, keyed by `client_id`.
- **Server:** the movements are written by the `inventory-scan` edge function (module 3), which first calls the resolver
  (module 2).
- **Permissions:** the new team area `inventory` at the `edit` level.

## Risks

- **iPhone camera:** iOS Safari has no `BarcodeDetector`, so the WebAssembly fallback is required there. On low light and
  glossy blister packs it reads less reliably, which is why a HID scanner is recommended for volume.
- **Camera permission:** it is lost if the app is opened from a different URL. The scanner must stay inside the
  installed app.
- **Storage:** the service worker caches nothing today. Scans are queued in IndexedDB, which is separate from that cache,
  and nothing personal is stored. The queue only holds scans until they reach the server.
