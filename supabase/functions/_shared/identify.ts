// Reads a photo of a collectible (blister card, slab, box, comic) with Claude and returns what identifies it: the
// printed number that tells apart products sharing one barcode (toy #, card #, box #), the variant, and any chase
// signs. Prompts come from category_templates, so a new collectible type needs no code.
import Anthropic from "npm:@anthropic-ai/sdk";
import { bytesToBase64, env, UserError } from "./utils.ts";
import type { Candidate } from "./profit/lookup.ts";
import { normalizeYear } from "./profit/inventory.ts";

export interface Template {
  key: string;
  name: string;
  fields: { key: string; label: string }[];
  conditions: string[];
  id_label: string | null;
  photo_hint: string;
}

export interface PhotoRead {
  is_collectible: boolean;
  template: string;
  brand: string;
  manufacturer: string;
  collection: string;
  series: string;
  year: string;
  title: string;
  mpn: string;
  variant: string;
  is_chase: boolean;
  chase_signals: string[];
  condition: string;
  grader: string;
  grade: string;
  cert: string;
  attributes: { key: string; value: string }[];
  confidence: number;
  notes: string;
}

export const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function schema(templates: Template[]) {
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "is_collectible", "template", "brand", "manufacturer", "collection", "series", "year", "title", "mpn", "variant", "is_chase", "chase_signals", "condition",
      "grader", "grade", "cert", "attributes", "confidence", "notes",
    ],
    properties: {
      is_collectible: { type: "boolean", description: "False if the photo shows no product (a receipt, a shelf, a blur)." },
      template: { type: "string", enum: templates.map((t) => t.key) },
      brand: { type: "string", description: "Brand as printed, e.g. Hot Wheels, Matchbox, Pokémon, Funko. \"\" if unreadable." },
      manufacturer: {
        type: "string",
        description: "Company that makes it, as printed in the legal line or logo (e.g. Mattel for Hot Wheels and Matchbox, Funko, The LEGO Group). \"\" if not printed or clear.",
      },
      collection: {
        type: "string",
        description: "Product line or collection within the brand as printed, e.g. Mainline, Car Culture, Premium, Boulevard, Team Transport, Pop! Animation, Scarlet & Violet. \"\" if not shown.",
      },
      series: {
        type: "string",
        description: "Series name and number as printed, e.g. \"HW J-Imports 3/10\", \"Jay Leno's Garage\". \"\" if not shown.",
      },
      year: { type: "string", description: "Four-digit year printed on the package (copyright or series year), else \"\". Never guess." },
      title: {
        type: "string",
        description: "Short product name a collector would search for, e.g. \"'71 Datsun 510\", \"Charizard ex 125/197\". No brand prefix, no condition.",
      },
      mpn: {
        type: "string",
        description: "The distinguishing printed number for this type (the template's id number: toy #, card #, box #, set #, issue #) exactly as printed, e.g. HKG47, 125/197, 01. \"\" if not visible.",
      },
      variant: { type: "string", description: "Variant if any: Treasure Hunt, Super Treasure Hunt, Chase, Holo, Reverse Holo, numbered parallel, error… else \"\"." },
      is_chase: { type: "boolean", description: "True only when chase signs are clearly visible." },
      chase_signals: { type: "array", items: { type: "string" }, description: "Each visible sign of a chase or rare variant, in a few words. Empty if none." },
      condition: { type: "string", description: "Best match from the template's condition scale, or \"\" if you can't judge." },
      grader: { type: "string", description: "Grading company on a slab label (PSA, BGS, CGC, SGC…), else \"\"." },
      grade: { type: "string", description: "Grade on the slab label, e.g. 10, 9.5, else \"\"." },
      cert: { type: "string", description: "Certification number on the slab label, else \"\"." },
      attributes: {
        type: "array",
        description: "Values for the template's fields that are readable on the package.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["key", "value"],
          properties: { key: { type: "string" }, value: { type: "string" } },
        },
      },
      confidence: { type: "number", description: "0–1: how sure you are this identifies the exact product and variant." },
      notes: { type: "string", description: "Anything the reseller should check, in one sentence, else \"\"." },
    },
  };
}

