// Puts products from the inventory into a connected store, or into an eBay draft file (docs/inventory/04-channel-sync.md).
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { money } from "../lib/format";
import { download, toCsv } from "../lib/csv";
import { loadProducts, loadTemplates, type Product, type Stock, type Template } from "../lib/inventoryData";
import { EBAY_COLUMNS, ebayDraftRow, listingProblems } from "../lib/listing";
import { loadGtins, loadListings, loadPublishStores, publishProducts, type PublishResult, type PublishStore, type UpdatePart } from "../lib/channelPublish";

type Show = "new" | "listed" | "all";
const EBAY = "ebay-file";
const PAGE = 200;
const KIND = { woocommerce: "WooCommerce", shopify: "Shopify" };
const RESULT: Record<PublishResult["result"], string> = { created: "Added", linked: "Linked", updated: "Updated", unchanged: "No change", error: "Not sent" };
const plural = (n: number) => `${n.toLocaleString()} product${n === 1 ? "" : "s"}`;

export default function Publish() {
  const [params] = useSearchParams();
  const [products, setProducts] = useState<Product[] | null>(null);
  const [stock, setStock] = useState<Map<string, Stock>>(new Map());
  const [templates, setTemplates] = useState<Template[]>([]);
  const [stores, setStores] = useState<PublishStore[] | null>(null);
  const [target, setTarget] = useState("");
  const [listed, setListed] = useState<Map<string, string>>(new Map());
  const [show, setShow] = useState<Show>(params.get("product") ? "all" : "new");
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set(params.get("product") ? [params.get("product")!] : []));
  const [live, setLive] = useState(false);
  const [parts, setParts] = useState<Set<UpdatePart>>(new Set());
  const [category, setCategory] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Map<string, PublishResult>>(new Map());
  const [err, setErr] = useState<string | null>(null);

  const store = stores?.find((s) => s.id === target) ?? null;
  const ebay = target === EBAY;

  useEffect(() => {
    loadProducts().then((r) => { setProducts(r.products); setStock(r.stock); }).catch((e) => setErr(e.message));
    loadTemplates().then(setTemplates);
    loadPublishStores().then((s) => { setStores(s); setTarget((t) => t || s[0]?.id || EBAY); }).catch((e) => { setErr(e.message); setStores([]); setTarget((t) => t || EBAY); });
  }, []);

  useEffect(() => {
    let stop = false;
    setListed(new Map());
    setResults(new Map());
    setConfirm(false);
    if (store) loadListings(store.id).then((m) => { if (!stop) setListed(m); }).catch((e) => setErr(e.message));
    return () => { stop = true; };
  }, [store?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const onHand = (p: Product) => stock.get(p.id)?.on_hand ?? 0;
  const rows = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (products ?? []).filter((p) => {
      if (store && !results.has(p.id)) {
        if (show === "new" && listed.has(p.id)) return false;
        if (show === "listed" && !listed.has(p.id)) return false;
      }
      const hay = `${p.title} ${p.sku} ${p.mpn ?? ""} ${p.brand ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [products, q, show, listed, store, results]);
  const shown = rows.slice(0, PAGE);

  const chosen = useMemo(() => (products ?? []).filter((p) => picked.has(p.id)), [products, picked]);
  const already = store ? chosen.filter((p) => listed.has(p.id)) : [];
  const fresh = chosen.filter((p) => !store || !listed.has(p.id));
  const blocked = fresh.filter((p) => listingProblems(p, onHand(p)).missing.length > 0);
  // Without a part to update, products already in the store have nothing to send.
  const toSend = [...fresh.filter((p) => !blocked.includes(p)), ...(parts.size ? already : [])];
  const adding = toSend.length - (parts.size ? already.length : 0);

  const change = (fn: () => void) => { fn(); setConfirm(false); };
  const toggle = (id: string) => change(() => setPicked((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; }));
  const allShown = shown.length > 0 && shown.every((p) => picked.has(p.id));
  const toggleAll = () => change(() => setPicked((s) => { const n = new Set(s); for (const p of shown) if (allShown) n.delete(p.id); else n.add(p.id); return n; }));

  async function send() {
    if (!store) return;
    setBusy(true);
    setErr(null);
    setResults(new Map());
    try {
      await publishProducts({ channel: store.id, products: toSend.map((p) => p.id), live, update: [...parts] }, (r) => {
        setResults((m) => { const n = new Map(m); for (const x of r) n.set(x.product, x); return n; });
        setPicked((s) => { const n = new Set(s); for (const x of r) if (x.result !== "error") n.delete(x.product); return n; });
      });
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
    setConfirm(false);
    loadListings(store.id).then(setListed).catch(() => undefined);
  }

  async function ebayFile() {
    setErr(null);
    if (!/^\d{1,10}$/.test(category.trim())) return setErr("Type the eBay category number, like 1245.");
    try {
      const gtins = await loadGtins(chosen.map((p) => p.id));
      const csv = toCsv(chosen.map((p) => {
        const labels = Object.fromEntries((templates.find((t) => t.key === p.template)?.fields ?? []).map((f) => [f.key, f.label]));
        return ebayDraftRow(p, onHand(p), category.trim(), gtins.get(p.id) ?? null, labels);
      }), EBAY_COLUMNS);
      download("ebay-drafts.csv", csv, false);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const tally = [...results.values()].reduce<Partial<Record<PublishResult["result"], number>>>((a, r) => ({ ...a, [r.result]: (a[r.result] ?? 0) + 1 }), {});

  return (
    <div className="stack publish">
      <div className="page-head">
        <Link to="/inventory" className="muted small">← Inventory</Link>
        <h1>Publish products</h1>
        <span className="muted small">Send products from your inventory to the places you sell.</span>
      </div>
      {err && <p className="error" role="alert">{err}</p>}

      <section className="card stack-sm">
        <label className="field">Send to
          <select value={target} disabled={busy || !stores} onChange={(e) => setTarget(e.target.value)}>
            {(stores ?? []).map((s) => <option key={s.id} value={s.id}>{s.name} ({KIND[s.kind]})</option>)}
            <option value={EBAY}>eBay drafts (file you upload)</option>
          </select>
        </label>
        {stores?.length === 0 && <p className="small">No store is connected. Connect Shopify or WooCommerce in <Link to="/settings#sales">Settings → Sales</Link>.</p>}

        {store && (
          <>
            <fieldset className="plain stack-sm" disabled={busy}>
              <legend className="strong">New products</legend>
              <label className="check-line"><input type="radio" name="live" checked={!live} onChange={() => change(() => setLive(false))} />Add as drafts, so I can check them in the store first</label>
              <label className="check-line"><input type="radio" name="live" checked={live} onChange={() => change(() => setLive(true))} />Put on sale straight away</label>
              <p className="muted small">Name, description, details, barcode, picture, price and stock are sent. If the store already has the SKU, it's linked and not changed.</p>
            </fieldset>
            <fieldset className="plain stack-sm" disabled={busy}>
              <legend className="strong">Products already in the store</legend>
              {([["price", "Update the price"], ["text", "Replace the name and description"]] as [UpdatePart, string][]).map(([k, label]) => (
                <label key={k} className="check-line">
                  <input type="checkbox" checked={parts.has(k)} onChange={() => change(() => setParts((s) => { const n = new Set(s); if (!n.delete(k)) n.add(k); return n; }))} />{label}
                </label>
              ))}
              {parts.has("text") && <p className="small warn-text">This overwrites what's in the store, including any SEO text you wrote there.</p>}
            </fieldset>
            {store.stock_sync === "off" && (
              <p className="small muted">Stock is sent once, when a product is added. To keep it up to date, switch the store over in <Link to="/inventory/sync">Store sync</Link>.</p>
            )}
          </>
        )}

        {ebay && (
          <>
            <label className="field">eBay category number
              <input inputMode="numeric" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="e.g. 1245" />
            </label>
            <p className="muted small">
              One category for the whole file. Upload it in eBay under Seller Hub → Reports → Uploads. The products appear in your Drafts, where you
              check the condition, shipping and item specifics before listing. eBay stock isn't kept up to date from here: lower it by hand when something sells.
            </p>
          </>
        )}
      </section>

      <section className="card list-card">
        <div className="row-wrap table-tools">
          <label className="search grow"><input aria-label="Search products" placeholder="Search name, SKU, toy #, brand" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          {store && (
            <div className="chips" role="group" aria-label="Show">
              {([["new", "Not in this store"], ["listed", "In this store"], ["all", "All"]] as [Show, string][]).map(([k, label]) => (
                <button key={k} className={`chip-btn btn${show === k ? " on" : ""}`} aria-pressed={show === k} onClick={() => setShow(k)}>{label}</button>
              ))}
            </div>
          )}
        </div>
        {!products ? <p className="muted pad">Loading…</p> : rows.length === 0 ? <p className="muted pad">{products.length ? "No products match." : "Add products to your inventory first."}</p> : (
          <div className="scroll-x">
            <table className="data">
              <thead><tr>
                <th><input type="checkbox" aria-label="Choose all shown" checked={allShown} disabled={busy} onChange={toggleAll} /></th>
                <th>Product</th><th className="num">On hand</th><th className="num">Price</th><th>{store ? "In this store" : "Check"}</th>
              </tr></thead>
              <tbody>
                {shown.map((p) => {
                  const { missing, advice } = listingProblems(p, onHand(p));
                  const r = results.get(p.id);
                  return (
                    <tr key={p.id}>
                      <td><input type="checkbox" aria-label={`Choose ${p.title}`} checked={picked.has(p.id)} disabled={busy} onChange={() => toggle(p.id)} /></td>
                      <td><Link to={`/inventory/${p.id}`} className="strong">{p.title}</Link><div className="muted small mono">{p.sku}</div></td>
                      <td className="num">{onHand(p)}</td>
                      <td className="num">{p.list_price != null ? money(p.list_price) : "—"}</td>
                      <td className="small">
                        {r ? <><span className={`pill ${r.result === "error" ? "warn" : "ok"}`}>{RESULT[r.result]}</span> {r.message}</>
                          : listed.has(p.id) ? <span className="pill">{listed.get(p.id) === "draft" ? "Added as draft" : "Listed"}</span>
                          : missing.length ? <Link to={`/inventory/${p.id}?edit=1`} className="warn-text">Add {missing.join(" and ")}</Link>
                          : <span className="muted">{advice.join(", ") || "Ready"}</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows.length > PAGE && <p className="muted small pad">Showing the first {PAGE} of {rows.length.toLocaleString()}. Search to narrow it down.</p>}
      </section>

      <section className="card stack-sm" aria-live="polite">
        <p className="small">
          <b>{plural(chosen.length)} chosen.</b>
          {store && blocked.length > 0 && ` ${plural(blocked.length)} can't be added until the missing details are filled in.`}
          {store && !parts.size && already.length > 0 && ` ${plural(already.length)} already in the store: choose what to update above.`}
        </p>
        {results.size > 0 && (
          <p className="small">{(Object.entries(tally) as [PublishResult["result"], number][]).map(([k, n]) => `${RESULT[k]}: ${n}`).join(" · ")}{busy ? ` (${results.size} of ${toSend.length + results.size - (tally.error ?? 0)})` : ""}</p>
        )}
        {ebay ? (
          <div className="actions tight"><button className="primary" disabled={!chosen.length} onClick={ebayFile}>Download eBay draft file</button></div>
        ) : !confirm ? (
          <div className="actions tight"><button className="primary" disabled={!store || !toSend.length || busy} onClick={() => setConfirm(true)}>Review and send…</button></div>
        ) : store && (
          <div className="callout stack-sm">
            <p>
              {adding > 0 && <><b>{plural(adding)}</b> will be added to {store.name} {live ? <b>and go on sale now</b> : "as drafts"}. </>}
              {parts.size > 0 && already.length > 0 && <><b>{plural(already.length)}</b> will get {[parts.has("price") && "a new price", parts.has("text") && "a new name and description"].filter(Boolean).join(" and ")}.</>}
            </p>
            {adding > 0 && <p className="small">Only send pictures you have the right to use. Pictures found by barcode lookup may belong to someone else.</p>}
            <div className="actions tight">
              <button className="primary" disabled={busy} onClick={send}>{busy ? "Sending…" : "Send now"}</button>
              <button className="btn" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
