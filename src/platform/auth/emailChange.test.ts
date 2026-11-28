/**
 * D125: confirming a new sign-in email on the sign-in page.
 *
 * An admin changed a signed-in person's work email. The address they type on
 * the sign-in page is then unknown to the sign-in service, so before saying
 * "not registered" the page asks the email-change function whether a change
 * is waiting for it. If one is, a code goes to the new address, and the code
 * is confirmed through the same function (never straight with the sign-in
 * service, so a cancelled or lapsed change cannot be completed).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  signInWithOtp: vi.fn(),
  setSession: vi.fn(),
  signOut: vi.fn(),
  invoke: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: { signInWithOtp: h.signInWithOtp, setSession: h.setSession, signOut: h.signOut },
    functions: { invoke: h.invoke },
    rpc: h.rpc,
  },
}));

import { requestOtp } from "./otp";
import { confirmEmailChange, finishEmailChange } from "./emailChange";
import { isAppError } from "@/platform/errors";

const unknownAddress = () =>
  h.signInWithOtp.mockResolvedValue({
    error: { status: 422, code: "otp_disabled", message: "Signups not allowed for otp" },
  });
/** How supabase-js reports a function's non-2xx answer. */
const refused = (status: number, body: unknown) => ({
  data: null,
  error: { name: "FunctionsHttpError", context: new Response(JSON.stringify(body), { status }) },
});

beforeEach(() => {
  vi.clearAllMocks();
  h.signInWithOtp.mockResolvedValue({ error: null });
  h.setSession.mockResolvedValue({ data: { user: { id: "u-ravi" } }, error: null });
});

describe("asking for a code", () => {
  it("signs in an address the sign-in service knows, and asks nothing else", async () => {
    expect(await requestOtp({ email: "ravi@acme.test" })).toBe("sign_in");
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("sends the confirming code for an address a change is waiting for", async () => {
    unknownAddress();
    h.invoke.mockResolvedValue({ data: { sent: true }, error: null });
    expect(await requestOtp({ email: " Ravi.New@acme.test " })).toBe("email_change");
    expect(h.invoke).toHaveBeenCalledWith("email-change", {
      body: { action: "send", email: "ravi.new@acme.test" },
    });
  });

  it("says not registered when no change is waiting either", async () => {
    unknownAddress();
    h.invoke.mockResolvedValue({ data: { sent: false }, error: null });
    const e = await requestOtp({ email: "stranger@nowhere.test" }).catch((x) => x);
    expect(isAppError(e) && e.code).toBe("EMAIL_NOT_REGISTERED");
  });

  it("says what the function says when it refuses, such as too many codes", async () => {
    unknownAddress();
    h.invoke.mockResolvedValue(
      refused(429, {
        error: "TOO_MANY_CODES",
        message: "Five codes have been sent for this change.",
      }),
    );
    const e = await requestOtp({ email: "ravi.new@acme.test" }).catch((x) => x);
    expect(isAppError(e) && [e.code, e.message]).toEqual([
      "TOO_MANY_CODES",
      "Five codes have been sent for this change.",
    ]);
  });

  it("never asks about a change for somebody redeeming an invitation", async () => {
    await requestOtp({ email: "new@acme.test" }, { redeemingInvitation: true });
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("confirming it", () => {
  it("confirms through the function and takes the session it returns", async () => {
    h.invoke.mockResolvedValue({
      data: { access_token: "at", refresh_token: "rt", email: "ravi.new@acme.test" },
      error: null,
    });
    expect(await confirmEmailChange({ email: "Ravi.New@acme.test", token: "123456" })).toEqual({
      userId: "u-ravi",
    });
    expect(h.invoke).toHaveBeenCalledWith("email-change", {
      body: { action: "confirm", email: "ravi.new@acme.test", code: "123456" },
    });
    expect(h.setSession).toHaveBeenCalledWith({ access_token: "at", refresh_token: "rt" });
  });

  for (const [code, status] of [
    ["OTP_INVALID", 401],
    ["TOO_MANY_TRIES", 401],
    ["NO_EMAIL_CHANGE_WAITING", 410],
  ] as const) {
    it(`passes on ${code} in the function's own words, and signs nobody in`, async () => {
      h.invoke.mockResolvedValue(refused(status, { error: code, message: `words for ${code}` }));
      const e = await confirmEmailChange({ email: "ravi.new@acme.test", token: "000000" }).catch(
        (x) => x,
      );
      expect(isAppError(e) && [e.code, e.message]).toEqual([code, `words for ${code}`]);
      expect(h.setSession).not.toHaveBeenCalled();
    });
  }
});

describe("the safety net after every sign-in", () => {
  it("signs out every other device when a change was finished", async () => {
    h.rpc.mockResolvedValue({
      data: { newEmail: "ravi.new@acme.test", finished: true },
      error: null,
    });
    expect(await finishEmailChange()).toBe(true);
    expect(h.rpc).toHaveBeenCalledWith("email_change_finish");
    expect(h.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("signs nobody out when there was nothing to finish", async () => {
    h.rpc.mockResolvedValue({ data: null, error: null });
    expect(await finishEmailChange()).toBe(false);
    expect(h.signOut).not.toHaveBeenCalled();
  });

  it("never stops a sign-in, whatever goes wrong", async () => {
    h.rpc.mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await finishEmailChange()).toBe(false);
  });
});
