// GENERATED from web/src/lib/barcode.ts by scripts/sync-profit-lib.mjs — edit the original, then re-run the script.
// Barcode handling for the inventory scanner: check digits, UPC-E expansion, GTIN-14 storage form, GS1 element
// strings, comic add-ons and telling a keyboard-wedge scanner (USB/Bluetooth) apart from typing. Pure; tested in
// web/tests/barcode_test.ts.

export type Symbology = "upc_a" | "upc_e" | "ean_13" | "ean_8" | "itf_14" | "code_128" | "code_39" | "qr" | "data_matrix" | "unknown";

export interface ParsedCode {
  /** Exactly what the scanner read. */
  raw: string;
  /** 14-digit GTIN when the code is a valid UPC/EAN/ITF-14 (or carries AI 01); this is what's stored. */
  gtin: string | null;
  /** 2- or 5-digit add-on (comics: issue, cover, printing). */
  addon: string | null;
  /** GS1 lot (10) and serial (21), when present. */
  lot: string | null;
  serial: string | null;
  /** Anything that isn't a GTIN: a store or custom SKU label, a slab cert number, a location label. */
  text: string | null;
  /** The digits had the right length for a GTIN but the check digit was wrong: ask for a rescan. */
  badCheckDigit: boolean;
}

/** GS1 mod-10 check digit for the digits before it. */
export function checkDigit(body: string): number {
  let sum = 0;
  for (let i = 0; i < body.length; i++) {
    const d = body.charCodeAt(body.length - 1 - i) - 48;
    sum += d * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

export function validGtin(digits: string): boolean {
  if (!/^\d{8}$|^\d{12,14}$/.test(digits)) return false;
  return checkDigit(digits.slice(0, -1)) === Number(digits[digits.length - 1]);
}

/** UPC-E (8 digits, number system 0 or 1) → UPC-A (12 digits). Null when it isn't a UPC-E. */
export function expandUpcE(upce: string): string | null {
  if (!/^[01]\d{7}$/.test(upce)) return null;
  const ns = upce[0];
  const d = upce.slice(1, 7);
  const check = upce[7];
  const last = d[5];
  let body: string;
  if (last <= "2") body = `${d[0]}${d[1]}${last}0000${d[2]}${d[3]}${d[4]}`;
  else if (last === "3") body = `${d[0]}${d[1]}${d[2]}00000${d[3]}${d[4]}`;
  else if (last === "4") body = `${d[0]}${d[1]}${d[2]}${d[3]}00000${d[4]}`;
  else body = `${d[0]}${d[1]}${d[2]}${d[3]}${d[4]}0000${last}`;
  const upca = `${ns}${body}${check}`;
  return validGtin(upca) ? upca : null;
}

/** Any valid UPC-A / EAN-13 / EAN-8 / GTIN-14 (or UPC-E) → GTIN-14. */
export function toGtin14(digits: string): string | null {
  if (/^\d{8}$/.test(digits)) {
    // 8 digits is either EAN-8 or UPC-E. UPC-E wins when it expands to a valid UPC-A.
    const upca = expandUpcE(digits);
    if (upca) return upca.padStart(14, "0");
  }
  if (!validGtin(digits)) return null;
  return digits.padStart(14, "0");
}

/** GTIN-14 → the form printed under the barcode: 12-digit UPC for US/Canada codes, else EAN-13 (or GTIN-14 for cases). */
export function displayGtin(gtin14: string): string {
  if (gtin14.startsWith("00")) {
    const upc = gtin14.slice(2);
    return `${upc[0]} ${upc.slice(1, 6)} ${upc.slice(6, 11)} ${upc[11]}`;
  }
  if (gtin14.startsWith("0")) return gtin14.slice(1);
  return gtin14;
}

const GS = "\u001d";
// Fixed-length application identifiers we may meet before a variable one.
const FIXED: Record<string, number> = { "00": 18, "01": 14, "02": 14, "11": 6, "12": 6, "13": 6, "15": 6, "16": 6, "17": 6 };

/** GS1 element string (from Code 128 / Data Matrix, with FNC1 as GS or a "]C1"/"]d2" prefix) → its AIs. */
export function parseGs1(input: string): Record<string, string> | null {
  let s = input.replace(/^\](C1|d2|Q3|e0)/, "");
  if (s.startsWith("(")) {
    // Human-readable form: (01)00027084049381(21)ABC
    const out: Record<string, string> = {};
    const re = /\((\d{2,4})\)([^(]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) out[m[1]] = m[2];
    return Object.keys(out).length ? out : null;
  }
  if (!/^(0[0-2]|1[0-7]|10|21)/.test(s)) return null;
  const out: Record<string, string> = {};
  while (s.length) {
    const ai = s.slice(0, 2);
    if (FIXED[ai]) {
      out[ai] = s.slice(2, 2 + FIXED[ai]);
      s = s.slice(2 + FIXED[ai]);
    } else if (ai === "10" || ai === "21") {
      const end = s.indexOf(GS);
      out[ai] = end < 0 ? s.slice(2) : s.slice(2, end);
      s = end < 0 ? "" : s.slice(end + 1);
    } else {
      break; // an AI we don't read: stop rather than misparse
    }
    if (s.startsWith(GS)) s = s.slice(1);
  }
  return Object.keys(out).length ? out : null;
}

/** Everything the scanner might hand us → what it means. */
export function parseScan(input: string): ParsedCode {
  const raw = input.trim();
  const base: ParsedCode = { raw, gtin: null, addon: null, lot: null, serial: null, text: null, badCheckDigit: false };
  if (!raw) return base;

  // GS1 Digital Link QR: https://id.example.com/01/00027084049381/21/XYZ
  const link = raw.match(/^https?:\/\/[^/]+\/(?:.*\/)?01\/(\d{8,14})(?:\/10\/([^/?]+))?(?:\/21\/([^/?]+))?/);
  if (link) {
    const gtin = toGtin14(link[1]);
    return { ...base, gtin, lot: link[2] ? decodeURIComponent(link[2]) : null, serial: link[3] ? decodeURIComponent(link[3]) : null, badCheckDigit: !gtin };
  }

  const gs1 = raw.includes(GS) || /^\]/.test(raw) || /^\(\d{2}\)/.test(raw) ? parseGs1(raw) : null;
  if (gs1?.["01"]) {
    const gtin = toGtin14(gs1["01"]);
    return { ...base, gtin, lot: gs1["10"] ?? null, serial: gs1["21"] ?? null, badCheckDigit: !gtin };
  }

  // UPC/EAN with an add-on, as decoders report it: "012345678905 12345", "01234567890512345" or with a dash.
  const withAddon = raw.match(/^(\d{12,13})[\s-]?(\d{2}|\d{5})$/);
  if (withAddon && validGtin(withAddon[1])) {
    return { ...base, gtin: toGtin14(withAddon[1]), addon: withAddon[2] };
  }

  const digits = raw.replace(/[\s-]/g, "");
  if (/^\d+$/.test(digits) && [8, 12, 13, 14].includes(digits.length)) {
    const gtin = toGtin14(digits);
    if (gtin) return { ...base, gtin };
    // 8 digits that aren't a valid code may be a store or slab number; longer ones are a misread.
    if (digits.length !== 8) return { ...base, badCheckDigit: true };
  }
  return { ...base, text: raw };
}

/** Comic add-on (5 digits): issue number, cover variant and printing. */
export function comicAddon(addon: string): { issue: number; cover: number; printing: number } | null {
  if (!/^\d{5}$/.test(addon)) return null;
  return { issue: Number(addon.slice(0, 3)), cover: Number(addon[3]), printing: Number(addon[4]) };
}

/**
 * Tells a keyboard-wedge scanner from a person typing: scanners send a burst of characters a few ms apart,
 * then Enter or Tab. Feed it every keydown; it returns the code when a burst ends.
 */
export class WedgeDetector {
  private buf = "";
  private last = 0;
  private fast = true;
  constructor(private readonly maxGapMs = 35, private readonly minLength = 6) {}

  /** Returns the scanned code on Enter/Tab after a fast burst, else null. */
  key(key: string, at: number): string | null {
    if (key === "Enter" || key === "Tab") {
      const code = this.buf;
      const ok = this.fast && code.length >= this.minLength;
      this.reset();
      return ok ? code : null;
    }
    if (key.length !== 1) return null;
    if (this.buf && at - this.last > this.maxGapMs) {
      // A slow key: this is typing. Start over from this key.
      this.buf = "";
      this.fast = true;
    }
    this.buf += key;
    this.last = at;
    return null;
  }

  reset() {
    this.buf = "";
    this.fast = true;
    this.last = 0;
  }
}

/** Ignores the same code read again within `windowMs` (cameras read one barcode many times a second). */
export class RepeatFilter {
  private lastCode = "";
  private lastAt = -Infinity;
  constructor(private readonly windowMs = 1500) {}
  accept(code: string, at: number): boolean {
    const repeat = code === this.lastCode && at - this.lastAt < this.windowMs;
    this.lastCode = code;
    this.lastAt = at;
    return !repeat;
  }
  clear() {
    this.lastCode = "";
    this.lastAt = -Infinity;
  }
}
