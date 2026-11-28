/**
 * Confirming a new sign-in email (D125, 28 Nov 2026).
 *
 * An Employee Admin changed a signed-in person's work email. Until the person
 * confirms it, nothing changes: the old address still signs in. They confirm
 * it on the sign-in page, with the NEW address, by a code sent there.
 *
 * Both halves go through supabase/functions/email-change, never straight to
 * the sign-in service: the function checks the change is still waiting (not
 * cancelled, not past its 24 hours) before it sends or checks a code, counts
 * the codes and the wrong ones, and on success moves the record, signs out
 * every other device and tells both addresses. Done in the browser, a change
 * an admin had cancelled could still be completed with a code sent earlier.
 */

import { supabase } from "@/integrations/supabase/client";
import { AppError, ERROR_CODES, type ErrorCode } from "@/platform/errors";
import { EmailInput, VerifyOtpInput } from "./contracts";

type Refusal = { error?: string; message?: string };

/** The function's own code and words, from a non-2xx answer. */
async function refusal(error: unknown, where: string): Promise<AppError> {
  const context = (error as { context?: Response } | null)?.context;
  const body: Refusal | null =
    context && typeof context.json === "function" ? await context.json().catch(() => null) : null;
  const code = (ERROR_CODES as readonly string[]).includes(body?.error ?? "")
    ? (body!.error as ErrorCode)
    : "EMAIL_CHANGE_FAILED";
  return new AppError(
    code,
    body?.message ?? "Something went wrong. Please try again.",
    context?.status ?? 500,
    { where },
  );
}

/** True when a change is waiting for this address and its code is on the way. */
export async function sendEmailChangeCode(input: unknown): Promise<boolean> {
  const { email } = EmailInput.parse(input);
  const { data, error } = await supabase.functions.invoke("email-change", {
    body: { action: "send", email: email.trim().toLowerCase() },
  });
  if (error) throw await refusal(error, "sendEmailChangeCode");
  return (data as { sent?: boolean } | null)?.sent === true;
}

/** Confirms the change with its code, and signs this browser in on the new address. */
export async function confirmEmailChange(input: unknown): Promise<{ userId: string }> {
  const { email, token } = VerifyOtpInput.parse(input);
  const { data, error } = await supabase.functions.invoke("email-change", {
    body: { action: "confirm", email: email.trim().toLowerCase(), code: token },
  });
  if (error) throw await refusal(error, "confirmEmailChange");
  const tokens = data as { access_token?: string; refresh_token?: string } | null;
  if (!tokens?.access_token || !tokens.refresh_token) {
    throw new AppError("OTP_INVALID", "Sign-in did not complete. Please try again.", 401);
  }
  const { data: session, error: sessionError } = await supabase.auth.setSession({
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
  });
  const userId = session?.user?.id;
  if (sessionError || !userId) {
    throw new AppError("OTP_INVALID", "Sign-in did not complete. Please try again.", 401);
  }
  return { userId };
}

/**
 * The safety net, run after every sign-in. The sign-in service moves the
 * account to the new address the moment the code is right; the function then
 * completes the change. Should it fail in between, the account signs in with
 * the new address while the record still holds the old one. This asks the
 * database to complete a change waiting for the address this session carries,
 * and if one was, signs out every other session, as confirming would have.
 * Never throws: a sign-in must not fail on it.
 */
export async function finishEmailChange(): Promise<boolean> {
  try {
    const { data, error } = await supabase.rpc("email_change_finish");
    if (error || !data) return false;
    await supabase.auth.signOut({ scope: "others" });
    return true;
  } catch {
    return false;
  }
}
