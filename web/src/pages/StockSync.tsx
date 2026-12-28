// Switching a WooCommerce or Shopify store over: from then on this app's stock is what the store shows (docs/inventory/04-channel-sync.md).
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { callChannelSync } from "../lib/channelSync";

interface Store {
  id: string; kind: "woocommerce" | "shopify"; name: string; store_url: string; status: string;
  stock_sync: "off" | "on" | "paused"; switched_over_at: string | null; stock_checked_at: string | null;
  listings: number; synced: number; pending: number; failing: number; last_pushed_at: string | null;
  auto_sync: boolean; stock_synced_at: string | null; stock_error: string | null;
}
interface SyncEvent {
  id: string; channel_id: string | null; product_id: string | null; kind: string; message: string; created_at: string;
  products: { title: string; sku: string } | null;
}
interface SwitchTotals { synced: number; counted: number; kept: number; waiting: number; unknown: number }

const KIND: Record<string, string> = {
  drift: "Changed in the store", short: "Oversold", push_error: "Update refused", switch_diff: "Different at switch-over",
};
const when = (s: string | null) => (s ? new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "never");

export default function StockSync() {
  const [stores, setStores] = useState<Store[] | null>(null);
  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => {
    callChannelSync<{ stores: Store[]; events: SyncEvent[] }>({ action: "status" })
      .then((r) => { setStores(r.stores); setEvents(r.events); })
      .catch((e) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(null);
    load();
  }

  return (
    <div className="stack">
      <div className="page-head">
        <Link to="/inventory" className="muted small">← Inventory</Link>
        <h1>Store stock sync</h1>
        <span className="muted small">After a store is switched over, the stock in this app is what the store shows. Orders in the store come back here as sales.</span>
      </div>

      {err && <p className="error" role="alert">{err}</p>}
      {!stores ? <p className="muted">Loading…</p> : stores.length === 0 ? (
        <section className="card"><p>No WooCommerce or Shopify store is connected. Connect one in <Link to="/settings">Settings → Sales</Link> first.</p></section>
      ) : stores.map((s) => s.stock_sync === "off"
        ? <SwitchOver key={s.id} store={s} busy={busy} run={run} />
        : <Synced key={s.id} store={s} busy={busy} run={run} />)}

      {events.length > 0 && (
        <section className="card stack-sm">
          <h2>Needs a look <span className="pill warn">{events.length}</span></h2>
          <ul className="plain-list">
            {events.map((e) => (
              <li key={e.id} className="row-between">
                <div>
                  <span className="pill">{KIND[e.kind] ?? e.kind}</span>{" "}
                  {e.product_id ? <Link to={`/inventory/${e.product_id}`} className="strong">{e.products?.title ?? "Product"}</Link> : null}
                  {e.products?.sku && <span className="muted small mono"> {e.products.sku}</span>}
                  <div className="small">{e.message}</div>
                  <div className="muted small">{when(e.created_at)}</div>
                </div>
                <button className="btn sm" disabled={!!busy} onClick={() => run("resolve", async () => { await callChannelSync({ action: "resolve", event: e.id }); })}>Done</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

type Run = (label: string, fn: () => Promise<void>) => Promise<void>;

function SwitchOver({ store, busy, run }: { store: Store; busy: string | null; run: Run }) {
  const shopify = store.kind === "shopify";
  const [canWrite, setCanWrite] = useState<boolean | null>(null);
  const [keyErr, setKeyErr] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ page: number; total: number } | null>(null);
  const [totals, setTotals] = useState<SwitchTotals | null>(null);
  const [confirm, setConfirm] = useState(false);

  const [places, setPlaces] = useState<{ locations: { id: string; name: string }[]; current: string | null } | null>(null);

  const checkWrite = useCallback(() => {
    callChannelSync({ action: "check_write", channel: store.id })
      .then(() => { setCanWrite(true); setKeyErr(null); })
      .catch((e) => { setCanWrite(false); setKeyErr(e.message); });
  }, [store.id]);
  useEffect(checkWrite, [checkWrite]);
  useEffect(() => {
    if (shopify) callChannelSync<NonNullable<typeof places>>({ action: "locations", channel: store.id }).then(setPlaces).catch((e) => setKeyErr(e.message));
  }, [shopify, store.id]);

  const pickLocation = (location: string) => run("location", async () => {
    await callChannelSync({ action: "set_location", channel: store.id, location });
    setPlaces((p) => p && { ...p, current: location });
    checkWrite();
  });

  const switchOver = () => run("switch", async () => {
    const sum: SwitchTotals = { synced: 0, counted: 0, kept: 0, waiting: 0, unknown: 0 };
    for (let page = 1, total = 1; page <= total; page++) {
      const r = await callChannelSync<SwitchTotals & { totalPages: number }>({ action: "switch_page", channel: store.id, page });
      total = r.totalPages;
      for (const k of Object.keys(sum) as (keyof SwitchTotals)[]) sum[k] += r[k];
      setProgress({ page, total });
      setTotals({ ...sum });
    }
    await callChannelSync({ action: "switch_finish", channel: store.id });
    await callChannelSync({ action: "sync", channel: store.id });
  });

  return (
    <section className="card stack">
      <h2>{store.name}</h2>
      <ol className="checklist stack-sm">
        <li className={store.listings > 0 ? "done" : undefined}>
          <b>{shopify ? "Add your products to the store." : "Import the store's products."}</b>{" "}
          {store.listings > 0
            ? <span className="ok">{store.listings.toLocaleString()} store products are linked to products here.</span>
            : shopify ? <span><Link to="/inventory/publish">Publish products</Link> first. Ones the store already has are matched by SKU.</span>
            : <span><Link to="/inventory/import">Import from Woo</Link> or <Link to="/inventory/publish">publish products</Link> first.</span>}
        </li>
        <li className={canWrite ? "done" : undefined}>
          <b>{shopify ? "Let the app change stock." : "Give the app a Read/Write key."}</b>{" "}
          {canWrite === null ? <span className="muted">Checking the saved key…</span>
            : canWrite ? <span className="ok">The saved key can update stock.</span>
            : <>
                <span className="warn-text">{keyErr}</span>
                {!shopify && <WriteKeyForm channel={store.id} onDone={() => { setCanWrite(true); setKeyErr(null); }} />}
              </>}
        </li>
        {shopify && (
          <li className={places?.current ? "done" : undefined}>
            <b>Choose the location that holds your stock.</b>
            {places && (
              <label className="field">Shopify location
                <select value={places.current ?? ""} disabled={!!busy} onChange={(e) => pickLocation(e.target.value)}>
                  {!places.current && <option value="">Choose…</option>}
                  {places.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </label>
            )}
            {places && places.locations.length > 1 && <p className="small warn-text">All of this app's stock goes to this one location. Set your products to 0 at the others in Shopify, or the store will sell more than you have.</p>}
          </li>
        )}
        <li>
          <b>Switch over.</b>{" "}
          <span>The app reads each product's stock in the store once:</span>
          <ul className="small">
            <li>Products you haven't scanned or counted here take the store's number.</li>
            <li>Products you have scanned or counted here keep this app's number. Any difference is listed below so you can check it.</li>
            <li>Products the store doesn't track stock for wait until you count them here.</li>
          </ul>
          <span className="small">Then the app turns on stock tracking for each product in the store and sets its number. Prices, titles and descriptions aren't changed.</span>
        </li>
      </ol>

      {progress && <progress className="read-progress" max={progress.total} value={progress.page} aria-label="Switching over" />}
      {totals && (
        <p className="small">
          {totals.synced.toLocaleString()} products now follow this app
          {totals.counted ? ` (${totals.counted.toLocaleString()} took the store's number)` : ""}
          {totals.kept ? `, ${totals.kept.toLocaleString()} kept this app's count` : ""}
          {totals.waiting ? `, ${totals.waiting.toLocaleString()} wait for a count` : ""}.
          {totals.unknown ? ` ${totals.unknown.toLocaleString()} store products aren't linked to products here, so they're left alone.` : ""}
        </p>
      )}

      {!confirm ? (
        <div className="actions tight">
          <button className="primary" disabled={!canWrite || store.listings === 0 || !!busy} onClick={() => setConfirm(true)}>Switch over…</button>
        </div>
      ) : (
        <div className="callout stack-sm">
          <p><b>From now on, change stock here, not in {shopify ? "Shopify" : "WooCommerce"}.</b> Edits made in the store's admin will be set back to this app's number. Orders keep working as they do now.</p>
          <div className="actions tight">
            <button className="primary" disabled={!!busy} onClick={switchOver}>{busy === "switch" ? "Switching over…" : "Switch over now"}</button>
            <button className="btn" disabled={!!busy} onClick={() => setConfirm(false)}>Cancel</button>
          </div>
        </div>
      )}
    </section>
  );
}

function Synced({ store, busy, run }: { store: Store; busy: string | null; run: Run }) {
  const [last, setLast] = useState<string | null>(null);
  const [check, setCheck] = useState<{ page: number; total: number; drift: number } | null>(null);

  const syncNow = () => run("sync", async () => {
    let r: { sold: number; restocked: number; pushed: number; failed: number; more: boolean };
    let sold = 0, pushed = 0, failed = 0, restocked = 0, rounds = 0;
    do {
      r = await callChannelSync({ action: "sync", channel: store.id });
      sold += r.sold; restocked += r.restocked; pushed += r.pushed; failed += r.failed;
    } while (r.more && ++rounds < 10);
    setLast(`${sold} new sales, ${restocked} cancelled orders put back, ${pushed} products updated in the store${failed ? `, ${failed} refused (they'll be tried again)` : ""}.`);
  });

  const checkStore = () => run("check", async () => {
    let drift = 0;
    for (let page = 1, total = 1; page <= total; page++) {
      const r = await callChannelSync<{ drift: number; totalPages: number }>({ action: "check_page", channel: store.id, page });
      total = r.totalPages;
      drift += r.drift;
      setCheck({ page, total, drift });
    }
    await callChannelSync({ action: "sync", channel: store.id });
  });

  return (
    <section className="card stack">
      <div className="row-between">
        <h2>{store.name}</h2>
        {store.stock_sync === "on" ? <span className="pill ok">Following this app</span> : <span className="pill warn">Paused</span>}
      </div>
      <div className="kpi-row">
        <div className="card kpi"><span className="eyebrow">Products synced</span><b className="big-number sm">{store.synced.toLocaleString()}</b><span className="muted small">of {store.listings.toLocaleString()} linked</span></div>
        <div className="card kpi"><span className="eyebrow">Waiting to send</span><b className="big-number sm">{store.pending.toLocaleString()}</b><span className="muted small">last sent {when(store.last_pushed_at)}</span></div>
        <div className="card kpi"><span className="eyebrow">Refused</span><b className="big-number sm">{store.failing.toLocaleString()}</b><span className="muted small">tried again automatically</span></div>
      </div>
      {store.listings - store.synced > 0 && (
        <p className="small muted">{(store.listings - store.synced).toLocaleString()} products aren't synced because the store doesn't track their stock. Count them here and they join the sync.</p>
      )}
      <label className="toggle-row">
        <input type="checkbox" checked={store.auto_sync} disabled={!!busy}
          onChange={(e) => { const on = e.target.checked; run("auto", async () => { await callChannelSync({ action: "auto", channel: store.id, on }); }); }} />
        <span><b>Sync automatically every 5 minutes</b>
          <span className="muted small"> Brings in new store orders and sends stock changes even when no one has the app open.
            {store.auto_sync ? "" : " Off: only changes made in this app and Sync now update the store, and store orders come in when you press Sync now."}</span>
        </span>
      </label>
      <p className="small muted">Last sync {when(store.stock_synced_at)}.</p>
      {store.stock_error && <p className="small warn-text" role="status">The last sync didn't work: {store.stock_error}</p>}
      {store.stock_sync === "paused" && <p className="small warn-text">Paused: store orders still come in as sales, but the store's stock isn't changed.</p>}
      {last && <p className="small">{last}</p>}
      {check && <p className="small">Checked {check.page} of {check.total} pages: {check.drift ? `${check.drift} products had different stock in the store and were set back.` : "the store matches."}</p>}
      <div className="actions tight row-wrap">
        <button className="primary" disabled={!!busy} onClick={syncNow}>{busy === "sync" ? "Syncing…" : "Sync now"}</button>
        <button className="btn" disabled={!!busy} onClick={checkStore}>{busy === "check" ? "Checking…" : "Check the store's stock"}</button>
        {store.stock_sync === "on"
          ? <button className="btn" disabled={!!busy} onClick={() => run("pause", async () => { await callChannelSync({ action: "pause", channel: store.id }); })}>Pause</button>
          : <button className="btn" disabled={!!busy} onClick={() => run("resume", async () => { await callChannelSync({ action: "resume", channel: store.id }); })}>Resume</button>}
      </div>
      <p className="muted small">Last full check: {when(store.stock_checked_at)}. Switched over {when(store.switched_over_at)}.</p>
    </section>
  );
}

function WriteKeyForm({ channel, onDone }: { channel: string; onDone: () => void }) {
  const [key, setKey] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await callChannelSync({ action: "rekey", channel, key, secret });
      onDone();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }
  return (
    <form className="stack-sm" onSubmit={submit}>
      <p className="small">In WordPress: WooCommerce → Settings → Advanced → REST API → Add key, with <b>Read/Write</b> permissions. Paste it here; it replaces the Read key.</p>
      <div className="row-wrap">
        <label className="field">Consumer key<input required autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="ck_…" /></label>
        <label className="field">Consumer secret<input required type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="cs_…" /></label>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="actions tight"><button className="primary" disabled={busy}>{busy ? "Checking…" : "Save Read/Write key"}</button></div>
    </form>
  );
}
