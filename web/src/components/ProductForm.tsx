import { useEffect, useMemo, useRef, useState } from "react";
import type { Candidate } from "../lib/lookup";
import { ATTRIBUTE_CORE_KEYS, CORE_FIELDS, coreValues, manufacturerFor, missingCore, normalizeYear, suggestSku, type CoreKey, type CoreValues } from "../lib/inventory";
import { createProduct, type NewProduct, type Product, type Template } from "../lib/inventoryData";
import { displayGtin } from "../lib/barcode";

const SOURCE_LABEL: Record<string, string> = {
  own: "your inventory", store: "your store", receipt: "your receipts", cache: "barcode database", upcdb: "barcode database",
  claude: "the photo", manual: "typed", brand: "the brand",
};

const CORE_ATTR = new Set<string>(ATTRIBUTE_CORE_KEYS);

/**
 * New product after a scan. The seven details (name, brand, manufacturer, collection, series, year, MPN) come first,
 * filled from the lookup; any still blank are highlighted and the first one is focused so the user is asked for it.
 */
export default function ProductForm({ templates, candidate, gtin, takenSkus, onSaved, onCancel, onSnap }: {
  templates: Template[];
  candidate?: Candidate | null;
  gtin?: string | null;
  takenSkus: Set<string>;
  onSaved: (p: Product) => void;
  onCancel: () => void;
  /** Takes a photo of the card and returns what Claude read, to fill the blanks. */
  onSnap?: () => Promise<Candidate | null>;
}) {
  const c = candidate;
  const [core, setCore] = useState<CoreValues>(() => {
    const v = coreValues(c ?? {});
    if (!v.manufacturer) v.manufacturer = manufacturerFor(v.brand);
    return v;
  });
  const [coreSource, setCoreSource] = useState<Partial<Record<CoreKey, string>>>(() => {
    const s: Partial<Record<CoreKey, string>> = {};
    for (const f of CORE_FIELDS) if (c?.sources[f.key]) s[f.key] = c.sources[f.key];
    if (!c?.attributes?.manufacturer && manufacturerFor(c?.brand)) s.manufacturer = "brand";
    return s;
  });
  const [f, setF] = useState(() => ({
    template: c?.template ?? "diecast",
    variant: c?.variant ?? "",
    is_chase: !!c?.isChase,
    condition: c?.condition ?? "",
    grader: c?.grade?.grader ?? "",
    grade: c?.grade?.grade ?? "",
    cert: c?.grade?.cert ?? "",
    list_price: "",
    attributes: Object.fromEntries(Object.entries(c?.attributes ?? {}).filter(([k]) => !CORE_ATTR.has(k))) as Record<string, string>,
    sku: "",
  }));
  const [busy, setBusy] = useState(false);
  const [snapping, setSnapping] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmBlank, setConfirmBlank] = useState(false);
  const inputs = useRef<Partial<Record<CoreKey, HTMLInputElement | null>>>({});

  const tpl = templates.find((t) => t.key === f.template) ?? templates[0];
  const missing = missingCore(core);
  const autoSku = useMemo(
    () => suggestSku({ brand: core.brand, mpn: core.mpn, title: core.title || "Item", isChase: f.is_chase, variant: f.variant }, takenSkus),
    [core.brand, core.mpn, core.title, f.is_chase, f.variant, takenSkus],
  );
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const setField = (k: CoreKey, v: string) => {
    setCore((x) => {
      const next = { ...x, [k]: v };
      // A brand typed by hand fills an empty manufacturer when the maker is certain.
      if (k === "brand" && !x.manufacturer && manufacturerFor(v)) next.manufacturer = manufacturerFor(v);
      return next;
    });
    setCoreSource((s) => ({ ...s, [k]: "manual" }));
    setConfirmBlank(false);
  };
  const signals = c?.chaseSignals ?? [];

  // Ask for the first missing detail straight away.
  useEffect(() => {
    // On phones the keyboard would cover the form and the Snap button, so only focus with a mouse and keyboard.
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    const first = missingCore(core)[0];
    if (first) inputs.current[first]?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function snap() {
    if (!onSnap) return;
    setSnapping(true);
    setErr(null);
    try {
      const read = await onSnap();
      if (!read) return setErr("Nothing could be read from the photo. Try closer, with less glare.");
      const got = coreValues(read);
      const fills = (Object.keys(got) as CoreKey[]).filter((k) => got[k] && !core[k]);
      setCore((x) => {
        const next = { ...x };
        for (const k of fills) if (!next[k]) next[k] = got[k];
        if (!next.manufacturer) next.manufacturer = manufacturerFor(next.brand);
        return next;
      });
      setCoreSource((s) => ({ ...s, ...Object.fromEntries(fills.map((k) => [k, "claude"])) }));
      setF((x) => ({
        ...x,
        variant: x.variant || read.variant || "",
        is_chase: x.is_chase || !!read.isChase,
        condition: x.condition || read.condition || "",
        template: read.template && !c?.template ? read.template : x.template,
        attributes: { ...Object.fromEntries(Object.entries(read.attributes ?? {}).filter(([k]) => !CORE_ATTR.has(k))), ...x.attributes },
      }));
      if (!fills.length) setErr("The photo didn't show any of the blank details. Type them in.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSnapping(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!core.title.trim()) {
      inputs.current.title?.focus();
      return setErr("Give the item a name.");
    }
    if (missing.length && !confirmBlank) {
      setConfirmBlank(true);
      inputs.current[missing[0]]?.focus();
      return;
    }
    setBusy(true);
    setErr(null);
    const attrs: Record<string, string> = { ...f.attributes };
    for (const k of ATTRIBUTE_CORE_KEYS) attrs[k] = k === "year" ? normalizeYear(core.year) || core.year.trim() : core[k].trim();
    const input: NewProduct = {
      sku: (f.sku || autoSku).trim(),
      title: core.title.trim(),
      template: f.template,
      brand: core.brand.trim() || null,
      mpn: core.mpn.trim() || null,
      variant: f.variant.trim() || null,
      is_chase: f.is_chase,
      condition: f.condition || null,
      grade: f.grader && f.grade ? { grader: f.grader.trim(), grade: f.grade.trim(), cert: f.cert.trim() } : null,
      attributes: Object.fromEntries(Object.entries(attrs).filter(([, v]) => v && v.trim())),
      image_url: c?.imageUrl ?? null,
      list_price: f.list_price ? Number(f.list_price) : null,
      gtin: gtin ?? c?.gtin ?? null,
    };
    try {
      onSaved(await createProduct(input));
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setBusy(false);
    }
  }

  const labelOf = (k: CoreKey) => CORE_FIELDS.find((x) => x.key === k)!.label;

  return (
    <form className="stack-sm product-form" onSubmit={save}>
      {signals.length > 0 && (
        <div className="banner warn">
          <b>Possible chase or variant.</b> Seen: {signals.join(", ")}.{" "}
          {f.is_chase ? "Saved as a chase." : "Tick “Chase / rare variant” if it is."}
        </div>
      )}

      {missing.length > 0 ? (
        <div className="banner warn" role="status">
          <b>{missing.length === 7 ? "This item isn't in any database yet." : `Still needed: ${missing.map(labelOf).join(", ")}.`}</b>{" "}
          {onSnap ? "Type them in, or snap the card so they can be read." : "Type them in from the card."}
          {onSnap && <> <button type="button" className="btn sm" onClick={snap} disabled={snapping}>{snapping ? "Reading…" : "Snap the card"}</button></>}
        </div>
      ) : (
        <div className="banner ok" role="status">All seven details are filled in. Check them before saving.</div>
      )}

      <div className="grid2 core-fields">
        {CORE_FIELDS.map((fl) => {
          const blank = !core[fl.key];
          const src = coreSource[fl.key];
          return (
            <label key={fl.key} className={`field${blank ? " missing" : ""}`}>
              <span>{fl.key === "mpn" && tpl?.id_label ? `MPN / ${tpl.id_label}` : fl.label}
                {blank ? <span className="need"> · needed</span> : src && src !== "manual" ? <span className="muted small"> · from {SOURCE_LABEL[src] ?? src}</span> : null}
              </span>
              <input
                ref={(el) => { inputs.current[fl.key] = el; }}
                value={core[fl.key]}
                onChange={(e) => setField(fl.key, e.target.value)}
                placeholder={fl.hint}
                inputMode={fl.key === "year" ? "numeric" : undefined}
                autoCapitalize={fl.key === "mpn" ? "characters" : undefined}
                required={fl.key === "title"}
              />
            </label>
          );
        })}
      </div>

      <details className="more-details" open={!!signals.length || f.template === "tcg_single" || f.template === "comic"}>
        <summary>Type, condition, variant, price and SKU</summary>
        <div className="grid2">
          <label className="field">Type
            <select value={f.template} onChange={(e) => set({ template: e.target.value, condition: "" })}>
              {templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
            </select>
          </label>
          <label className="field">Condition
            <select value={f.condition} onChange={(e) => set({ condition: e.target.value })}>
              <option value="">—</option>
              {(tpl?.conditions ?? []).map((x) => <option key={x}>{x}</option>)}
            </select>
          </label>
          <label className="field">Variant<input value={f.variant} onChange={(e) => set({ variant: e.target.value })} placeholder="Treasure Hunt, Holo, Chase…" /></label>
          {(tpl?.fields ?? []).filter((fl) => !CORE_ATTR.has(fl.key)).map((fl) => (
            <label key={fl.key} className="field">{fl.label}
              <input value={f.attributes[fl.key] ?? ""} onChange={(e) => set({ attributes: { ...f.attributes, [fl.key]: e.target.value } })} />
            </label>
          ))}
          <label className="field">List price<input type="number" min="0" step="0.01" inputMode="decimal" value={f.list_price} onChange={(e) => set({ list_price: e.target.value })} placeholder="optional" /></label>
          <label className="field">SKU<input value={f.sku} onChange={(e) => set({ sku: e.target.value })} placeholder={autoSku} /></label>
        </div>
        <label className="check-line"><input type="checkbox" checked={f.is_chase} onChange={(e) => set({ is_chase: e.target.checked })} /> Chase / rare variant (priced on its own, never as the common version)</label>
        {(f.template === "tcg_single" || f.template === "comic" || f.grader) && (
          <div className="grid2">
            <label className="field">Grader<input value={f.grader} onChange={(e) => set({ grader: e.target.value })} placeholder="PSA, BGS, CGC…" /></label>
            <label className="field">Grade<input value={f.grade} onChange={(e) => set({ grade: e.target.value })} /></label>
            <label className="field">Cert #<input value={f.cert} onChange={(e) => set({ cert: e.target.value })} /></label>
          </div>
        )}
      </details>

      {(gtin || c?.gtin) && <p className="muted small">Barcode {displayGtin((gtin ?? c?.gtin)!)} will be linked to this item, so the next scan finds it straight away.</p>}
      {err && <p className="error" role="alert">{err}</p>}
      {confirmBlank && missing.length > 0 && (
        <p className="small" role="alert">{missing.map(labelOf).join(", ")} {missing.length === 1 ? "is" : "are"} still blank. Fill {missing.length === 1 ? "it" : "them"} in, or press Save anyway to add {missing.length === 1 ? "it" : "them"} later.</p>
      )}
      <div className="row-wrap">
        <button className="btn primary" disabled={busy}>{busy ? "Saving…" : confirmBlank && missing.length ? "Save anyway" : "Save item"}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
