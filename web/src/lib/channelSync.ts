// Calls the channel-sync function: switching a store over, and keeping its stock equal to this app's.
import { supabase } from "./supabase";
import { accountId } from "./account";

export async function callChannelSync<T = Record<string, never>>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke("channel-sync", { body: { ...body, account: accountId() } });
  if (error) {
    const msg = await (error as { context?: Response }).context?.json?.().then((b: { error?: string }) => b.error).catch(() => null);
    throw new Error(msg || error.message);
  }
  return data as T;
}

let timer: ReturnType<typeof setTimeout> | undefined;

/**
 * After stock changes here: brings in new store orders, then sends the new numbers to switched-over stores. Waits a
 * few seconds so a run of scans goes out as one push; failures are left for the next push (nothing is lost: the
 * changed products stay marked until a push succeeds).
 */
export function nudgeChannelSync(delay = 4000) {
  clearTimeout(timer);
  timer = setTimeout(() => {
    callChannelSync({ action: "sync" }).catch(() => undefined);
  }, delay);
}
