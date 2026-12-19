// Offline queue for stock movements made by the scanner. Each movement gets its own client_id; the server inserts
// it once (stock_movements.client_id is unique), so sending again after a lost connection never double-counts.
// Kept in IndexedDB until the server has it. Nothing else about the account is stored on the device.
import { supabase } from "./supabase";
import { nudgeChannelSync } from "./channelSync";

export interface QueuedMovement {
  client_id: string;
  user_id: string;
  product_id: string;
  location_id: string | null;
  kind: "receive" | "count" | "sale" | "damage" | "personal" | "adjust" | "return";
  quantity: number;
  counted?: number | null;
  unit_cost?: number | null;
  acquisition_id?: string | null;
  line_item_id?: string | null;
  note?: string | null;
  occurred_at: string;
  /** For the batch list only; not sent. */
  label: string;
  status: "queued" | "sent" | "failed";
  error?: string;
}

const DB = "recatch-scans";
const STORE = "movements";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "client_id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return await new Promise<T>((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { db.close(); resolve(req.result); };
    t.onerror = () => { db.close(); reject(t.error); };
  });
}

export const queueAll = () => tx<QueuedMovement[]>("readonly", (s) => s.getAll() as IDBRequest<QueuedMovement[]>);
export const queuePut = (m: QueuedMovement) => tx("readwrite", (s) => s.put(m));
export const queueDelete = (id: string) => tx("readwrite", (s) => s.delete(id));

/** Sends everything queued for this account. Returns how many are still waiting. */
export async function flushQueue(userId: string): Promise<{ sent: number; waiting: number; failed: number }> {
  const all = (await queueAll()).filter((m) => m.user_id === userId && m.status !== "sent");
  let sent = 0;
  let failed = 0;
  for (const m of all.sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))) {
    const { label: _l, status: _s, error: _e, ...row } = m;
    const { error } = await supabase.from("stock_movements")
      .upsert({ ...row, counted: row.counted ?? null }, { onConflict: "client_id", ignoreDuplicates: true });
    if (!error) {
      sent++;
      await queueDelete(m.client_id);
    } else if (/fetch|network|Failed to/i.test(error.message)) {
      break; // offline: try again later, in order
    } else {
      failed++;
      await queuePut({ ...m, status: "failed", error: error.message });
    }
  }
  if (sent) nudgeChannelSync();
  const left = (await queueAll()).filter((m) => m.user_id === userId);
  return { sent, waiting: left.filter((m) => m.status === "queued").length, failed };
}
