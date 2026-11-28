import { expect, test } from "@playwright/test";
import { MAIL_URL, sql } from "../support/local";
import { sessionFile } from "../support/people";

/**
 * Things that broke only on a phone, done the way the phone does them. These
 * change data, which is why they run in the device lab and nowhere else.
 */

test.use({ storageState: sessionFile("hr") });

// A tiny valid PNG: the cheque photo.
const CHEQUE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("a cheque photo uploads over the Wi-Fi address (D118)", async ({ page }) => {
  // The browser feature the upload used to need is missing on an insecure page.
  await page.goto("/app");
  expect(await page.evaluate(() => window.isSecureContext)).toBe(false);

  const [priya] = sql(
    `select e.id from public.employees e join auth.users u on u.id = e.profile_id
      where u.email = 'priya.emp@acme.test'`,
  );
  const count = () =>
    Number(
      sql(`select count(*) from public.employee_documents
            where employee_id = '${priya}' and doc_type = 'bank_proof'`)[0],
    );
  const before = count();
  await page.goto(`/app/employee/directory/person?id=${priya}#section-statutory`);
  const proof = page.getByTestId("bank-proof");
  await expect(proof).not.toContainText("checking");
  // The second project to run finds the first one's photo, and replaces it.
  await proof
    .getByLabel(before ? "Replace the image" : "Upload an image")
    .setInputFiles({ name: "cheque.png", mimeType: "image/png", buffer: CHEQUE });
  await proof.getByTestId("bank-proof-upload").click();
  // Done when the chosen file is cleared: "on file" may be the earlier photo.
  await expect(proof.getByTestId("bank-proof-upload")).toBeHidden({ timeout: 30_000 });
  await expect(proof).toContainText("on file");
  expect(count()).toBe(before + 1);
  await expect(proof.getByRole("alert")).toHaveCount(0);
});

/**
 * D125, against the real sign-in service: an admin changes a signed-in
 * person's work email; nothing changes until the person confirms it on the
 * sign-in page with the new address and the code sent there; then they are in,
 * signed out everywhere else, and the old address no longer signs in.
 *
 * "No Manager" (seeded, a008) is the person: no other device test signs in as
 * them, and `device-lab.sh seed` puts their address back.
 */
test("an admin changes a work email, and the person confirms it on the sign-in page (D125)", async ({
  page,
  browser,
}) => {
  test.setTimeout(180_000);
  const person = "00000000-0000-0000-0000-00000000a008";
  const [employee] = sql(`select id from public.employees where profile_id = '${person}'`);
  const [before] = sql(`select email from public.profiles where id = '${person}'`);
  const after = `no.manager.${Date.now()}@acme.test`;

  /** The whole text of the newest mail to `to` since `since`: the code's place differs by mail. */
  const codeIn = async (to: string, since: number) => {
    for (let i = 0; i < 60; i++) {
      const list = (await (
        await fetch(`${MAIL_URL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=1`)
      ).json()) as { messages: { ID: string; Created: string }[] };
      const m = list.messages[0];
      if (m && Date.parse(m.Created) >= since - 1000) {
        const body = (await (await fetch(`${MAIL_URL}/api/v1/message/${m.ID}`)).json()) as {
          Text: string;
        };
        const code = /\b\d{6}\b/.exec(body.Text)?.[0];
        if (code) return code;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`No code reached ${to}`);
  };
  const signInScreen = async (p: import("@playwright/test").Page, email: string) => {
    await p.goto("/auth");
    await p.getByLabel("Work email").fill(email);
    const since = Date.now();
    await p.getByLabel("Work email").press("Enter");
    return since;
  };

  // The sign-in service mails an account at most once in 10 seconds, and the
  // run before this one may have mailed the same person.
  await new Promise((r) => setTimeout(r, 11_000));
  // Their phone, signed in with the present address.
  const phone = await (await browser.newContext({ storageState: undefined })).newPage();
  const sinceOld = await signInScreen(phone, before);
  await phone.getByLabel("6-digit code").fill(await codeIn(before, sinceOld));
  await phone.getByLabel("6-digit code").press("Enter");
  await phone.waitForURL(/\/app(\/|$|\?)/);

  // Hema changes it from the card.
  await page.goto(`/app/employee/directory/person?id=${employee}#section-overview`);
  await page.getByTestId("change-work-email").click();
  await page.getByLabel(/New work email/).fill(after);
  await page.getByRole("button", { name: "Change email" }).click();
  await expect(page.getByTestId("email-change-done")).toContainText(`confirm ${after}`);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("email-change-waiting")).toContainText(`Changing to ${after}`);
  expect(sql(`select email from public.profiles where id = '${person}'`)[0]).toBe(before);

  // On the sign-in page, the new address and the code sent there.
  const fresh = await (await browser.newContext({ storageState: undefined })).newPage();
  const since = await signInScreen(fresh, after);
  await expect(
    fresh.getByRole("heading", { name: "Confirm your new sign-in email" }),
  ).toBeVisible();
  await fresh.getByLabel("6-digit code").fill(await codeIn(after, since));
  await fresh.getByLabel("6-digit code").press("Enter");
  await fresh.waitForURL(/\/app(\/|$|\?)/);

  // The record follows; the phone is signed out; the old address is nobody's.
  expect(sql(`select email from public.profiles where id = '${person}'`)[0]).toBe(after);
  await phone.reload();
  await phone.waitForURL(/\/auth/, { timeout: 30_000 });
  await signInScreen(phone, before);
  await expect(phone.getByRole("alertdialog")).toContainText("has not been registered");
});

