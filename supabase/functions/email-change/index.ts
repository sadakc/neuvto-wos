// ============================================================================
// NEUVTO WOS — confirming a new sign-in email (D125, 28 Nov 2026)
//
// An Employee Admin changes a signed-in person's work email. Nothing changes
// for their sign-in until the person confirms it: on the sign-in page, with
// the NEW address, by a code the sign-in service sends there. This endpoint
// is that page's other half.
//
//   POST { action: "send", email }
//       A change is waiting for this address → the sign-in service sends its
//       "confirm your new email" code to it: { sent: true }. Otherwise
//       { sent: false }, and the page says the address is not registered, as
//       it does for any unknown address.
//
//   POST { action: "confirm", email, code }
//       The change is still waiting (not cancelled, not lapsed) → the code is
//       checked by the sign-in service, which moves the account to the new
//       address. Then: the record's email follows, every OTHER session the
//       person had is signed out, both addresses are told, and this browser
//       gets the new session: { access_token, refresh_token }.
//
// ── PUBLIC, AND WHY THAT IS BOUNDED
//
// The caller is somebody on the sign-in page, who by definition has no
// session. What keeps that safe:
//
//   · Nothing is sent to an address an admin did not put there. "send" for an
//     address with no change waiting does nothing at all. It is not a relay:
//     the only mail it causes is the sign-in service's own template, to an
//     address an admin of that company chose, within 24 hours of choosing it.
//   · Five codes per change, five wrong codes per change: the fifth wrong one
//     cancels it (email_change_wrong_code). A six-digit code is not guessed.
//   · The change is checked BEFORE the code, so a change the admin cancelled,
//     or one that lapsed, cannot be completed with a code sent earlier.
//   · Per-IP limit in memory, as client-error has, for noise.
//   · `anon` executes nothing (20260808100000): the database functions this
//     calls are granted to service_role alone.
//
// ── HOW THE CODE IS SENT
//
// The sign-in service sends an email-change code when the account asks for
// the change itself. Nobody is signed in here, so the function signs in as
// the account for a moment (a one-time link it never sends anywhere), asks
// for the change, and signs that moment out again. The code goes to the new
// address only (double_confirm_changes = false). Until it is entered, the old
// address is still the account's.
// ============================================================================

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

/**
 * Pages that may call this and read its answer. The answer to "confirm" is a
 * session, so this is not the speed bump it is in client-error: a browser
 * refuses to hand the response to any other page. Overridable for the device
 * lab, which is reached by this Mac's Wi-Fi address.
 */
const ALLOWED_ORIGINS = (
  Deno.env.get("EMAIL_CHANGE_ORIGINS") ??
  "https://neuvto.com,https://www.neuvto.com,https://wos.neuvto.com,https://qa.neuvto.com,http://localhost:8080"
)
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

const MAX_BODY_BYTES = 2_048;
const RATE_LIMIT = Number(Deno.env.get("EMAIL_CHANGE_RATE_LIMIT") ?? "10");
const RATE_WINDOW_MS = 60_000;
const MAX_TRACKED_IPS = 5_000;
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  if (hits.size > MAX_TRACKED_IPS) {
    for (const [k, times] of hits) {
      if (times.every((t) => t < cutoff)) hits.delete(k);
      if (hits.size <= MAX_TRACKED_IPS) break;
    }
  }
  const recent = (hits.get(ip) ?? []).filter((t) => t >= cutoff);
  if (recent.length >= RATE_LIMIT) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  return false;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": allowed ? origin! : "null",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function reply(origin: string | null, status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(origin), "Content-Type": "application/json" },
  });
}

function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return req.headers.get("cf-connecting-ip") ?? "unknown";
}

