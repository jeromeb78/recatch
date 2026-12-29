import { useCallback, useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useAccount } from "../lib/account";
import { money, shortDate } from "../lib/format";
import { ATTRIBUTE_CORE_KEYS, MOVEMENT_LABEL, daysSince, manufacturerFor, normalizeYear, type MovementKind } from "../lib/inventory";
import CoreDetails from "../components/CoreDetails";
import { displayGtin, parseScan } from "../lib/barcode";
import {
  addIdentifiers, loadLocations, loadProduct, loadTemplates, receiptLinesForSku, recordMovement, updateProduct,
  type Location, type Template,
} from "../lib/inventoryData";
import { ChevronLeft } from "../components/Icons";

type Loaded = Awaited<ReturnType<typeof loadProduct>>;
type Action = "receive" | "adjust" | "count" | "damage" | "personal";

const ID_LABEL: Record<string, string> = { gtin: "Barcode", mpn: "Toy # / MPN", asin: "ASIN", epid: "eBay ePID", store_sku: "Store SKU", cert: "Slab cert", custom: "Other" };

export default function ProductPage() {
  const { id = "" } = useParams();
  const { can } = useAccount();
  const canEdit = can("inventory", "edit");
  const [d, setD] = useState<Loaded | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [params] = useSearchParams();
  const [editing, setEditing] = useState(params.get("edit") === "1");
  const [action, setAction] = useState<Action | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<Awaited<ReturnType<typeof receiptLinesForSku>> | null>(null);

  const reload = useCallback(() => loadProduct(id).then(setD).catch((e) => setErr(e.message)), [id]);
  useEffect(() => {
    reload();
    loadTemplates().then(setTemplates);
    loadLocations().then(setLocations);
  }, [reload]);

  if (!d) return <p className="muted">{err ?? "Loading…"}</p>;
  const p = d.product;
  if (!p) return <div className="stack"><p>This product wasn't found, or you don't have access to it.</p><Link to="/inventory">Back to inventory</Link></div>;
  const tpl = templates.find((t) => t.key === p.template);
  const locName = (lid: string | null) => (lid ? locations.find((l) => l.id === lid)?.name ?? "Location" : "Unassigned");
  const age = daysSince(d.stock?.first_received_at);
  const cost = p.cost_override ?? d.stock?.avg_cost ?? null;

  return (
    <div className="stack">
      <Link to="/inventory" className="back-link"><ChevronLeft />Inventory</Link>
      <div className="row-between">
        <div className="page-head">
          <h1>{p.title} {p.is_chase && <span className="pill warn">{p.variant || "Chase"}</span>}</h1>
          <span className="muted small">{[tpl?.name, p.brand, p.mpn, p.variant && !p.is_chase ? p.variant : null, p.condition].filter(Boolean).join(" · ")}</span>
        </div>
        {canEdit && !editing && (
          <div className="row-wrap">
            <Link to={`/inventory/publish?product=${p.id}`} className="btn">Publish</Link>
            <button className="btn" onClick={() => setEditing(true)}>Edit</button>
          </div>
        )}
      </div>
      {err && <p className="error">{err}</p>}

      <div className="kpis">
        <div className="card kpi"><span className="eyebrow">On hand</span><b className="big-number sm">{d.stock?.on_hand ?? 0}</b><span className="muted small">{age != null && (d.stock?.on_hand ?? 0) > 0 ? `oldest unit ${age} days` : " "}</span></div>
        <div className="card kpi"><span className="eyebrow">Unit cost</span><b className="big-number sm">{cost != null ? money(cost) : "—"}</b><span className="muted small">{p.cost_override != null ? "set by hand" : "average of what you paid"}</span></div>
        <div className="card kpi"><span className="eyebrow">Price</span><b className="big-number sm">{p.list_price != null ? money(p.list_price) : "—"}</b><span className="muted small">{p.list_price != null && cost != null ? `${money(p.list_price - cost)} over cost, before fees` : "not priced yet"}</span></div>
      </div>

      {!editing && <section className="card"><h2>Details</h2><CoreDetails item={p} />{canEdit && <button className="btn sm" onClick={() => setEditing(true)}>Edit details</button>}</section>}
      {editing && <EditCard p={p} tpl={tpl} onDone={() => { setEditing(false); reload(); }} onError={setErr} />}

      <div className="grid2 top">
        <section className="card">
          <h2>Stock by location</h2>
          {d.byLocation.filter((r) => r.on_hand !== 0).length === 0 ? <p className="muted">None in stock.</p> : (
            <table className="data"><tbody>
              {d.byLocation.filter((r) => r.on_hand !== 0).map((r) => <tr key={r.location_id ?? "none"}><td>{locName(r.location_id)}</td><td className="num">{r.on_hand}</td></tr>)}
            </tbody></table>
          )}
          {canEdit && (
            <div className="row-wrap">
              {(["receive", "adjust", "count", "damage", "personal"] as Action[]).map((a) => (
                <button key={a} className={`btn sm${action === a ? " on" : ""}`} onClick={() => setAction(action === a ? null : a)}>
                  {a === "receive" ? "Receive" : a === "adjust" ? "Adjust" : a === "count" ? "Count" : a === "damage" ? "Damaged" : "Personal use"}
                </button>
              ))}
            </div>
          )}
          {action && <MovementForm action={action} productId={p.id} locations={locations} onDone={() => { setAction(null); reload(); }} onError={setErr} />}
          {canEdit && (
            <p className="small">
              {receipts == null
                ? <button className="link-btn" onClick={() => receiptLinesForSku(p.sku).then(setReceipts)}>Receive from a receipt</button>
                : receipts.length === 0 ? <span className="muted">No receipt lines have SKU {p.sku}. Set the Woo SKU on the receipt line to link it.</span> : null}
            </p>
          )}
          {receipts && receipts.length > 0 && (
            <ul className="plain small">
              {receipts.map((r) => {
                const already = d.movements.some((m) => m.line_item_id === r.id);
                return (
                  <li key={r.id} className="row-between">
                    <span>{shortDate(r.purchase_date)} · {r.merchant ?? "Receipt"} · {r.units} × {r.unit_cost != null ? money(r.unit_cost) : "—"}</span>
                    {already ? <span className="muted">received</span> : (
                      <button className="btn sm" onClick={async () => {
                        try {
                          await recordMovement({ product_id: p.id, kind: "receive", quantity: r.units, unit_cost: r.unit_cost, note: r.description.slice(0, 200), line_item_id: r.id });
                          reload();
                        } catch (e) { setErr((e as Error).message); }
                      }}>Receive {r.units}</button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="card">
          <h2>Identifiers</h2>
          <table className="data"><tbody>
            <tr><td>SKU</td><td className="mono">{p.sku}</td></tr>
            {d.identifiers.map((i) => <tr key={i.id}><td>{ID_LABEL[i.kind] ?? i.kind}</td><td className="mono">{i.kind === "gtin" ? displayGtin(i.value) : i.value}</td></tr>)}
            {p.grade && <tr><td>Grade</td><td>{p.grade.grader} {p.grade.grade}</td></tr>}
          </tbody></table>
          {canEdit && <AddIdentifier productId={p.id} onDone={reload} onError={setErr} />}
          {Object.keys(p.attributes ?? {}).length > 0 && (
            <>
              <h3>Details</h3>
              <table className="data"><tbody>
                {Object.entries(p.attributes).filter(([, v]) => v).map(([k, v]) => <tr key={k}><td>{tpl?.fields.find((f) => f.key === k)?.label ?? k}</td><td>{v}</td></tr>)}
              </tbody></table>
            </>
          )}
          {p.condition_note && <p className="small">{p.condition_note}</p>}
        </section>
      </div>

      <section className="card">
        <h2>History</h2>
        {d.movements.length === 0 ? <p className="muted">No stock changes yet.</p> : (
          <div className="scroll-x">
            <table className="data">
              <thead><tr><th>When</th><th>What</th><th className="hide-sm">Where</th><th className="num">Change</th><th className="num">Unit cost</th><th className="hide-sm">Note</th></tr></thead>
              <tbody>
                {d.movements.map((m) => (
                  <tr key={m.id}>
                    <td className="nowrap">{shortDate(m.occurred_at)}</td>
                    <td>{MOVEMENT_LABEL[m.kind as MovementKind] ?? m.kind}{m.kind === "count" && m.counted != null && <span className="muted small"> (counted {m.counted})</span>}</td>
                    <td className="hide-sm">{locName(m.location_id)}</td>
                    <td className={`num ${m.quantity < 0 ? "neg" : "pos"}`}>{m.quantity > 0 ? "+" : ""}{m.quantity}</td>
                    <td className="num">{m.unit_cost != null ? money(m.unit_cost) : ""}</td>
                    <td className="hide-sm small muted">{m.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted small">The history can't be edited. To fix a mistake, add an adjustment or a count.</p>
      </section>
    </div>
  );
}

function MovementForm({ action, productId, locations, onDone, onError }: {
  action: Action; productId: string; locations: Location[]; onDone: () => void; onError: (m: string) => void;
}) {
  const [qty, setQty] = useState("1");
  const [cost, setCost] = useState("");
  const [loc, setLoc] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const n = Number(qty);
    if (!Number.isFinite(n) || (action !== "adjust" && action !== "count" && n <= 0) || (action === "count" && n < 0) || (action === "adjust" && n === 0)) {
      return onError(action === "adjust" ? "Type a change like 2 or -1." : "Type a quantity.");
    }
    setBusy(true);
    try {
      await recordMovement({
        product_id: productId, kind: action,
        quantity: action === "receive" ? n : action === "adjust" ? n : action === "count" ? 0 : -n,
        counted: action === "count" ? n : null,
        unit_cost: action === "receive" && cost ? Number(cost) : null,
        location_id: loc || null, note: note.trim() || null,
      });
      onDone();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="row-wrap movement-form" onSubmit={save}>
      <label className="field inline">{action === "count" ? "Counted" : action === "adjust" ? "Change (+/−)" : "Quantity"}
        <input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} autoFocus /></label>
      {action === "receive" && <label className="field inline">Unit cost<input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0.00" /></label>}
      <label className="field inline">Location
        <select value={loc} onChange={(e) => setLoc(e.target.value)}>
          <option value="">Unassigned</option>
          {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </label>
      <label className="field inline grow">Note<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="optional" /></label>
      <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
    </form>
  );
}

function EditCard({ p, tpl, onDone, onError }: {
  p: NonNullable<Loaded["product"]>; tpl: Template | undefined; onDone: () => void; onError: (m: string) => void;
}) {
  const [f, setF] = useState({
    title: p.title, sku: p.sku, brand: p.brand ?? "", mpn: p.mpn ?? "", variant: p.variant ?? "", is_chase: p.is_chase,
    condition: p.condition ?? "", condition_note: p.condition_note ?? "", description: p.description ?? "",
    list_price: p.list_price != null ? String(p.list_price) : "", cost_override: p.cost_override != null ? String(p.cost_override) : "",
    attributes: { ...(p.attributes ?? {}) } as Record<string, string>,
  });
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!f.title.trim() || !f.sku.trim()) return onError("Name and SKU are needed.");
    setBusy(true);
    try {
      await updateProduct(p.id, {
        title: f.title.trim(), sku: f.sku.trim(), brand: f.brand.trim() || null, mpn: f.mpn.trim() || null, variant: f.variant.trim() || null,
        is_chase: f.is_chase, condition: f.condition || null, condition_note: f.condition_note.trim() || null, description: f.description.trim() || null,
        list_price: f.list_price ? Number(f.list_price) : null, cost_override: f.cost_override ? Number(f.cost_override) : null,
        attributes: Object.fromEntries(Object.entries({ ...f.attributes, year: normalizeYear(f.attributes.year) || (f.attributes.year ?? "").trim() })
          .map(([k, v]) => [k, (v ?? "").trim()]).filter(([, v]) => v)),
      });
      if (f.mpn.trim() && f.mpn.trim() !== p.mpn) await addIdentifiers(p.id, [{ kind: "mpn", value: f.mpn.trim() }]);
      onDone();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Edit product</h2>
      <form className="stack-sm" onSubmit={save}>
        <div className="grid2">
          <label className="field">Name<input value={f.title} onChange={(e) => set({ title: e.target.value })} required /></label>
          <label className="field">SKU<input value={f.sku} onChange={(e) => set({ sku: e.target.value })} required /></label>
          <label className={`field${f.brand ? "" : " missing"}`}>Brand<input value={f.brand} onChange={(e) => set({ brand: e.target.value, attributes: !f.attributes.manufacturer && manufacturerFor(e.target.value) ? { ...f.attributes, manufacturer: manufacturerFor(e.target.value) } : f.attributes })} placeholder="e.g. Hot Wheels" /></label>
          {([["manufacturer", "Manufacturer", "e.g. Mattel"], ["collection", "Collection", "e.g. Mainline, Car Culture"], ["series", "Series", "e.g. HW J-Imports"], ["year", "Year", "e.g. 2024"]] as const).map(([k, label, hint]) => (
            <label key={k} className={`field${f.attributes[k] ? "" : " missing"}`}>{label}<input value={f.attributes[k] ?? ""} placeholder={hint} inputMode={k === "year" ? "numeric" : undefined} onChange={(e) => set({ attributes: { ...f.attributes, [k]: e.target.value } })} /></label>
          ))}
          <label className={`field${f.mpn ? "" : " missing"}`}>MPN / {tpl?.id_label ?? "toy #"}<input value={f.mpn} onChange={(e) => set({ mpn: e.target.value })} placeholder="e.g. HKG47" /></label>
          <label className="field">Variant<input value={f.variant} onChange={(e) => set({ variant: e.target.value })} placeholder="e.g. Treasure Hunt" /></label>
          <label className="field">Condition
            <select value={f.condition} onChange={(e) => set({ condition: e.target.value })}>
              <option value="">—</option>
              {(tpl?.conditions ?? []).map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <label className="field">Price<input inputMode="decimal" value={f.list_price} onChange={(e) => set({ list_price: e.target.value })} placeholder="0.00" /></label>
          <label className="field">Unit cost (override)<input inputMode="decimal" value={f.cost_override} onChange={(e) => set({ cost_override: e.target.value })} placeholder="blank = average paid" /></label>
          {(tpl?.fields ?? []).filter((fd) => !(ATTRIBUTE_CORE_KEYS as readonly string[]).includes(fd.key)).map((fd) => (
            <label key={fd.key} className="field">{fd.label}<input value={f.attributes[fd.key] ?? ""} onChange={(e) => set({ attributes: { ...f.attributes, [fd.key]: e.target.value } })} /></label>
          ))}
        </div>
        <label className="check-line"><input type="checkbox" checked={f.is_chase} onChange={(e) => set({ is_chase: e.target.checked })} />Chase or limited variant</label>
        <label className="field">Condition notes<textarea rows={2} value={f.condition_note} onChange={(e) => set({ condition_note: e.target.value })} /></label>
        <label className="field">Description for store listings<textarea rows={4} maxLength={5000} value={f.description} onChange={(e) => set({ description: e.target.value })} placeholder="Blank = the name and details are used" /></label>
        <div className="row-wrap">
          <button className="btn primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
          <button type="button" className="btn" onClick={onDone}>Cancel</button>
        </div>
      </form>
    </section>
  );
}

function AddIdentifier({ productId, onDone, onError }: { productId: string; onDone: () => void; onError: (m: string) => void }) {
  const [kind, setKind] = useState("gtin");
  const [value, setValue] = useState("");
  return (
    <form className="row-wrap" onSubmit={async (e) => {
      e.preventDefault();
      if (!value.trim()) return;
      try {
        let v = value.trim();
        if (kind === "gtin") {
          const parsed = parseScan(v);
          if (!parsed.gtin) return onError("That isn't a valid barcode number (UPC or EAN).");
          v = parsed.gtin;
        }
        await addIdentifiers(productId, [{ kind, value: v }]);
        setValue("");
        onDone();
      } catch (er) {
        onError((er as Error).message);
      }
    }}>
      <select aria-label="Identifier type" value={kind} onChange={(e) => setKind(e.target.value)}>
        {Object.entries(ID_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
      </select>
      <input className="grow" aria-label="Identifier" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Add a barcode or number" />
      <button className="btn sm">Add</button>
    </form>
  );
}
