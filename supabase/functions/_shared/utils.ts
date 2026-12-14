import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** An error whose message is written for the user and safe to send back. Anything else is logged, not returned. */
export class UserError extends Error {}

export const GENERIC_ERROR = "Something went wrong on our side. Try again in a minute.";

/** The message to show for `e`: its own for a UserError, otherwise a generic one (details go to the function log). */
export function publicMessage(where: string, e: unknown): string {
  if (e instanceof UserError) return e.message;
  console.error(where, e);
  return GENERIC_ERROR;
}

/** JSON error response for an unexpected failure, without internal details. */
export function publicError(where: string, e: unknown, status = 500): Response {
  return json({ error: publicMessage(where, e) }, status);
}

export function env(name: string, fallback?: string): string {
  const v = Deno.env.get(name) ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing env var ${name}`);
  return v;
}

let admin: SupabaseClient | null = null;
export function adminClient(): SupabaseClient {
  admin ??= createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

export interface Caller {
  id: string;
  email?: string;
  /** Authenticator assurance level of this session: "aal2" once the two-step code was entered. */
  aal: string;
}

/** The `aal` claim of a Supabase access token (signature already checked by auth.getUser). */
export function tokenAal(jwt: string): string {
  try {
    const payload = JSON.parse(new TextDecoder().decode(base64ToBytes(jwt.split(".")[1] ?? "")));
    return typeof payload.aal === "string" ? payload.aal : "aal1";
  } catch {
    return "aal1";
  }
}

/**
 * Resolves the caller from `Authorization: Bearer <user JWT>`, or null. People who turned on two-step
 * sign-in are only accepted from a session that passed it, same as row-level security.
 */
export async function userFromRequest(req: Request): Promise<Caller | null> {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await adminClient().auth.getUser(token);
  if (error || !data.user) return null;
  const aal = tokenAal(token);
  const hasSecondStep = (data.user.factors ?? []).some((f) => f.status === "verified");
  if (hasSecondStep && aal !== "aal2") return null;
  return { id: data.user.id, email: data.user.email ?? undefined, aal };
}

const LEVEL_RANK: Record<string, number> = { none: 0, view: 1, edit: 2 };

/**
 * The account a request acts on: the caller's own, or an account they were invited to with at least
 * `level` access to `area` (see account_members). Returns null when they lack that access, including
 * when the owner requires two-step sign-in and this session didn't pass it.
 */
export async function accountFor(
  caller: Caller,
  account: unknown,
  area: "receipts" | "reports" | "settings" | "team" | "inventory",
  level: "view" | "edit",
): Promise<string | null> {
  if (account == null || account === "" || account === caller.id) return caller.id;
  if (typeof account !== "string") return null;
  const db = adminClient();
  const [{ data }, { data: owner }] = await Promise.all([
    db.from("account_members").select("permissions").eq("owner_id", account).eq("member_id", caller.id).maybeSingle(),
    db.from("profiles").select("require_team_mfa").eq("user_id", account).maybeSingle(),
  ]);
  if (owner?.require_team_mfa && caller.aal !== "aal2") return null;
  const have = (data?.permissions as Record<string, string> | undefined)?.[area] ?? "none";
  return (LEVEL_RANK[have] ?? 0) >= LEVEL_RANK[level] ? account : null;
}

export function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

// --- base64 / base64url ----------------------------------------------------

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/-/g, "+").replace(/_/g, "/").replace(/\s/g, "");
  const padded = clean + "===".slice((clean.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// --- HMAC-signed tokens (OAuth state) ---------------------------------------

async function hmacKey(secret: string) {
  return await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export async function signPayload(payload: Record<string, unknown>, secret: string): Promise<string> {
  const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(body));
  return `${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

export async function verifyPayload<T>(token: string, secret: string): Promise<T | null> {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = await crypto.subtle.sign("HMAC", await hmacKey(secret), new TextEncoder().encode(body));
  if (!timingSafeEqual(sig, base64UrlEncode(new Uint8Array(expected)))) return null;
  try {
    return JSON.parse(new TextDecoder().decode(base64ToBytes(body))) as T;
  } catch {
    return null;
  }
}

// --- HTML → text ------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  ndash: "–", mdash: "—", hellip: "…", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', bull: "•",
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head|noscript)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|section)>/gi, "\n")
    .replace(/<\/(td|th)>/gi, "\t")
    .replace(/<img[^>]*alt="([^"]*)"[^>]*>/gi, " $1 ")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .replace(/[ \u00a0\u200b\u200c\u034f]+/g, " ")
    .replace(/ *\t[\t ]*/g, "\t")
    .replace(/[ \t]*\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function safeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "file";
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A team member's access to an owner's account (account_members.permissions), or null when they're no longer a member.
 * Used for long-lived connections (extension, Shortcut, Claude) that were set up for someone else's account, so removing
 * a member or lowering their access takes effect on their next request.
 */
export async function memberPermissions(owner: string, member: string): Promise<Record<string, string> | null> {
  const { data } = await adminClient().from("account_members").select("permissions").eq("owner_id", owner).eq("member_id", member).maybeSingle();
  return (data?.permissions as Record<string, string> | undefined) ?? null;
}

export function allows(perms: Record<string, string> | null, area: string, level: "view" | "edit"): boolean {
  return (LEVEL_RANK[perms?.[area] ?? "none"] ?? 0) >= LEVEL_RANK[level];
}

/**
 * The account a browser-extension or iPhone Shortcut code (`Authorization: Bearer rc_…`) adds receipts to: the creator's
 * own, or the account a team member made it for while they can still add receipts there. Null when invalid.
 */
export async function userFromApiToken(req: Request): Promise<string | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token.startsWith("rc_") || token.length < 20) return null;
  const db = adminClient();
  const { data } = await db
    .from("api_tokens")
    .select("id, user_id, account_id")
    .eq("token_hash", await sha256Hex(token))
    .is("revoked_at", null)
    .maybeSingle();
  if (!data) return null;
  const owner = (data.account_id ?? data.user_id) as string;
  if (owner !== data.user_id && !allows(await memberPermissions(owner, data.user_id as string), "receipts", "edit")) return null;
  await db.from("api_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", data.id);
  return owner;
}
