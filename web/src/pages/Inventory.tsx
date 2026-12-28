import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAccount } from "../lib/account";
import { money } from "../lib/format";
import { daysSince } from "../lib/inventory";
import { loadProducts, loadTemplates, type Product, type Stock, type Template } from "../lib/inventoryData";
import ProductForm from "../components/ProductForm";
import { CameraIcon, DownloadIcon, SearchIcon } from "../components/Icons";
import { download, toCsv } from "../lib/csv";

type Filter = "in_stock" | "all" | "out" | "chase";

export default function Inventory() {
  const { can } = useAccount();
  const canEdit = can("inventory", "edit");
  const navigate = useNavigate();
  const [products, setProducts] = useState<Product[] | null>(null);
  const [stock, setStock] = useState<Map<string, Stock>>(new Map());
  const [templates, setTemplates] = useState<Template[]>([]);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("in_stock");
  const [type, setType] = useState("");
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    loadProducts().then((r) => { setProducts(r.products); setStock(r.stock); }).catch((e) => setErr(e.message));
    loadTemplates().then(setTemplates);
  }, []);

  const rows = useMemo(() => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    return (products ?? []).filter((p) => {
      const on = stock.get(p.id)?.on_hand ?? 0;
      if (filter === "in_stock" && on <= 0) return false;
      if (filter === "out" && on > 0) return false;
      if (filter === "chase" && !p.is_chase) return false;
      if (type && p.template !== type) return false;
      const hay = `${p.title} ${p.sku} ${p.mpn ?? ""} ${p.brand ?? ""} ${p.variant ?? ""}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [products, stock, q, filter, type]);

  const totals = useMemo(() => {
    let units = 0, cost = 0, list = 0, inStock = 0;
    for (const p of products ?? []) {
      const s = stock.get(p.id);
      const on = s?.on_hand ?? 0;
      if (on <= 0) continue;
      inStock++;
      units += on;
      cost += on * (p.cost_override ?? s?.avg_cost ?? 0);
      list += on * (p.list_price ?? 0);
    }
    return { units, cost, list, inStock };
  }, [products, stock]);

  const takenSkus = useMemo(() => new Set((products ?? []).map((p) => p.sku)), [products]);

  function exportCsv() {
    download("inventory.csv", toCsv(rows.map((p) => {
      const s = stock.get(p.id);
      return {
        sku: p.sku, title: p.title, brand: p.brand ?? "", mpn: p.mpn ?? "", variant: p.variant ?? "", chase: p.is_chase ? "yes" : "",
        condition: p.condition ?? "", on_hand: String(s?.on_hand ?? 0), avg_cost: s?.avg_cost != null ? s.avg_cost.toFixed(2) : "",
        list_price: p.list_price != null ? p.list_price.toFixed(2) : "",
      };
    }), ["sku", "title", "brand", "mpn", "variant", "chase", "condition", "on_hand", "avg_cost", "list_price"]));
  }

  return (
    <div className="stack">
      <div className="row-between">
        <div className="page-head"><h1>Inventory</h1><span className="muted small">The stock every channel will follow</span></div>
        <div className="row-wrap">
          {canEdit && <Link to="/scan" className="btn primary"><CameraIcon size={18} />Scan</Link>}
          {canEdit && <button className="btn" onClick={() => setAdding(true)}>Add product</button>}
          {canEdit && <Link to="/inventory/import" className="btn">Import from Woo</Link>}
          {canEdit && <Link to="/inventory/publish" className="btn">Publish</Link>}
          {canEdit && <Link to="/inventory/sync" className="btn">Store sync</Link>}
          <button className="btn" onClick={exportCsv} disabled={!rows.length}><DownloadIcon size={16} />CSV</button>
        </div>
      </div>

      {adding && (
        <section className="card">
          <h2>New product</h2>
          <ProductForm templates={templates} takenSkus={takenSkus} onCancel={() => setAdding(false)}
            onSaved={(p) => navigate(`/inventory/${p.id}`)} />
        </section>
      )}

      <div className="kpis">
        <div className="card kpi"><span className="eyebrow">Units on hand</span><b className="big-number sm">{totals.units.toLocaleString()}</b><span className="muted small">{totals.inStock} products in stock</span></div>
        <div className="card kpi"><span className="eyebrow">At cost</span><b className="big-number sm">{money(totals.cost)}</b><span className="muted small">average cost of what's on hand</span></div>
        <div className="card kpi"><span className="eyebrow">At list price</span><b className="big-number sm">{money(totals.list)}</b><span className="muted small">products with a price</span></div>
      </div>

      <section className="card list-card">
        <div className="row-wrap table-tools">
          <label className="search grow"><SearchIcon /><input aria-label="Search inventory" placeholder="Search name, SKU, toy #, brand" value={q} onChange={(e) => setQ(e.target.value)} /></label>
          <select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {templates.map((t) => <option key={t.key} value={t.key}>{t.name}</option>)}
          </select>
          <div className="chips" role="group" aria-label="Show">
            {([["in_stock", "In stock"], ["out", "Out of stock"], ["chase", "Chase only"], ["all", "All"]] as [Filter, string][]).map(([k, label]) => (
              <button key={k} className={`chip-btn btn${filter === k ? " on" : ""}`} onClick={() => setFilter(k)} aria-pressed={filter === k}>{label}</button>
            ))}
          </div>
        </div>
        {err && <p className="error pad">{err}</p>}
        {!products ? <p className="muted pad">Loading…</p> : rows.length === 0 ? (
          <div className="empty pad">
            {products.length === 0
              ? <p>No products yet. {canEdit ? <><Link to="/inventory/import">Import your WooCommerce products</Link>, scan your first item with <Link to="/scan">Scan</Link>, or add one by hand.</> : "Nothing has been added to this account yet."}</p>
              : <p className="muted">Nothing matches. Try “All”.</p>}
          </div>
        ) : (
          <div className="scroll-x">
            <table className="data inv-table">
              <thead><tr><th>Product</th><th>SKU</th><th className="hide-sm">Condition</th><th className="num">On hand</th><th className="num">Cost</th><th className="num">Price</th><th className="num hide-sm">Age</th></tr></thead>
              <tbody>
                {rows.map((p) => {
                  const s = stock.get(p.id);
                  const age = daysSince(s?.first_received_at);
                  return (
                    <tr key={p.id}>
                      <td>
                        <Link to={`/inventory/${p.id}`} className="strong">{p.title}</Link>
                        {p.is_chase && <span className="pill warn">{p.variant || "Chase"}</span>}
                        {!p.is_chase && p.variant && <span className="pill">{p.variant}</span>}
                        {p.grade && <span className="pill">{p.grade.grader} {p.grade.grade}</span>}
                        <div className="muted small">{[p.brand, p.mpn, p.attributes?.series].filter(Boolean).join(" · ")}</div>
                      </td>
                      <td className="mono small nowrap">{p.sku}</td>
                      <td className="hide-sm small">{p.condition ?? "—"}</td>
                      <td className="num">{s?.on_hand ?? 0}</td>
                      <td className="num">{p.cost_override != null ? money(p.cost_override) : s?.avg_cost != null ? money(s.avg_cost) : "—"}</td>
                      <td className="num">{p.list_price != null ? money(p.list_price) : "—"}</td>
                      <td className="num hide-sm muted small">{age != null && (s?.on_hand ?? 0) > 0 ? `${age} d` : ""}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
