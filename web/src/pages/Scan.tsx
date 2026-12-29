import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { accountId } from "../lib/account";
import { supabase } from "../lib/supabase";
import { money } from "../lib/format";
import { parseScan, displayGtin, RepeatFilter, WedgeDetector } from "../lib/barcode";
import { allocateLot, buyCheck, countVariance, round2, type Allocation } from "../lib/inventory";
import type { Candidate } from "../lib/lookup";
import { feedback, startCamera, warmUp, type CameraSession } from "../lib/camera";
import { flushQueue, queueAll, queuePut, type QueuedMovement } from "../lib/scanQueue";
import {
  addIdentifiers, addLocation, blobToBase64, createAcquisition, loadLocations, loadProducts, loadTemplates, lookup, recentSales,
  type Location, type LookupResponse, type Product, type Template,
} from "../lib/inventoryData";
import ProductForm from "../components/ProductForm";
import CoreDetails from "../components/CoreDetails";
import { CORE_FIELDS, coreValues, missingCore } from "../lib/inventory";
import { CameraIcon, CloseIcon } from "../components/Icons";

type Mode = "receive" | "count" | "lookup" | "buy";

interface Line {
  key: string;          // product id
  productId: string;
  label: string;
  sku: string;
  quantity: number;
  unitCost: string;     // typed, receive without a lot
  estValue: string;     // lot "by value"
}

interface Current {
  code: string;
  display: string | null;
  gtin: string | null;
  res: LookupResponse | null;
  busy: boolean;
  error: string | null;
  creating: Candidate | null;
}

const MODES: [Mode, string, string][] = [
  ["receive", "Receive", "Add stock you bought"],
  ["count", "Count", "Count a shelf or tote"],
  ["lookup", "Look up", "What is it, how many do I have"],
  ["buy", "Buy check", "Worth buying at this price?"],
];

const batchKey = () => `recatch.scanBatch.${accountId()}`;