function system(templates: Template[]): string {
  const lines = templates.map((t) =>
    `- ${t.key} (${t.name}): ${t.photo_hint}\n  Fields: ${t.fields.map((f) => `${f.key} = ${f.label}`).join("; ") || "none"}\n  Condition scale: ${t.conditions.join(" | ")}${t.id_label ? `\n  Distinguishing number: ${t.id_label}` : ""}`
  ).join("\n");
  return `You identify collectibles for a reseller from photos of the item in its packaging (front or back of a card, a box, a graded slab).
Read only what is printed or clearly visible. Never guess a number you can't read: leave it "".
The reseller needs, for every item: name, brand, manufacturer, collection, series, year and MPN (the printed product number). Fill each one you can read; leave the rest "" so the reseller is asked for them.
Many die-cast cases print one UPC on every car, so the toy number printed small on the card (front or back) is what identifies the exact car: look for it carefully.
Chase variants are worth many times the common version. Report every visible chase sign, but set is_chase only when the signs are clear.

Collectible types:
${lines}`;
}

let client: Anthropic | null = null;

export async function readPhoto(
  photos: { mime: string; bytes: Uint8Array }[],
  templates: Template[],
  hint?: { barcodeTitle?: string; candidates?: string[] },
): Promise<PhotoRead> {
  client ??= new Anthropic({ apiKey: env("ANTHROPIC_API_KEY") });
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const p of photos) {
    if (!IMAGE_TYPES.has(p.mime)) throw new UserError("Use a JPEG, PNG or WebP photo.");
    content.push({ type: "image", source: { type: "base64", media_type: p.mime as "image/jpeg", data: bytesToBase64(p.bytes) } });
  }
  content.push({
    type: "text",
    text: [
      hint?.barcodeTitle && `The barcode on this item is listed as: ${hint.barcodeTitle}`,
      hint?.candidates?.length && `Products in the reseller's inventory with this barcode (pick the one shown, if any):\n${hint.candidates.map((c) => `- ${c}`).join("\n")}`,
      "Identify this item.",
    ].filter(Boolean).join("\n\n"),
  });

  const response = await client.beta.messages.create({
    model: Deno.env.get("CLAUDE_MODEL") || "claude-opus-5-5",
    max_tokens: 4000,
    system: system(templates),
    betas: ["server-side-fallback-2026-07-01"],
    // deno-lint-ignore no-explicit-any
    fallbacks: "default" as any,
    output_config: {
      effort: "low",
      format: { type: "json_schema", schema: schema(templates) as unknown as Record<string, unknown> },
    },
    messages: [{ role: "user", content }],
  });
  if (response.stop_reason === "refusal") throw new UserError("The photo couldn't be read.");
  const block = response.content.find((b) => b.type === "text");
  if (!block || block.type !== "text") throw new UserError("The photo reader returned nothing. Try again.");
  return JSON.parse(block.text) as PhotoRead;
}

/** A photo read → a lookup candidate (fields left "" by Claude stay empty). */
export function photoCandidate(r: PhotoRead, gtin: string | null): Candidate | null {
  if (!r.is_collectible || !r.title.trim()) return null;
  const s = (v: string) => (v.trim() ? v.trim().slice(0, 200) : null);
  const c: Candidate = {
    gtin,
    title: r.title.trim().slice(0, 200),
    brand: s(r.brand),
    mpn: s(r.mpn),
    template: r.template,
    variant: s(r.variant),
    isChase: r.is_chase,
    chaseSignals: r.chase_signals.filter((x) => x.trim()).slice(0, 6),
    condition: s(r.condition),
    grade: r.grader.trim() && r.grade.trim() ? { grader: r.grader.trim(), grade: r.grade.trim(), cert: r.cert.trim() } : null,
    attributes: {
      ...Object.fromEntries(r.attributes.filter((a) => a.key && a.value).map((a) => [a.key.slice(0, 40), a.value.slice(0, 120)])),
      ...Object.fromEntries(
        ([["manufacturer", r.manufacturer], ["collection", r.collection], ["series", r.series], ["year", normalizeYear(r.year)]] as const)
          .filter(([, v]) => v && v.trim()).map(([k, v]) => [k, v.trim().slice(0, 120)]),
      ),
    },
    sources: {},
    confidence: Math.max(0, Math.min(1, r.confidence)),
  };
  for (const f of ["title", "brand", "mpn", "template", "variant", "condition"] as const) if (c[f]) c.sources[f] = "claude";
  for (const k of ["manufacturer", "collection", "series", "year"]) if (c.attributes?.[k]) c.sources[k] = "claude";
  return c;
}
