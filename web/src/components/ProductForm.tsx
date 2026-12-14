import { useMemo, useState } from "react";
import type { Candidate } from "../lib/lookup";
import { suggestSku } from "../lib/inventory";
import { createProduct, type NewProduct, type Product, type Template } from "../lib/inventoryData";
import { displayGtin } from "../lib/barcode";

const SOURCE_LABEL: Record<string, string> = {
  own: "your inventory", store: "your store", receipt: "your receipts", cache: "barcode database", upcdb: "barcode database",
  claude: "photo (Claude)", manual: "typed",
};

/** New product, pre-filled from a lookup candidate. Shows where each pre-filled field came from. */
export default function ProductForm({ templates, candidate, gtin, takenSkus, onSaved, onCancel }: {
  templates: Template[];
  candidate?: Candidate | null;
  gtin?: string | null;
  takenSkus: Set<string>;
  onSaved: (p: Product) => void;
  onCancel: () => void;
}) {
  const c = candidate;
  const [f, setF] = useState(() => ({
    title: c?.title ?? "",
    template: c?.template ?? "diecast",
    brand: c?.brand ?? "",
    mpn: c?.mpn ?? "",
    variant: c?.variant ?? "",
    is_chase: !!c?.isChase,
    condition: c?.condition ?? "",
    grader: c?.grade?.grader ?? "",
    grade: c?.grade?.grade ?? "",
    cert: c?.grade?.cert ?? "",
    list_price: "",
    attributes: { ...(c?.attributes ?? {}) } as Record<string, string>,
    sku: "",
  }));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const tpl = templates.find((t) => t.key === f.template) ?? templates[0];
  const autoSku = useMemo(
    () => suggestSku({ brand: f.brand, mpn: f.mpn, title: f.title || "Item", isChase: f.is_chase, variant: f.variant }, takenSkus),
    [f.brand, f.mpn, f.title, f.is_chase, f.variant, takenSkus],
  );
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));
  const signals = c?.chaseSignals ?? [];

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!f.title.trim()) return setErr("Give the product a name.");
    setBusy(true);
    setErr(null);
    const input: NewProduct = {
      sku: (f.sku || autoSku).trim(),
      title: f.title.trim(),
      template: f.template,
      brand: f.brand.trim() || null,
      mpn: f.mpn.trim() || null,
      variant: f.variant.trim() || null,
      is_chase: f.is_chase,
      condition: f.condition || null,
      grade: f.grader && f.grade ? { grader: f.grader.trim(), grade: f.grade.trim(), cert: f.cert.trim() } : null,
      attributes: Object.fromEntries(Object.entries(f.attributes).filter(([, v]) => v.trim())),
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

  return (
    <form className="stack-sm product-form" onSubmit={save}>
      {signals.length > 0 && (
        <div className="banner warn">
          <b>Possible chase or variant.</b> Seen: {signals.join(", ")}.{" "}
          {f.is_chase ? "Saved as a chase." : "Tick “Chase / rare variant” if it is."}
        </div>
      )}
      <div className="grid2">
        <label className="field">Name<input value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="'71 Datsun 510" required /></label>
        <label className="field">Type
          <select value={f.template} onChange={(e) => set({ template: e.target.value, condition: "" })}>
            {templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
          </select>
        </label>
        <label className="field">Brand<input value={f.brand} onChange={(e) => set({ brand: e.target.value })} placeholder="Hot Wheels" /></label>
        <label className="field">{tpl?.id_label ?? "MPN"} (MPN)<input value={f.mpn} onChange={(e) => set({ mpn: e.target.value })} placeholder="HKG47" /></label>
        <label className="field">Variant<input value={f.variant} onChange={(e) => set({ variant: e.target.value })} placeholder="Treasure Hunt, Holo, Chase…" /></label>
        <label className="field">Condition
          <select value={f.condition} onChange={(e) => set({ condition: e.target.value })}>
            <option value="">—</option>
            {(tpl?.conditions ?? []).map((x) => <option key={x}>{x}</option>)}
          </select>
        </label>
        {(tpl?.fields ?? []).map((fl) => (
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
      {(gtin || c?.gtin) && <p className="muted small">Barcode {displayGtin((gtin ?? c?.gtin)!)} will be linked to this product.</p>}
      {c && Object.keys(c.sources).length > 0 && (
        <p className="muted small">Filled in from: {[...new Set(Object.values(c.sources))].map((s) => SOURCE_LABEL[s as string] ?? s).join(", ")}. Check before saving.</p>
      )}
      {err && <p className="error" role="alert">{err}</p>}
      <div className="row-wrap">
        <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save product"}</button>
        <button type="button" className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