/**
 * D125, the email-change function's own refusals, asked directly: what keeps a
 * public endpoint from completing a change it should not. A change cancelled
 * after its code went out cannot be completed with that code; five wrong codes
 * cancel a change; nothing is sent for an address no change waits for; and a
 * page on another site gets nothing.
 */
test("the email-change function refuses what it should (D125)", async () => {
  test.setTimeout(120_000);
  const base = process.env.VITE_SUPABASE_URL!;
  const origin = process.env.E2E_BASE_URL!;
  const person = "00000000-0000-0000-0000-00000000a008";
  const hema = "00000000-0000-0000-0000-00000000a002";
  const [employee] = sql(`select id from public.employees where profile_id = '${person}'`);
  const accountEmail = () => sql(`select email from auth.users where id = '${person}'`)[0];
  const before = accountEmail();

  const call = async (body: unknown, from = origin) => {
    const r = await fetch(`${base}/functions/v1/email-change`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: from },
      body: JSON.stringify(body),
    });
    return {
      status: r.status,
      body: (await r.json().catch(() => null)) as Record<string, unknown>,
    };
  };
  /** As Hema, in one statement: the claim is set for the transaction it runs in. */
  const asHema = (fn: string) =>
    sql(`select ${fn} from (select set_config('request.jwt.claims',
           '{"sub":"${hema}","role":"authenticated"}', true)) s`);
  const codeIn = async (to: string, since: number) => {
    for (let i = 0; i < 60; i++) {
      const list = (await (
        await fetch(`${MAIL_URL}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}&limit=1`)
      ).json()) as { messages: { ID: string; Created: string }[] };
      const m = list.messages[0];
      if (m && Date.parse(m.Created) >= since - 1000) {
        const body = (await (await fetch(`${MAIL_URL}/api/v1/message/${m.ID}`)).json()) as {
          Text: string;
        };
        const code = /\b\d{6}\b/.exec(body.Text)?.[0];
        if (code) return code;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`No code reached ${to}`);
  };

  expect((await call({ action: "send", email: "nobody.waits@acme.test" })).body).toEqual({
    sent: false,
  });
  expect((await call({ action: "send", email: before }, "https://elsewhere.example")).status).toBe(
    404,
  );

  // Cancelled after the code went out: the code no longer completes it. (The
  // sign-in service mails an account at most once in 10 seconds, and the test
  // before this one mailed the same person.)
  await new Promise((r) => setTimeout(r, 11_000));
  const first = `cancelled.${Date.now()}@acme.test`;
  asHema(`public.employee_request_email_change('${employee}', '${first}')`);
  let since = Date.now();
  expect((await call({ action: "send", email: first })).body).toEqual({ sent: true });
  const code = await codeIn(first, since);
  asHema(`public.employee_cancel_email_change('${employee}')`);
  const late = await call({ action: "confirm", email: first, code });
  expect([late.status, late.body.error]).toEqual([410, "NO_EMAIL_CHANGE_WAITING"]);
  expect(accountEmail()).toBe(before);

  // Five wrong codes cancel the change; the right one is then refused too.
  // The sign-in service sends one such code per account every 10 seconds.
  await new Promise((r) => setTimeout(r, 11_000));
  const second = `guessed.${Date.now()}@acme.test`;
  asHema(`public.employee_request_email_change('${employee}', '${second}')`);
  since = Date.now();
  expect((await call({ action: "send", email: second })).body).toEqual({ sent: true });
  const right = await codeIn(second, since);
  const wrong = right === "000000" ? "111111" : "000000";
  const said: unknown[] = [];
  for (let i = 0; i < 5; i++)
    said.push((await call({ action: "confirm", email: second, code: wrong })).body.error);
  expect(said).toEqual([
    "OTP_INVALID",
    "OTP_INVALID",
    "OTP_INVALID",
    "OTP_INVALID",
    "TOO_MANY_TRIES",
  ]);
  const after = await call({ action: "confirm", email: second, code: right });
  expect([after.status, after.body.error]).toEqual([410, "NO_EMAIL_CHANGE_WAITING"]);
  expect(accountEmail()).toBe(before);
});