const fresh = () =>
  createClient(SUPABASE_URL, SERVICE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

type Open = { id: string; user_id: string; new_email: string; codes_sent: number };

async function openChange(email: string): Promise<Open | null> {
  const { data, error } = await fresh().rpc("email_change_open", { _email: email });
  if (error) throw new Error(`email_change_open: ${error.message}`);
  return (data as Open[] | null)?.[0] ?? null;
}

async function send(origin: string | null, email: string): Promise<Response> {
  const change = await openChange(email);
  if (!change) return reply(origin, 200, { sent: false });

  const db = fresh();
  const { data: sent, error: countErr } = await db.rpc("email_change_code_sent", {
    _id: change.id,
  });
  if (countErr) throw new Error(`email_change_code_sent: ${countErr.message}`);
  if (!sent) {
    return reply(origin, 429, {
      error: "TOO_MANY_CODES",
      message:
        "Five codes have been sent for this change. Ask your administrator to make it again.",
    });
  }

  // The account's present address, from the sign-in service itself.
  const { data: account, error: userErr } = await db.auth.admin.getUserById(change.user_id);
  if (userErr || !account.user?.email) throw new Error(`getUserById: ${userErr?.message}`);

  // A moment signed in as the account, so the account can ask for the change.
  const { data: link, error: linkErr } = await db.auth.admin.generateLink({
    type: "magiclink",
    email: account.user.email,
  });
  if (linkErr) throw new Error(`generateLink: ${linkErr.message}`);
  const as = fresh();
  const { error: inErr } = await as.auth.verifyOtp({
    token_hash: link.properties.hashed_token,
    type: "magiclink",
  });
  if (inErr) throw new Error(`verifyOtp(magiclink): ${inErr.message}`);
  try {
    const { error: changeErr } = await as.auth.updateUser({ email: change.new_email });
    if (changeErr) {
      if (changeErr.status === 429) {
        return reply(origin, 429, {
          error: "RATE_LIMITED",
          message: "Too many codes requested. Wait a minute and try again.",
        });
      }
      throw new Error(`updateUser: ${changeErr.message}`);
    }
  } finally {
    // That moment ends here, whatever happened.
    await as.auth.signOut({ scope: "local" }).catch(() => undefined);
  }
  return reply(origin, 200, { sent: true });
}

async function confirm(origin: string | null, email: string, code: string): Promise<Response> {
  // The change first: cancelled or lapsed, and no code completes it.
  const change = await openChange(email);
  if (!change) {
    return reply(origin, 410, {
      error: "NO_EMAIL_CHANGE_WAITING",
      message:
        "This email change is no longer waiting: it was cancelled, or 24 hours passed. Ask your administrator to make it again.",
    });
  }
  if (!/^\d{6}$/.test(code)) {
    return reply(origin, 401, {
      error: "OTP_INVALID",
      message: "That code is not right, or it has expired. Request a new one.",
    });
  }

  const as = fresh();
  const { data, error } = await as.auth.verifyOtp({
    email: change.new_email,
    token: code,
    type: "email_change",
  });
  if (error || !data.session || !data.user) {
    const { data: stillOpen } = await fresh().rpc("email_change_wrong_code", { _id: change.id });
    return reply(origin, 401, {
      error: stillOpen === false ? "TOO_MANY_TRIES" : "OTP_INVALID",
      message:
        stillOpen === false
          ? "The code was entered wrongly too many times, so the change was cancelled. Ask your administrator to make it again."
          : "That code is not right, or it has expired. Request a new one.",
    });
  }

  // The account now signs in with the new address. The record follows, both
  // addresses are told, and every other session is signed out.
  const db = fresh();
  const { error: doneErr } = await db.rpc("email_change_confirmed", {
    _id: change.id,
    _account_email: data.user.email,
  });
  if (doneErr) throw new Error(`email_change_confirmed: ${doneErr.message}`);
  const { error: outErr } = await db.auth.admin.signOut(data.session.access_token, "others");
  if (outErr) throw new Error(`signOut(others): ${outErr.message}`);

  return reply(origin, 200, {
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
    email: data.user.email,
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== "POST" || !origin || !ALLOWED_ORIGINS.includes(origin)) {
    return reply(origin, 404, { error: "NOT_FOUND" });
  }
  if (Number(req.headers.get("content-length") ?? "0") > MAX_BODY_BYTES) {
    return reply(origin, 413, { error: "TOO_LARGE" });
  }
  if (rateLimited(clientIp(req))) {
    return reply(origin, 429, {
      error: "RATE_LIMITED",
      message: "Too many tries. Wait a minute and try again.",
    });
  }
  if (!SERVICE_KEY) return reply(origin, 503, { error: "NOT_CONFIGURED" });

  let body: { action?: unknown; email?: unknown; code?: unknown };
  try {
    body = JSON.parse((await req.text()).slice(0, MAX_BODY_BYTES));
  } catch {
    return reply(origin, 400, { error: "BAD_REQUEST" });
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || email.length > 254) return reply(origin, 400, { error: "BAD_REQUEST" });

  try {
    if (body.action === "send") return await send(origin, email);
    if (body.action === "confirm") {
      return await confirm(origin, email, typeof body.code === "string" ? body.code.trim() : "");
    }
    return reply(origin, 400, { error: "BAD_REQUEST" });
  } catch (e) {
    console.error("email-change:", e instanceof Error ? e.message : e);
    return reply(origin, 500, {
      error: "FAILED",
      message: "Something went wrong. Please try again.",
    });
  }
});
