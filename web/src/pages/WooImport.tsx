// Build the master inventory from a WooCommerce store: read every product, review the plan, then import.
// Nothing is written to the store. Design: docs/inventory/04-channel-sync.md, "Switching WooCommerce over".
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { accountId } from "../lib/account";
import { money } from "../lib/format";
import { CORE_FIELDS, coreValues, missingCore } from "../lib/inventory";
import { FLAG_TEXT, planImport, type ImportRow, type PlannedRow } from "../lib/wooImport";

interface Store { id: string; name: string; store_url: string | null; status: string }
interface Result { created: number; linked: number; skipped: number; stocked: number; taken: string[] }
type View = "all" | "new" | "link" | "look" | "imported";

const BATCH = 200;
const SHOW = 100;

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("woo-catalog", { body: { ...body, account: accountId() } });
  if (error) {
    const msg = await (error as { context?: Response }).context?.json?.().then((b: { error?: string }) => b.error).catch(() => null);
    throw new Error(msg || error.message);
  }
  return data as T;
}

/** All rows of a query, 1,000 at a time (the API's page limit). */
async function all<T>(make: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await make(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

const details = (r: PlannedRow) => coreValues({ title: r.title, brand: r.brand, mpn: r.mpn, attributes: { manufacturer: r.manufacturer, collection: r.collection, series: r.series, year: r.year } });

export default function WooImport() {
  const [stores, setStores] = useState<Store[] | null>(null);
  const [channel, setChannel] = useState("");
  const [read, setRead] = useState<{ rows: ImportRow[]; page: number; total: number } | null>(null);
  const [reading, setReading] = useState(false);
  const [plan, setPlan] = useState<PlannedRow[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [skus, setSkus] = useState<Record<string, string>>({});
  const [opening, setOpening] = useState<Record<string, string>>({});
  const [useStock, setUseStock] = useState(true);
  const [view, setView] = useState<View>("all");
  const [shown, setShown] = useState(SHOW);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    call<{ stores: Store[] }>({ action: "stores" }).then((r) => {
      setStores(r.stores);
      if (r.stores.length === 1) setChannel(r.stores[0].id);
    }).catch((e) => setErr(e.message));
  }, []);

  /** Reads the store a page at a time; after an error, starts again from the page that failed. */
  async function readStore() {
    setErr(null);
    setReading(true);
    let state = read && !plan ? read : { rows: [] as ImportRow[], page: 0, total: 1 };
    try {
      while (state.page < state.total) {
        const r = await call<{ rows: ImportRow[]; page: number; totalPages: number }>({ action: "page", channel, page: state.page + 1 });
        state = { rows: [...state.rows, ...r.rows], page: r.page, total: Math.max(r.totalPages, 1) };
        setRead(state);
      }
      const owner = accountId();
      const [existing, linked] = await Promise.all([
        all<{ id: string; sku: string }>((a, b) => supabase.from("products").select("id, sku").eq("user_id", owner).range(a, b)),
        all<{ external_id: string }>((a, b) => supabase.from("channel_listings").select("external_id").eq("channel_id", channel).range(a, b)),
      ]);
      const p = planImport(state.rows, existing, new Set(linked.map((l) => l.external_id)));
      setPlan(p);
      setPicked(new Set(p.filter((r) => r.plan !== "imported").map((r) => r.externalId)));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setReading(false);
    }
  }

  const skuOf = (r: PlannedRow) => skus[r.externalId] ?? r.sku;
  const openingOf = (r: PlannedRow): number | null => {
    if (!useStock) return null;
    const typed = opening[r.externalId];
    if (typed === undefined) return r.opening;
    const n = Number(typed);
    return typed.trim() === "" || !Number.isFinite(n) || n < 0 ? null : Math.floor(n);
  };

  const counts = useMemo(() => {
    const c = { new: 0, link: 0, imported: 0, look: 0, units: 0 };
    const missing = new Map<string, number>();
    for (const r of plan ?? []) {
      c[r.plan]++;
      const miss = missingCore(details(r));
      if (r.plan !== "imported" && (r.flags.length || miss.length)) c.look++;
      if (r.plan === "new") c.units += Math.max(0, r.opening ?? 0);
      if (r.plan !== "imported") for (const k of miss) missing.set(k, (missing.get(k) ?? 0) + 1);
    }
    return { ...c, missing };
  }, [plan]);

  const visible = useMemo(() => (plan ?? []).filter((r) => {
    if (view === "all") return true;
    if (view === "look") return r.plan !== "imported" && (r.flags.length > 0 || missingCore(details(r)).length > 0);
    return r.plan === view;
  }), [plan, view]);

  const dupSkus = useMemo(() => {
    const seen = new Map<string, number>();
    for (const r of plan ?? []) if (r.plan === "new" && picked.has(r.externalId)) {
      const s = skuOf(r).trim().toUpperCase();
      seen.set(s, (seen.get(s) ?? 0) + 1);
    }
    return new Set([...seen].filter(([s, n]) => n > 1 || !s).map(([s]) => s));
  }, [plan, picked, skus]); // eslint-disable-line react-hooks/exhaustive-deps

  const chosen = (plan ?? []).filter((r) => r.plan !== "imported" && picked.has(r.externalId));

  async function runImport() {
    if (dupSkus.size) { setErr("Two selected products have the same SKU, or one has none. Fix the ones marked in red."); return; }
    setErr(null);
    const total: Result = { created: 0, linked: 0, skipped: 0, stocked: 0, taken: [] };
    setProgress({ done: 0, total: chosen.length });
    try {
      for (let i = 0; i < chosen.length; i += BATCH) {
        const rows = chosen.slice(i, i + BATCH).map((r) => ({
          external_id: r.externalId, action: r.plan === "link" ? "link" : "create", product_id: r.productId ?? null,
          sku: skuOf(r).trim(), title: r.title, template: r.template, brand: r.brand, mpn: r.mpn, variant: r.variant ?? "",
          is_chase: r.isChase, image_url: r.imageUrl, price: r.price, cost: r.cost, gtin: r.gtin, woo_sku: r.wooSku ?? "",
          live: r.live, opening: r.plan === "new" ? openingOf(r) : null,
          attributes: { manufacturer: r.manufacturer, collection: r.collection, series: r.series, year: r.year, scale: r.scale },
        }));
        const res = await call<Result>({ action: "import", channel, rows });
        total.created += res.created; total.linked += res.linked; total.skipped += res.skipped; total.stocked += res.stocked;
        total.taken.push(...res.taken);
        setProgress({ done: Math.min(i + BATCH, chosen.length), total: chosen.length });
      }
      setResult(total);
    } catch (e) {
      // Batches already saved stay saved; running the import again skips them.
      setErr(`${(e as Error).message} The batches before this one were saved; import again to finish the rest.`);
      setResult(total.created || total.linked ? total : null);
    } finally {
      setProgress(null);
    }
  }

  function toggleAll(on: boolean) {
    const next = new Set(picked);
    for (const r of visible) if (r.plan !== "imported") (on ? next.add(r.externalId) : next.delete(r.externalId));
    setPicked(next);
  }

  const store = stores?.find((s) => s.id === channel);

  return (
    <div className="stack">
      <div className="page-head">
        <Link to="/inventory" className="muted small">← Inventory</Link>
        <h1>Import from WooCommerce</h1>
        <span className="muted small">Makes one product here for each product in your store, with its details and stock. Your store isn't changed.</span>
      </div>

      {err && <p className="error" role="alert">{err}</p>}

      {result && (
        <section className="card">
          <h2>Imported</h2>
          <p>{result.created.toLocaleString()} new products, {result.linked.toLocaleString()} linked to products you already had
            {result.stocked ? `, ${result.stocked.toLocaleString()} with opening stock` : ""}.
            {result.skipped ? ` ${result.skipped.toLocaleString()} were already imported and left alone.` : ""}</p>
          {result.taken.length > 0 && <p className="warn-text">These SKUs were taken by products added since you reviewed, so those rows were skipped: {result.taken.join(", ")}. Read the store again to import them with new SKUs.</p>}
          <p className="muted small">Woo keeps its own stock, prices and descriptions for now. Stock starts following this app when you switch the store over.</p>
          <div className="row-wrap"><Link to="/inventory/sync" className="btn primary">Switch the store over</Link><Link to="/inventory" className="btn">Open inventory</Link><button className="btn" onClick={() => { setResult(null); setPlan(null); setRead(null); }}>Read the store again</button></div>
        </section>
      )}

      {!result && !plan && (
        <section className="card stack">
          {!stores ? <p className="muted">Loading your stores…</p> : stores.length === 0 ? (
            <p>No WooCommerce store is connected. Connect it in <Link to="/settings">Settings → Sales</Link> first.</p>
          ) : (
            <>
              <label className="field">Store
                <select value={channel} onChange={(e) => { setChannel(e.target.value); setRead(null); }}>
                  {stores.length > 1 && <option value="">Pick a store</option>}
                  {stores.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </label>
              {store?.status === "error" && <p className="warn-text small">This store's last sync failed. If reading fails too, reconnect it in Settings → Sales.</p>}
              <p className="muted small">Reading takes about a second for every 50 products. Nothing is saved until you review and press Import.</p>
              <div className="row-wrap">
                <button className="btn primary" disabled={!channel || reading} onClick={readStore}>
                  {reading ? "Reading…" : read && !plan ? "Continue reading" : "Read my store"}
                </button>
                {read && <span className="muted small">Page {read.page} of {read.total} · {read.rows.length.toLocaleString()} products so far</span>}
              </div>
              {read && reading && <progress className="read-progress" max={read.total} value={read.page} aria-label="Reading the store" />}
            </>
          )}
        </section>
      )}

      {!result && plan && (
        <>
          <div className="kpis">
            <div className="card kpi"><span className="eyebrow">New products</span><b className="big-number sm">{counts.new.toLocaleString()}</b><span className="muted small">{counts.units.toLocaleString()} units of opening stock</span></div>
            <div className="card kpi"><span className="eyebrow">Already here</span><b className="big-number sm">{counts.link.toLocaleString()}</b><span className="muted small">same SKU: linked, blanks filled in</span></div>
            <div className="card kpi"><span className="eyebrow">Need a look</span><b className="big-number sm">{counts.look.toLocaleString()}</b><span className="muted small">SKU problems or missing details</span></div>
          </div>

          {counts.missing.size > 0 && (
            <section className="card">
              <h2>Details your store doesn't have</h2>
              <p className="muted small">These come in blank and the app asks for them when you open or scan the product.</p>
              <p className="small">{CORE_FIELDS.filter((f) => counts.missing.get(f.key)).map((f) => `${f.label}: ${counts.missing.get(f.key)!.toLocaleString()}`).join(" · ")}</p>
            </section>
          )}

          <section className="card list-card">
            <div className="row-wrap table-tools">
              <div className="chips" role="group" aria-label="Show">
                {([["all", `All ${plan.length.toLocaleString()}`], ["new", "New"], ["link", "Already here"], ["look", "Need a look"], ["imported", `Imported before ${counts.imported || ""}`]] as [View, string][]).map(([k, label]) => (
                  <button key={k} className={`chip-btn btn${view === k ? " on" : ""}`} aria-pressed={view === k} onClick={() => { setView(k); setShown(SHOW); }}>{label}</button>
                ))}
              </div>
              <label className="inline-check small"><input type="checkbox" checked={useStock} onChange={(e) => setUseStock(e.target.checked)} /> Use Woo's stock as the opening count</label>
            </div>
            <div className="scroll-x">
              <table className="data woo-table">
                <thead><tr>
                  <th><input type="checkbox" aria-label="Select all shown" onChange={(e) => toggleAll(e.target.checked)} checked={visible.some((r) => r.plan !== "imported") && visible.every((r) => r.plan === "imported" || picked.has(r.externalId))} /></th>
                  <th>Product</th><th>SKU here</th><th className="num">Opening</th><th className="num">Price</th><th>What happens</th>
                </tr></thead>
                <tbody>
                  {visible.slice(0, shown).map((r) => {
                    const miss = missingCore(details(r));
                    const sku = skuOf(r);
                    const bad = r.plan === "new" && picked.has(r.externalId) && dupSkus.has(sku.trim().toUpperCase());
                    return (
                      <tr key={r.externalId} className={r.plan === "imported" ? "muted" : undefined}>
                        <td><input type="checkbox" aria-label={`Import ${r.title}`} disabled={r.plan === "imported"} checked={r.plan !== "imported" && picked.has(r.externalId)}
                          onChange={(e) => { const n = new Set(picked); e.target.checked ? n.add(r.externalId) : n.delete(r.externalId); setPicked(n); }} /></td>
                        <td>
                          <span className="strong">{r.title}</span>
                          {r.isChase && <span className="pill warn">{r.variant || "Chase"}</span>}
                          {!r.live && <span className="pill">Draft in Woo</span>}
                          <div className="muted small">{[r.brand, r.collection, r.series, r.year, r.mpn].filter(Boolean).join(" · ")}</div>
                          {miss.length > 0 && r.plan !== "imported" && <div className="small warn-text">Missing: {miss.map((k) => CORE_FIELDS.find((f) => f.key === k)!.label).join(", ")}</div>}
                        </td>
                        <td>
                          {r.plan === "new"
                            ? <input className={`mono small${bad ? " invalid" : ""}`} aria-label="SKU" aria-invalid={bad} value={sku} size={14} maxLength={100}
                                onChange={(e) => setSkus({ ...skus, [r.externalId]: e.target.value })} />
                            : <span className="mono small">{sku}</span>}
                          {r.wooSku && r.wooSku !== sku && <div className="muted small">Woo: {r.wooSku}</div>}
                        </td>
                        <td className="num">
                          {r.plan === "new" && useStock
                            ? <input type="number" min={0} step={1} aria-label="Opening stock" style={{ width: 64 }} value={opening[r.externalId] ?? (r.opening ?? "")}
                                placeholder="—" onChange={(e) => setOpening({ ...opening, [r.externalId]: e.target.value })} />
                            : <span className="muted">—</span>}
                        </td>
                        <td className="num">{r.price != null ? money(r.price) : "—"}</td>
                        <td className="small">
                          {r.plan === "new" ? "New product" : r.plan === "link" ? "Link to your product" : "Imported before"}
                          {r.flags.map((f) => <div key={f} className="warn-text">{FLAG_TEXT[f]}</div>)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {visible.length > shown && <div className="pad"><button className="btn" onClick={() => setShown(shown + 500)}>Show more ({(visible.length - shown).toLocaleString()} left)</button></div>}
          </section>

          <div className="row-wrap sticky-actions">
            <button className="btn primary" disabled={!chosen.length || !!progress} onClick={runImport}>
              {progress ? `Importing ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}…` : `Import ${chosen.length.toLocaleString()} products`}
            </button>
            <button className="btn" disabled={!!progress} onClick={() => { setPlan(null); setRead(null); }}>Start over</button>
            <span className="muted small">You can run this again later: products already imported are skipped.</span>
          </div>
        </>
      )}
    </div>
  );
}