export default function Scan() {
  const [mode, setMode] = useState<Mode>("receive");
  const [templates, setTemplates] = useState<Template[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationId, setLocationId] = useState<string>("");
  const [products, setProducts] = useState<Product[]>([]);
  const [onHand, setOnHand] = useState<Map<string, number>>(new Map());
  const [lines, setLines] = useState<Line[]>(() => {
    try { return JSON.parse(localStorage.getItem(batchKey()) ?? "[]"); } catch { return []; }
  });
  const [cur, setCur] = useState<Current | null>(null);
  const [camOn, setCamOn] = useState(false);
  const [camErr, setCamErr] = useState<string | null>(null);
  const [torch, setTorch] = useState(false);
  const [zoom, setZoom] = useState(false);
  const [typed, setTyped] = useState("");
  const [queue, setQueue] = useState({ waiting: 0, failed: 0 });
  const [msg, setMsg] = useState<string | null>(null);
  const [lot, setLot] = useState({ on: false, total: "", allocation: "equal" as Allocation, kind: "lot", source: "" });
  const [expected, setExpected] = useState<Map<string, number> | null>(null);
  const [zeroMissing, setZeroMissing] = useState(false);
  const [ask, setAsk] = useState("");
  const [buyInfo, setBuyInfo] = useState<{ salePrice: number | null; basis: string } | null>(null);
  const [saving, setSaving] = useState(false);
  // A known item that was added but is missing some of the seven details.
  const [needsInfo, setNeedsInfo] = useState<{ id: string; title: string; missing: string[] } | null>(null);

  const video = useRef<HTMLVideoElement>(null);
  const session = useRef<CameraSession | null>(null);
  const repeat = useRef(new RepeatFilter(1500));
  const wedge = useRef(new WedgeDetector());
  const handleRef = useRef<(code: string) => void>(() => {});

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const takenSkus = useMemo(() => new Set(products.map((p) => p.sku)), [products]);

  const refreshProducts = useCallback(async () => {
    const r = await loadProducts();
    setProducts(r.products);
    setOnHand(new Map([...r.stock].map(([k, s]) => [k, s.on_hand])));
  }, []);

  const refreshQueue = useCallback(async () => {
    try {
      const r = await flushQueue(accountId());
      setQueue({ waiting: r.waiting, failed: r.failed });
    } catch {
      const all = await queueAll().catch(() => [] as QueuedMovement[]);
      setQueue({ waiting: all.filter((m) => m.status === "queued").length, failed: all.filter((m) => m.status === "failed").length });
    }
  }, []);

  useEffect(() => {
    loadTemplates().then(setTemplates);
    loadLocations().then(setLocations);
    refreshProducts().catch(() => {});
    warmUp().catch(() => {});
    refreshQueue();
    const t = window.setInterval(refreshQueue, 15_000);
    window.addEventListener("online", refreshQueue);
    return () => { window.clearInterval(t); window.removeEventListener("online", refreshQueue); };
  }, [refreshProducts, refreshQueue]);

  useEffect(() => { localStorage.setItem(batchKey(), JSON.stringify(lines)); }, [lines]);

  // Count mode: what the ledger expects at this location.
  useEffect(() => {
    if (mode !== "count") return;
    setExpected(null);
    let q = supabase.from("inventory_by_location").select("product_id, location_id, on_hand").eq("user_id", accountId());
    q = locationId ? q.eq("location_id", locationId) : q.is("location_id", null);
    q.then(({ data }) => setExpected(new Map((data ?? []).filter((r) => Number(r.on_hand) !== 0).map((r) => [r.product_id as string, Number(r.on_hand)]))));
  }, [mode, locationId]);

  /* ---------- adding to the batch ---------- */

  const addLine = useCallback((p: { id: string; title: string; sku: string; variant?: string | null }, qty = 1) => {
    setLines((ls) => {
      const i = ls.findIndex((l) => l.key === p.id);
      if (i >= 0) {
        const copy = [...ls];
        copy[i] = { ...copy[i], quantity: copy[i].quantity + qty };
        return [copy[i], ...copy.filter((_, n) => n !== i)];
      }
      return [{ key: p.id, productId: p.id, label: p.variant ? `${p.title} · ${p.variant}` : p.title, sku: p.sku, quantity: qty, unitCost: "", estValue: "" }, ...ls];
    });
  }, []);

  const choose = useCallback(async (c: Candidate, gtin: string | null) => {
    if (!c.productId) {
      setCur((x) => (x ? { ...x, creating: c } : x));
      return;
    }
    // Teach the barcode to this product so the next scan goes straight through.
    if (gtin) addIdentifiers(c.productId, [{ kind: "gtin", value: gtin }]).catch(() => {});
    const p = productById.get(c.productId);
    const prod = p ?? { id: c.productId, title: c.title, sku: c.sku ?? "", variant: c.variant };
    if (mode === "receive" || mode === "count") {
      addLine(prod);
      feedback(true);
      setCur(null);
      setMsg(`Added ${prod.title}${prod.variant ? ` · ${prod.variant}` : ""}`);
      const missing = missingCore(coreValues(p ?? c));
      setNeedsInfo(missing.length ? { id: prod.id, title: prod.title, missing: missing.map((k) => CORE_FIELDS.find((f) => f.key === k)!.label) } : null);
    } else {
      setCur((x) => (x ? { ...x, res: x.res ? { ...x.res, candidates: [c], ambiguous: false, needsConfirm: false } : x.res } : x));
      if (mode === "buy") loadBuyInfo(c);
    }
  }, [productById, mode, addLine]);

  async function loadBuyInfo(c: Candidate) {
    setBuyInfo(null);
    const p = c.productId ? productById.get(c.productId) : null;
    const sales = await recentSales(p?.sku ?? c.sku);
    if (sales.avgPrice != null) setBuyInfo({ salePrice: sales.avgPrice, basis: `your average sale price, ${sales.units} sold in 90 days` });
    else if (p?.list_price != null) setBuyInfo({ salePrice: p.list_price, basis: "your list price (no recent sales)" });
    else setBuyInfo({ salePrice: null, basis: "no sales or price yet: type what it sells for" });
  }

  const handle = useCallback(async (raw: string) => {
    const code = raw.trim();
    if (!code || cur?.busy) return;
    const parsed = parseScan(code);
    // Two decoders can spell one barcode differently (UPC-A or EAN-13, with or without an add-on): count it once.
    if (!repeat.current.accept(parsed.gtin ?? code, performance.now())) return;
    setMsg(null);
    setNeedsInfo(null);
    setBuyInfo(null);
    if (parsed.badCheckDigit) {
      feedback(false);
      setCur({ code, display: null, gtin: null, res: null, busy: false, error: "That barcode didn't read cleanly (check digit is wrong). Scan it again.", creating: null });
      return;
    }
    setCur({ code, display: parsed.gtin ? displayGtin(parsed.gtin) : code, gtin: parsed.gtin, res: null, busy: true, error: null, creating: null });
    try {
      const res = await lookup({ code });
      if (res.error) {
        feedback(false);
        setCur((x) => x && { ...x, busy: false, error: res.error! });
        return;
      }
      const own = res.candidates.filter((c) => c.productId);
      const auto = own.length === 1 && !res.ambiguous && !res.needsConfirm && res.candidates.length >= 1 && res.candidates[0].productId;
      // Not in your inventory and at most one outside match: go straight to the form, filled with what's known.
      const creating = !own.length && res.candidates.length <= 1 && !res.needsConfirm
        ? res.candidates[0] ?? { title: "", gtin: parsed.gtin, sources: {}, confidence: 0 }
        : null;
      setCur((x) => x && { ...x, res, busy: false, creating });
      if (auto) await choose(res.candidates[0], parsed.gtin);
      else feedback(res.candidates.length > 0);
      if (mode === "buy" && res.candidates.length === 1) loadBuyInfo(res.candidates[0]);
    } catch (e) {
      feedback(false);
      setCur((x) => x && { ...x, busy: false, error: (e as Error).message || "Lookup failed. Check your connection." });
    }
  }, [cur?.busy, choose, mode]);

  handleRef.current = handle;

  // Keyboard-wedge scanners (USB, Bluetooth) type the code and press Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT") && !t.dataset.scan;
      const code = wedge.current.key(e.key, e.timeStamp || performance.now());
      if (code && !inField) {
        e.preventDefault();
        handleRef.current(code);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ---------- camera ---------- */

  async function startCam() {
    setCamErr(null);
    if (!video.current) return;
    try {
      session.current = await startCamera(video.current, (r) => handleRef.current(r.text));
      setCamOn(true);
      // The camera still works for photos when the decoder can't load, so say so instead of silently reading nothing.
      warmUp().catch(() => setCamErr("The barcode reader couldn't load. Reload the page, or use a scanner or type the code."));
    } catch (e) {
      const name = (e as DOMException).name;
      setCamErr(name === "NotAllowedError" ? "Camera access was blocked. Allow the camera for this site in your browser settings, or use a scanner or type the code."
        : name === "NotFoundError" ? "No camera found. Use a USB or Bluetooth scanner, or type the code."
        : "The camera couldn't start. Use a scanner or type the code.");
    }
  }
  function stopCam() {
    session.current?.stop();
    session.current = null;
    setCamOn(false);
    setTorch(false);
    setZoom(false);
  }
  useEffect(() => () => session.current?.stop(), []);

  /** Photo of the card → what Claude read (for the form's "Snap the card"). */
  async function readCardPhoto(): Promise<Candidate | null> {
    const blob = (session.current && await session.current.snapshot()) || await pickPhoto();
    if (!blob) return null;
    const res = await lookup({ code: cur?.code && cur.code !== "photo" ? cur.code : undefined, photos: [{ mime: blob.type || "image/jpeg", data: await blobToBase64(blob) }] });
    if (res.error) throw new Error(res.error);
    if (res.quotaHit) throw new Error("Today's limit for photo reads is used up. Type the details in.");
    return res.candidates.find((c) => Object.values(c.sources).includes("claude")) ?? null;
  }

  async function snapCard() {
    let blob: Blob | null = null;
    if (session.current) blob = await session.current.snapshot();
    if (!blob) {
      blob = await pickPhoto();
      if (!blob) return;
    }
    const gtin = cur?.gtin ?? null;
    setCur((x) => ({ code: x?.code ?? "photo", display: x?.display ?? null, gtin, res: x?.res ?? null, busy: true, error: null, creating: null }));
    try {
      const data = await blobToBase64(blob);
      const res = await lookup({ code: cur?.code && cur.code !== "photo" ? cur.code : undefined, photos: [{ mime: blob.type || "image/jpeg", data }] });
      if (res.error) throw new Error(res.error);
      const own = res.candidates.filter((c) => c.productId);
      const creating = !own.length && res.candidates.length <= 1 && !res.needsConfirm
        ? res.candidates[0] ?? { title: "", gtin, sources: {}, confidence: 0 }
        : null;
      setCur((x) => x && { ...x, res, busy: false, creating });
      feedback(res.candidates.length > 0);
    } catch (e) {
      setCur((x) => x && { ...x, busy: false, error: (e as Error).message });
    }
  }

  /* ---------- saving ---------- */

  const totalUnits = lines.reduce((a, l) => a + l.quantity, 0);

  const lotCosts = useMemo(() => {
    const total = Number(lot.total);
    if (!lot.on || !(total > 0)) return null;
    return allocateLot(total, lines.map((l) => ({
      key: l.key, quantity: l.quantity,
      estValue: l.estValue ? Number(l.estValue) : null,
      manualUnitCost: l.unitCost ? Number(l.unitCost) : null,
    })), lot.allocation);
  }, [lot, lines]);

  async function saveReceive() {
    if (!lines.length) return;
    setSaving(true);
    try {
      let acquisitionId: string | null = null;
      if (lot.on && Number(lot.total) > 0) {
        const a = await createAcquisition({
          kind: lot.kind, source: lot.source.trim() || null, total_cost: Number(lot.total), allocation: lot.allocation,
          acquired_on: new Date().toISOString().slice(0, 10),
        });
        acquisitionId = a.id;
      }
      const now = new Date().toISOString();
      for (const l of lines) {
        const unit = lotCosts ? lotCosts.get(l.key) ?? null : l.unitCost ? Number(l.unitCost) : null;
        await queuePut({
          client_id: crypto.randomUUID(), user_id: accountId(), product_id: l.productId, location_id: locationId || null,
          kind: "receive", quantity: l.quantity, unit_cost: unit, acquisition_id: acquisitionId, occurred_at: now,
          label: l.label, status: "queued",
        });
      }
      setLines([]);
      setLot({ on: false, total: "", allocation: "equal", kind: "lot", source: "" });
      setMsg(`Saved ${totalUnits} unit${totalUnits === 1 ? "" : "s"}.`);
      await refreshQueue();
      refreshProducts().catch(() => {});
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const variance = useMemo(() => {
    if (mode !== "count" || !expected) return [];
    const counted = new Map(lines.map((l) => [l.productId, l.quantity]));
    const rows = countVariance(expected, counted);
    return zeroMissing ? rows : rows.filter((r) => counted.has(r.productId));
  }, [mode, expected, lines, zeroMissing]);

  async function finishCount() {
    if (!variance.length) return;
    setSaving(true);
    try {
      const now = new Date().toISOString();
      for (const r of variance) {
        const l = lines.find((x) => x.productId === r.productId);
        await queuePut({
          client_id: crypto.randomUUID(), user_id: accountId(), product_id: r.productId, location_id: locationId || null,
          kind: "count", quantity: 0, counted: r.counted, occurred_at: now,
          label: l?.label ?? productById.get(r.productId)?.title ?? "Product", status: "queued",
        });
      }
      const changed = variance.filter((r) => r.difference !== 0).length;
      setLines([]);
      setMsg(`Count saved: ${variance.length} product${variance.length === 1 ? "" : "s"}, ${changed} changed.`);
      await refreshQueue();
      refreshProducts().catch(() => {});
      setExpected(null);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function newLocation() {
    const name = window.prompt("Name for the new location (shelf, tote, bin):");
    if (!name?.trim()) return;
    try {
      const l = await addLocation(name);
      setLocations((ls) => [...ls, l].sort((a, b) => a.name.localeCompare(b.name)));
      setLocationId(l.id);
    } catch (e) {
      setMsg((e as Error).message);
    }
  }

  function setLine(key: string, patch: Partial<Line>) {
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)).filter((l) => l.quantity > 0));
  }

  /* ---------- render ---------- */

  const res = cur?.res;
  const single = res && res.candidates.length === 1 && !res.ambiguous && !res.needsConfirm ? res.candidates[0] : null;
  const buy = mode === "buy" && single && buyInfo ? buyCheck({ ask: Number(ask) || 0, salePrice: buyInfo.salePrice }) : null;

  return (
    <div className="stack scan-page">
      <div className="row-between">
        <div className="page-head"><h1>Scan</h1><span className="muted small">Camera, USB or Bluetooth scanner, or type the code</span></div>
        <Link to="/inventory" className="btn">Inventory</Link>
      </div>

      <div className="chips" role="tablist" aria-label="Scan mode">
        {MODES.map(([k, label, hint]) => (
          <button key={k} role="tab" aria-selected={mode === k} title={hint} className={`chip-btn btn${mode === k ? " on" : ""}`}
            onClick={() => { setMode(k); setCur(null); setMsg(null); }}>{label}</button>
        ))}
      </div>

      {(mode === "receive" || mode === "count") && (
        <div className="row-wrap">
          <label className="field inline">Location
            <select value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              <option value="">Unassigned</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </label>
          <button className="btn sm" onClick={newLocation}>New location</button>
        </div>
      )}

      <section className="card scan-camera">
        <div className={`viewfinder${camOn ? " live" : ""}`}>
          <video ref={video} muted playsInline aria-label="Camera" />
          {camOn && <div className="aim" aria-hidden="true" />}
          {!camOn && (
            <div className="viewfinder-idle">
              <button className="btn primary" onClick={startCam}><CameraIcon size={20} />Start camera</button>
              <span className="muted small">A USB or Bluetooth scanner works any time on this page.</span>
            </div>
          )}
        </div>
        {camErr && <p className="error">{camErr}</p>}
        <div className="row-wrap scan-controls">
          {camOn && <button className="btn" onClick={stopCam}>Stop camera</button>}
          {camOn && session.current?.hasTorch && (
            <button className={`btn${torch ? " on" : ""}`} onClick={async () => { if (await session.current!.torch(!torch)) setTorch(!torch); }}>Torch {torch ? "off" : "on"}</button>
          )}
          {camOn && session.current?.hasZoom && (
            <button className={`btn${zoom ? " on" : ""}`} aria-pressed={zoom} onClick={async () => { if (await session.current!.zoom(!zoom)) setZoom(!zoom); }}>Zoom 2×</button>
          )}
          <button className="btn" onClick={snapCard}>Snap the card</button>
          <form className="grow" onSubmit={(e) => { e.preventDefault(); repeat.current.clear(); handle(typed); setTyped(""); }}>
            <input data-scan="1" className="grow" inputMode="numeric" aria-label="Type a barcode or toy number" placeholder="Type code"
              value={typed} onChange={(e) => setTyped(e.target.value)} />
            <button className="btn" type="submit" disabled={!typed.trim()}>Go</button>
          </form>
        </div>
      </section>

      {msg && <div className="banner ok" role="status">{msg}</div>}
      {needsInfo && (
        <div className="banner warn row-between" role="status">
          <span>{needsInfo.title} is missing {needsInfo.missing.join(", ")}.</span>
          <Link className="btn sm" to={`/inventory/${needsInfo.id}?edit=1`}>Fill in</Link>
        </div>
      )}

      {cur && (
        <section className="card scan-result" aria-live="polite">
          <div className="row-between">
            <span className="muted small mono">{cur.display ?? cur.code}</span>
            <button className="icon-btn" aria-label="Close" onClick={() => setCur(null)}><CloseIcon /></button>
          </div>
          {cur.busy && <p className="muted">Looking it up…</p>}
          {cur.error && <p className="error">{cur.error}</p>}
          {res?.note && <p className="muted small">{res.note}</p>}

          {cur.creating ? (
            <ProductForm key={cur.code} templates={templates} candidate={cur.creating} gtin={cur.gtin} takenSkus={takenSkus}
              onSnap={readCardPhoto}
              onCancel={() => setCur((x) => x && { ...x, creating: null })}
              onSaved={(p) => {
                setProducts((ps) => [p, ...ps]);
                if (mode === "receive" || mode === "count") { addLine(p); setCur(null); setMsg(`Added ${p.title}`); }
                else setCur((x) => x && { ...x, creating: null, res: { ...(x.res ?? { ambiguous: false, sharedBarcode: false, needsConfirm: false, parsed: null }), candidates: [{ productId: p.id, title: p.title, sku: p.sku, variant: p.variant, sources: {}, confidence: 1 }] } });
              }} />
          ) : res && !cur.busy && (
            <>
              {res.needsConfirm && (
                <div className="banner warn">Chase signs on this one: check the card before picking. A Treasure Hunt is never matched to the common car on its own.</div>
              )}
              {(res.ambiguous || res.sharedBarcode) && (
                <p className="small">This barcode is on more than one product. Pick the right one, or snap the card so Claude can read the toy number.</p>
              )}
              {res.candidates.length === 0 && (
                <div className="stack-sm">
                  <p>Not found in your inventory or the barcode database.</p>
                  <div className="row-wrap">
                    <button className="btn primary" onClick={() => setCur((x) => x && { ...x, creating: { title: "", gtin: x.gtin, sources: {}, confidence: 0 } })}>Add as new product</button>
                    <button className="btn" onClick={snapCard}>Snap the card</button>
                  </div>
                </div>
              )}
              <ul className="candidates">
                {res.candidates.map((c, i) => {
                  const p = c.productId ? productById.get(c.productId) : null;
                  const have = c.productId ? onHand.get(c.productId) ?? 0 : null;
                  return (
                    <li key={c.productId ?? `${c.title}-${i}`} className="candidate">
                      {c.imageUrl && <img src={c.imageUrl} alt="" loading="lazy" referrerPolicy="no-referrer" />}
                      <div className="grow">
                        <b>{c.title}</b>
                        {c.isChase && <span className="pill warn">{c.variant || "Chase"}</span>}
                        <div className="muted small">{[c.brand, c.attributes?.collection, c.attributes?.series, c.attributes?.year, c.mpn, c.condition, p?.sku ?? c.sku].filter(Boolean).join(" · ")}</div>
                        <div className="small">
                          {c.productId ? <>You have <b>{have}</b>{p?.list_price != null && <> · priced {money(p.list_price)}</>}</> : <span className="muted">New to your inventory</span>}
                          {c.unitCost != null && <> · cost {money(c.unitCost)}</>}
                        </div>
                      </div>
                      <div className="stack-sm">
                        {c.productId
                          ? <button className="btn primary sm" onClick={() => choose(c, cur.gtin)}>{mode === "receive" ? "Receive" : mode === "count" ? "Count" : "This one"}</button>
                          : <button className="btn sm" onClick={() => choose(c, cur.gtin)}>Add product</button>}
                        {c.productId && <Link className="small" to={`/inventory/${c.productId}`}>Open</Link>}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {(mode === "lookup" || mode === "buy") && single?.productId && !cur.creating && (
            <CoreDetails item={productById.get(single.productId) ?? single} productId={single.productId} />
          )}

          {mode === "buy" && single && !cur.creating && (
            <div className="buy-check stack-sm">
              <div className="row-wrap">
                <label className="field inline">Asking price<input inputMode="decimal" value={ask} onChange={(e) => setAsk(e.target.value)} placeholder="0.00" /></label>
                {buyInfo && buyInfo.salePrice == null && (
                  <label className="field inline">Sells for<input inputMode="decimal" onChange={(e) => setBuyInfo({ salePrice: Number(e.target.value) || null, basis: "what you typed" })} placeholder="0.00" /></label>
                )}
              </div>
              {!buyInfo && <p className="muted small">Checking your sales…</p>}
              {buy && buyInfo && (
                <div className={`verdict ${buy.verdict}`}>
                  {buy.verdict === "unknown" ? <span>Type an asking price and what it sells for.</span> : (
                    <>
                      <b>{buy.verdict === "buy" ? "Buy" : buy.verdict === "thin" ? "Thin margin" : "Pass"}</b>
                      <span> · profit {money(buy.profit)} after {money(buy.fees)} eBay fees</span>
                      <div className="muted small">Sale price {money(buyInfo.salePrice)} from {buyInfo.basis}. Fees use eBay's 13.25% + $0.30; shipping not counted.</div>
                    </>
                  )}
                </div>
              )}
              {single.productId && Number(ask) > 0 && (
                <button className="btn" onClick={() => {
                  const p = productById.get(single.productId!) ?? { id: single.productId!, title: single.title, sku: single.sku ?? "", variant: single.variant };
                  addLine(p);
                  setLines((ls) => ls.map((l) => (l.key === p.id ? { ...l, unitCost: String(round2(Number(ask))) } : l)));
                  setMode("receive");
                  setCur(null);
                  setMsg(`Bought it: ${p.title} is in your receive batch at ${money(Number(ask))}.`);
                }}>Bought it → receive</button>
              )}
            </div>
          )}
        </section>
      )}

      {(mode === "receive" || mode === "count") && (
        <section className="card">
          <div className="row-between">
            <h2>{mode === "receive" ? "Receive batch" : "Count"} <span className="muted small">{totalUnits} unit{totalUnits === 1 ? "" : "s"}, {lines.length} product{lines.length === 1 ? "" : "s"}</span></h2>
            {lines.length > 0 && <button className="btn sm" onClick={() => { if (window.confirm("Clear this batch? Nothing has been saved yet.")) setLines([]); }}>Clear</button>}
          </div>

          {mode === "receive" && (
            <div className="stack-sm">
              <label className="check-line"><input type="checkbox" checked={lot.on} onChange={(e) => setLot({ ...lot, on: e.target.checked })} />Bought as a lot (one price for everything)</label>
              {lot.on && (
                <div className="row-wrap">
                  <label className="field inline">Lot total<input inputMode="decimal" value={lot.total} onChange={(e) => setLot({ ...lot, total: e.target.value })} placeholder="0.00" /></label>
                  <label className="field inline">Split cost
                    <select value={lot.allocation} onChange={(e) => setLot({ ...lot, allocation: e.target.value as Allocation })}>
                      <option value="equal">Equally per unit</option>
                      <option value="by_value">By what each sells for</option>
                      <option value="manual">I'll type some costs</option>
                    </select>
                  </label>
                  <label className="field inline">From
                    <select value={lot.kind} onChange={(e) => setLot({ ...lot, kind: e.target.value })}>
                      <option value="lot">Lot</option><option value="show">Show</option><option value="trade">Trade</option><option value="estate">Estate sale</option><option value="other">Other</option>
                    </select>
                  </label>
                  <label className="field inline grow">Seller or note<input value={lot.source} onChange={(e) => setLot({ ...lot, source: e.target.value })} placeholder="optional" /></label>
                </div>
              )}
            </div>
          )}

          {lines.length === 0 ? <p className="muted">Scan items to add them here. The batch is kept on this device until you save.</p> : (
            <div className="scroll-x">
              <table className="data">
                <thead><tr><th>Product</th><th className="num">Qty</th>
                  {mode === "receive" && lot.on && lot.allocation === "by_value" && <th className="num">Sells for</th>}
                  {mode === "receive" && <th className="num">Unit cost</th>}
                  {mode === "count" && expected && <th className="num">Expected</th>}
                </tr></thead>
                <tbody>
                  {lines.map((l) => (
                    <tr key={l.key}>
                      <td>{l.label}<div className="muted small mono">{l.sku}</div></td>
                      <td className="num nowrap">
                        <button className="icon-btn" aria-label="One fewer" onClick={() => setLine(l.key, { quantity: l.quantity - 1 })}>−</button>
                        <input className="qty" inputMode="numeric" aria-label="Quantity" value={l.quantity}
                          onChange={(e) => setLine(l.key, { quantity: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} />
                        <button className="icon-btn" aria-label="One more" onClick={() => setLine(l.key, { quantity: l.quantity + 1 })}>+</button>
                      </td>
                      {mode === "receive" && lot.on && lot.allocation === "by_value" && (
                        <td className="num"><input className="money-in" inputMode="decimal" aria-label="Sells for" value={l.estValue} onChange={(e) => setLine(l.key, { estValue: e.target.value })} /></td>
                      )}
                      {mode === "receive" && (
                        <td className="num">
                          {lotCosts && lot.allocation !== "manual"
                            ? money(lotCosts.get(l.key) ?? 0)
                            : <input className="money-in" inputMode="decimal" aria-label="Unit cost" placeholder={lotCosts ? money(lotCosts.get(l.key) ?? 0) : "0.00"} value={l.unitCost} onChange={(e) => setLine(l.key, { unitCost: e.target.value })} />}
                        </td>
                      )}
                      {mode === "count" && expected && <td className="num">{expected.get(l.productId) ?? 0}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {mode === "receive" && (
            <div className="row-between">
              <span className="muted small">{lotCosts ? `Lot ${money(Number(lot.total))} split over ${totalUnits} units` : "Leave unit cost blank to fill it in later from a receipt."}</span>
              <button className="btn primary" disabled={!lines.length || saving} onClick={saveReceive}>{saving ? "Saving…" : `Save ${totalUnits} unit${totalUnits === 1 ? "" : "s"}`}</button>
            </div>
          )}

          {mode === "count" && (
            <div className="stack-sm">
              {expected && expected.size > 0 && (
                <label className="check-line"><input type="checkbox" checked={zeroMissing} onChange={(e) => setZeroMissing(e.target.checked)} />
                  I counted the whole location: set items I didn't scan to 0 ({[...expected.keys()].filter((id) => !lines.some((l) => l.productId === id)).length} items)</label>
              )}
              {variance.some((r) => r.difference !== 0) && (
                <ul className="variance small">
                  {variance.filter((r) => r.difference !== 0).map((r) => (
                    <li key={r.productId}>{productById.get(r.productId)?.title ?? lines.find((l) => l.productId === r.productId)?.label ?? "Product"}: expected {r.expected}, counted {r.counted}
                      <b className={r.difference < 0 ? "neg" : "pos"}> {r.difference > 0 ? "+" : ""}{r.difference}</b></li>
                  ))}
                </ul>
              )}
              <div className="row-between">
                <span className="muted small">{expected ? "Saving sets each product's stock at this location to what you counted." : "Loading what the ledger expects…"}</span>
                <button className="btn primary" disabled={!variance.length || saving || !expected} onClick={finishCount}>{saving ? "Saving…" : "Finish count"}</button>
              </div>
            </div>
          )}
        </section>
      )}

      {(queue.waiting > 0 || queue.failed > 0) && (
        <p className={`small ${queue.failed ? "error" : "muted"}`}>
          {queue.waiting > 0 && `${queue.waiting} change${queue.waiting === 1 ? "" : "s"} waiting to send (offline). They'll send when you're back online. `}
          {queue.failed > 0 && `${queue.failed} change${queue.failed === 1 ? "" : "s"} couldn't be saved. `}
        </p>
      )}
    </div>
  );
}

function pickPhoto(): Promise<Blob | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/jpeg,image/png,image/webp";
    input.setAttribute("capture", "environment");
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.click();
  });
}
