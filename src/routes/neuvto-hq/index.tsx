import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import {
  getUserId,
  getSessionEmail,
  signOut,
  isPlatformAdmin,
  listOrganizations,
  listOrganizationModules,
  setOrganizationModule,
  provisionOrganization,
  markTestOrganization,
  unmarkTestOrganization,
  suggestSlug,
  type CustomerModule,
  type CustomerWorkspace,
  getMailHealth,
  type MailHealth,
  getClientErrors,
  type ClientErrorGroup,
} from "@/platform/auth";
import { isAppError } from "@/platform/errors";
import { MailHealthBanner } from "@/platform/auth/MailHealthBanner";
import { ClientErrorsPanel } from "@/platform/auth/ClientErrorsPanel";
import { SuperAdminsPanel } from "@/platform/auth/SuperAdminsPanel";
import { NeuvtoLockup } from "@/components/shared/neuvto-mark";
import { CONSOLE_PATH } from "@/platform/console-path";
import { hardNavigate } from "@/platform/navigate";

/**
 * Re-exported so existing importers keep working. The value itself, and why it
 * is what it is, live in `@/platform/console-path`.
 */
export { CONSOLE_PATH };

export const Route = createFileRoute("/neuvto-hq/")({
  ssr: false,
  // Deliberately says nothing. The page shows a not-found to anyone who is not
  // staff, and a tab reading "Neuvto — customers" over the top of it would give
  // away both that the route exists and what it does. Caught by loading it
  // signed out and reading the tab.
  head: () => ({ meta: [{ title: "Neuvto" }] }),
  component: AdminConsole,
});

/**
 * Neuvto's own console. Deliberately outside `/app`, which assumes a tenant —
 * a platform admin has no organisation, so the tenant shell has nothing to show
 * them and every tenant policy refuses them by design (D42).
 *
 * What this can do: create a customer workspace and name its first
 * administrator. What it cannot do, at all: read anybody's leave, balances,
 * approvals or employee records. That is not a rule this file enforces — it is
 * what `platform_list_organizations()` returns, and it returns names and counts.
 *
 * Provisioning creates no profile. The named administrator is invited and
 * accepts like everybody else (D39), which means they have proved they control
 * the address before they hold the role.
 */
function AdminConsole() {
  const [mailHealth, setMailHealth] = useState<MailHealth | null>(null);
  const [clientErrors, setClientErrors] = useState<ClientErrorGroup[] | null>(null);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [sessionEmail, setSessionEmail] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [orgs, setOrgs] = useState<CustomerWorkspace[]>([]);
  const [loadError, setLoadError] = useState("");

  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [adminEmail, setAdminEmail] = useState("");
  const [adminPhone, setAdminPhone] = useState("");
  const [adminName, setAdminName] = useState("");
  // Defaults to false and is reset to false after every provision, so the
  // dangerous value is never the sticky one. See the note on `isTest` in
  // platform/auth/contracts.ts.
  const [isTest, setIsTest] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");

  // Marking a workspace that already exists.
  //
  // ONE state, not `markingFor` plus `markReason`.
  //
  // As two, `mark()` closed over a stale `markingFor` — the value at the moment
  // the button was pressed, not the value when the request came back. Start a
  // write on one row, open another row while it is in flight, and the completion
  // compared the OLD id, matched, and cleared the form that was now open on a
  // different row along with everything typed into it. Held together, "which row
  // is open and what has been typed into it" cannot disagree, and the completion
  // path is a single functional update that sees the current value.
  //
  // `markBusy` stays separate and is keyed by row id, so one row's "Saving…"
  // cannot appear on another's button.
  const [marking, setMarking] = useState<{ id: string; reason: string } | null>(null);
  const [markBusy, setMarkBusy] = useState<string | null>(null);
  // Keyed by row, and SEPARATE from `error`.
  //
  // These refusals used to write to `error`, which has exactly one render site
  // — inside the "New customer" form. So refusing a reason typed halfway down
  // the customer list put "Say what this workspace is for." at the top of the
  // page, directly above "Create workspace and invite", where it reads as a
  // refusal of provisioning; the field it was about showed nothing, and the
  // message outlived the form that caused it. `role="alert"` meant a screen
  // reader announced it with no clue which of the two forms it belonged to.
  const [markError, setMarkError] = useState<{ id: string; message: string } | null>(null);

  // Which customer's modules are open, and what they are. Loaded on demand
  // rather than for every row: the console lists every customer Neuvto has, and
  // fetching each one's module grants up front would be a query per row for
  // information almost nobody is looking at.
  const [modulesFor, setModulesFor] = useState<string | null>(null);
  const [modules, setModules] = useState<CustomerModule[] | null>(null);
  // Which customer's Super Admins are open (D83). The panel loads its own list.
  const [adminsFor, setAdminsFor] = useState<string | null>(null);

  async function load() {
    setOrgs(await listOrganizations());
  }

  useEffect(() => {
    let cancelled = false;

    (async () => {
      // Signed out is NOT the same as not staff, and conflating them stranded
      // the one person who is definitely allowed in: Sada opened /admin signed
      // out, got a not-found with no way to sign in, and the only link on it
      // sent him to /app — which has no workspace for a platform admin either.
      //
      // So: no session, go and get one. A session that simply is not staff's
      // still gets the not-found, which is the case that has to disclose
      // nothing.
      const uid = await getUserId().catch(() => null);
      if (cancelled) return;
      if (!uid) {
        window.location.href = `/auth?next=${encodeURIComponent(CONSOLE_PATH)}`;
        return;
      }

      const ok = await isPlatformAdmin().catch(() => false);
      if (cancelled) return;
      setAllowed(ok);
      if (!ok) return;

      // Straight from the session, not from a profile — Neuvto staff have none
      // by design (D42), so `getCurrentUser()` raises NO_ORGANIZATION for
      // exactly the people this screen is for. `getSessionEmail` exists for
      // this case and says so in its own comment.
      //
      // Not decoration: anshvilla@gmail.com holds platform admin AND org_admin
      // in a customer workspace, so "which account am I in" is a real question
      // here, and the answer belongs next to the button that ends the session.
      setSessionEmail(await getSessionEmail().catch(() => null));

      // Read in parallel and settled separately. The health check must never be
      // able to stop the customer list loading — this is the screen somebody
      // opens because something already seems wrong, and a broken check that
      // blanks the page has made the outage worse rather than visible.
      const [listResult, healthResult, errorsResult] = await Promise.allSettled([
        load(),
        getMailHealth(),
        getClientErrors(),
      ]);
      if (cancelled) return;
      if (listResult.status === "rejected") {
        setLoadError("We couldn't load the customer list.");
      }
      setMailHealth(healthResult.status === "fulfilled" ? healthResult.value : null);
      setClientErrors(errorsResult.status === "fulfilled" ? errorsResult.value : null);
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  async function openModules(orgId: string) {
    if (modulesFor === orgId) {
      setModulesFor(null);
      return;
    }
    setModulesFor(orgId);
    setModules(null);
    try {
      setModules(await listOrganizationModules(orgId));
    } catch (e) {
      setError(isAppError(e) ? e.message : "We couldn't load that customer's modules.");
      setModulesFor(null);
    }
  }

  async function toggleModule(orgId: string, key: string, granted: boolean) {
    setError("");
    try {
      await setOrganizationModule(orgId, key, granted);
      setModules(await listOrganizationModules(orgId));
      // The member count is unchanged but the list is the cheapest way to keep
      // everything else honest after a write.
      await load();
    } catch (e) {
      setError(isAppError(e) ? e.message : "That module couldn't be changed.");
    }
  }

  async function mark(orgId: string) {
    setMarkError(null);
    setMarkBusy(orgId);
    try {
      await markTestOrganization(orgId, marking?.reason ?? "");
      // Reload rather than patch the row: the badge and its reason both come
      // from the database, and a locally-invented badge would show a marking
      // that failed to persist.
      await load();
      // Functional, so it reads the CURRENT open row rather than the one this
      // handler closed over. Only closes the form if it is still this row's —
      // otherwise a write on row A discards what is being typed into row B.
      setMarking((current) => (current?.id === orgId ? null : current));
    } catch (e) {
      setMarkError({
        id: orgId,
        message: isAppError(e) ? e.message : "That workspace couldn't be marked.",
      });
    } finally {
      setMarkBusy(null);
    }
  }

  async function unmark(orgId: string) {
    setMarkError(null);
    setMarkBusy(orgId);
    try {
      await unmarkTestOrganization(orgId);
      await load();
    } catch (e) {
      setMarkError({
        id: orgId,
        message: isAppError(e) ? e.message : "That workspace's marking couldn't be removed.",
      });
    } finally {
      setMarkBusy(null);
    }
  }

  async function onProvision(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      await provisionOrganization({
        organizationName: name,
        slug,
        adminEmail,
        adminPhone,
        adminName,
        isTest,
      });
      await load();
      setName("");
      setSlug("");
      setSlugEdited(false);
      setAdminEmail("");
      setAdminPhone("");
      setAdminName("");
      setIsTest(false);
    } catch (err) {
      setError(
        isAppError(err)
          ? err.message
          : err instanceof Error && "issues" in err
            ? (err as { issues: { message: string }[] }).issues[0].message
            : "That workspace couldn't be created.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (allowed === null) {
    return (
      <main className="flex min-h-screen items-center justify-center px-6">
        <p className="text-sm text-muted-foreground">Checking…</p>
      </main>
    );
  }

  /*
    The same page a wrong URL gets. Anyone who is not staff should learn nothing
    from this route — including that it exists, or that they were close.
  */
  if (!allowed) {
    return (
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6">
        <h1 className="font-display text-2xl font-semibold tracking-tight">Not found</h1>
        <p className="mt-2 text-sm text-muted-foreground">There&apos;s nothing at this address.</p>
        <a
          href="/app"
          className="mt-8 inline-flex h-12 w-fit items-center justify-center rounded-md border border-border px-4 text-sm font-medium"
        >
          Go to your workspace
        </a>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-12 pb-24">
      {/* The console is Neuvto's own tool, so it wears Neuvto's mark — and the
          light theme it always renders in (design/theme.ts) is the other half
          of the same signal. A platform admin should never have to wonder
          whether they are looking at a customer's workspace or at ours.

          The way out sits beside it, as it does in the tenant shell. Until now
          there was none: this page is deliberately outside /app, so it inherits
          none of that header, and a platform admin's only way to end a session
          was to clear cookies. On a screen that lists every customer, that is
          not a small omission. */}
      <div className="mb-8 flex items-start justify-between gap-4">
        <NeuvtoLockup />
        <div className="flex shrink-0 flex-col items-end gap-1">
          {sessionEmail && (
            <span
              data-testid="console-session-email"
              className="max-w-[16rem] truncate text-xs text-muted-foreground"
              title={sessionEmail}
            >
              Signed in as {sessionEmail}
            </span>
          )}
          <button
            onClick={async () => {
              setSigningOut(true);
              try {
                await signOut();
              } catch {
                // DELIBERATELY SWALLOWED, AND THE CATCH IS NOT OPTIONAL.
                //
                // The `finally` below leaves the page whatever happened, which
                // is the behaviour we want. But `finally` alone does not handle
                // the rejection — it re-throws it into a promise React has
                // already discarded, and `installGlobalErrorHandlers` turns
                // every `unhandledrejection` into a client-error row. That row
                // renders in `ClientErrorsPanel`, which is on THIS page.
                //
                // So without this catch, a sign-out we chose to ignore files
                // itself as a crash in the one monitor Neuvto staff actually
                // read — and `report.ts` groups by fingerprint, so retrying
                // during an outage climbs the panel. Found by screen-prover:
                // the test run exits 1 on the unhandled rejection.
              } finally {
                // Whatever signOut did, this browser is finished with the
                // console. A failed sign-out that leaves somebody sitting on a
                // page listing every customer is the worse outcome, and
                // `/auth` re-checks the session on arrival anyway.
                //
                // Through the seam rather than assigning directly: navigate.ts
                // exists because eight raw assignments left the `/auth`
                // redirect untestable. Line 102 above is still one of them and
                // is left alone — it is not this change's to move.
                hardNavigate("/auth");
              }
            }}
            disabled={signingOut}
            data-testid="console-sign-out"
            className="inline-flex h-12 shrink-0 items-center rounded-md px-3 text-sm text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
          >
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </div>

      <h1 className="font-display text-xl font-semibold tracking-tight">Customers</h1>
      <p className="mt-1 max-w-prose text-sm text-muted-foreground">
        Every Neuvto workspace. Creating one invites the administrator you name; they set the
        company up from there. You can add or remove a company&apos;s Super Admins at any time.
      </p>

      {/* Before the customer list, because it changes what the list means: a
          workspace provisioned while mail is down has an administrator who was
          never actually invited. */}
      <MailHealthBanner health={mailHealth} />

      {/* Errors sit with the mail alarm rather than at the bottom: both answer
          "is anything wrong right now", and a monitor somebody has to scroll to
          is a monitor somebody stops reading. */}
      <ClientErrorsPanel groups={clientErrors} />

      {/* ─────────────────────────────────────────────── provision */}
      <section className="mt-8 rounded-lg border border-border p-4">
        <h2 className="font-display text-base font-semibold">New customer</h2>

        <form onSubmit={onProvision} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="org-name" className="block text-sm font-medium">
                Company name
              </label>
              <input
                id="org-name"
                required
                maxLength={200}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!slugEdited) setSlug(suggestSlug(e.target.value));
                }}
                placeholder="Acme Security Services"
                className="mt-2 h-12 w-full rounded-md border border-border bg-background px-3 text-sm"
              />
            </div>

            <div>
              <label htmlFor="org-slug" className="block text-sm font-medium">
                Workspace address
              </label>
              <input
                id="org-slug"
                required
                maxLength={63}
                value={slug}
                onChange={(e) => {
                  setSlugEdited(true);
                  setSlug(e.target.value.toLowerCase());
                }}
                placeholder="acme"
                className="mt-2 h-12 w-full rounded-md border border-border bg-background px-3 text-sm"
              />
              <p className="mt-1 text-xs text-muted-foreground">
                Lowercase letters, numbers and hyphens
              </p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="admin-email" className="block text-sm font-medium">
                Administrator email
              </label>
              <input
                id="admin-email"
                type="email"
                required
                value={adminEmail}
                onChange={(e) => setAdminEmail(e.target.value)}
                placeholder="owner@acme.com"
                className="mt-2 h-12 w-full rounded-md border border-border bg-background px-3 text-sm"
              />
            </div>

            <div>
              <label htmlFor="admin-phone" className="block text-sm font-medium">
                Phone
              </label>
              <input
                id="admin-phone"
                inputMode="numeric"
                autoComplete="tel-national"
                maxLength={10}
                value={adminPhone}
                onChange={(e) => setAdminPhone(e.target.value)}
                placeholder="9876543210"
                className="mt-2 h-12 w-full rounded-md border border-border bg-background px-3 text-sm"
              />
            </div>

            <div>
              <label htmlFor="admin-name" className="block text-sm font-medium">
                Their name
              </label>
              <input
                id="admin-name"
                value={adminName}
                onChange={(e) => setAdminName(e.target.value)}
                placeholder="Optional"
                className="mt-2 h-12 w-full rounded-md border border-border bg-background px-3 text-sm"
              />
            </div>
          </div>

          {/* Neuvto's own rehearsals, marked at the moment the decision is
              made. Marking afterwards works and is what
              platform_mark_test_organization is for, but it depends on somebody
              remembering — which is the failure the marker exists to avoid.

              Deliberately unchecked by default and reset after every submit:
              an unmarked test workspace is an inconvenience, a real customer
              wrongly marked is on the allow-list a purge deletes from. */}
          <label
            htmlFor="is-test"
            className="flex min-h-12 items-start gap-3 rounded-md border border-border p-3"
          >
            <input
              id="is-test"
              type="checkbox"
              checked={isTest}
              onChange={(e) => setIsTest(e.target.checked)}
              data-testid="is-test"
              className="mt-0.5 size-4 shrink-0 rounded border-border"
            />
            <span className="text-sm">
              This is an internal test workspace
              <span className="mt-0.5 block text-xs text-muted-foreground">
                Records it as ours, so it can be deleted later without guessing. Changes nothing
                about how the workspace behaves.
              </span>
            </span>
          </label>

          {error && (
            <p role="alert" data-testid="provision-error" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            data-testid="provision"
            className="inline-flex h-12 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
          >
            {busy ? "Creating…" : "Create workspace and invite"}
          </button>
        </form>
      </section>

      {/* ─────────────────────────────────────────────── the list */}
      <section className="mt-10">
        <h2 className="font-display text-base font-semibold">
          {orgs.length} {orgs.length === 1 ? "workspace" : "workspaces"}
        </h2>

        {loadError && <p className="mt-2 text-sm text-destructive">{loadError}</p>}

        <ul className="mt-4 divide-y divide-border rounded-lg border border-border">
          {orgs.map((o) => (
            <li key={o.id} data-testid="customer-row" className="p-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-baseline sm:justify-between">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-medium">
                    <span className="truncate">{o.name}</span>
                    {/* The list Sada reads before asking for a purge. Without
                        this the marking is invisible until something deletes
                        by it, which is the wrong moment to discover it. */}
                    {o.isTest && (
                      <span
                        data-testid="test-badge"
                        title={o.testReason ?? undefined}
                        className="shrink-0 rounded-full border border-border px-2 py-0.5 text-xs font-normal text-muted-foreground"
                      >
                        Test
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {o.slug} · {o.memberCount} {o.memberCount === 1 ? "person" : "people"} · since{" "}
                    {new Date(o.createdAt).toLocaleDateString(undefined, {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {o.adminEmail
                    ? o.adminAccepted
                      ? `Admin: ${o.adminEmail}`
                      : `Invited: ${o.adminEmail}`
                    : "No administrator invited"}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {/* Only while unaccepted, and only so an invitation that never
                    arrived can be handed over another way. */}
                {o.adminInviteUrl && (
                  <button
                    onClick={() => {
                      void navigator.clipboard?.writeText(o.adminInviteUrl!);
                      setCopied(o.id);
                    }}
                    className="inline-flex h-12 items-center rounded-md border border-border px-3 text-sm"
                  >
                    {copied === o.id ? "Copied" : "Copy invitation link"}
                  </button>
                )}
                <button
                  onClick={() => void openModules(o.id)}
                  data-testid="manage-modules"
                  className="inline-flex h-12 items-center rounded-md border border-border px-3 text-sm"
                >
                  {modulesFor === o.id ? "Hide modules" : "Modules"}
                </button>
                <button
                  onClick={() => setAdminsFor((current) => (current === o.id ? null : o.id))}
                  data-testid="manage-super-admins"
                  className="inline-flex h-12 items-center rounded-md border border-border px-3 text-sm"
                >
                  {adminsFor === o.id ? "Hide Super Admins" : "Super Admins"}
                </button>

                {/* THE TWO DIRECTIONS ARE DELIBERATELY NOT SYMMETRICAL.

                    Unmarking is one click, because removing a marking can only
                    make a future purge refuse MORE — and it is the correction
                    somebody reaches for after realising a real customer was
                    ticked. Nothing about that should be slow.

                    Marking demands a typed reason, which is the friction that
                    stops a misclick putting a customer on the purge allow-list.
                    The database requires the reason anyway; asking for it here
                    is what makes the requirement useful rather than an error
                    message after the fact. */}
                {o.isTest ? (
                  <button
                    onClick={() => void unmark(o.id)}
                    disabled={markBusy === o.id}
                    data-testid="unmark-test"
                    className="inline-flex h-12 items-center rounded-md border border-border px-3 text-sm disabled:opacity-50"
                  >
                    {markBusy === o.id ? "Saving…" : "Not a test"}
                  </button>
                ) : (
                  <button
                    onClick={() => {
                      setMarking((current) =>
                        current?.id === o.id ? null : { id: o.id, reason: "" },
                      );
                      // Cancelling or reopening drops the previous refusal —
                      // otherwise it sits on a form the person has just closed.
                      setMarkError(null);
                    }}
                    // Disabled while this row is mid-write. Without it, Cancel
                    // inside the request window closed the form while the write
                    // still landed: the badge appeared on a workspace somebody
                    // had just said no to, which is the dangerous direction.
                    disabled={markBusy === o.id}
                    data-testid="mark-test"
                    className="inline-flex h-12 items-center rounded-md border border-border px-3 text-sm disabled:opacity-50"
                  >
                    {marking?.id === o.id ? "Cancel" : "Mark as test"}
                  </button>
                )}
              </div>

              {marking?.id === o.id && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void mark(o.id);
                  }}
                  className="mt-3 flex flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center"
                >
                  <label htmlFor={`mark-reason-${o.id}`} className="text-sm">
                    What is {o.name} being used to test?
                  </label>
                  <input
                    id={`mark-reason-${o.id}`}
                    value={marking.reason}
                    onChange={(e) =>
                      setMarking((current) =>
                        current ? { ...current, reason: e.target.value } : current,
                      )
                    }
                    required
                    autoFocus
                    placeholder="Approval chains, Aug 2026"
                    data-testid="mark-reason"
                    className="h-12 flex-1 rounded-md border border-border bg-background px-3 text-sm"
                  />
                  <button
                    type="submit"
                    disabled={markBusy === o.id}
                    data-testid="mark-confirm"
                    className="inline-flex h-12 shrink-0 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
                  >
                    {markBusy === o.id ? "Saving…" : "Mark as test"}
                  </button>
                </form>
              )}

              {/* Beside the field it is about, and inside the row it belongs to.
                  Covers the unmark direction too, which has no form to sit in. */}
              {markError?.id === o.id && (
                <p role="alert" data-testid="mark-error" className="mt-2 text-sm text-destructive">
                  {markError.message}
                </p>
              )}

              {/*
                What this customer is entitled to. Granting is Neuvto's decision
                and only Neuvto's — a customer's own administrator cannot insert
                an entitlement, which the policy before D44 allowed outright.
                What they CAN do is switch off something they hold, and that
                switch lives in their Settings, not here.
              */}
              {adminsFor === o.id && (
                <SuperAdminsPanel organizationId={o.id} organizationName={o.name} />
              )}

              {modulesFor === o.id && (
                <div className="mt-3 rounded-md border border-border bg-secondary/30 p-3">
                  {modules === null ? (
                    <div className="h-8 animate-pulse rounded bg-muted" />
                  ) : (
                    <ul className="space-y-2">
                      {modules.map((m) => (
                        <li key={m.key} className="flex items-center justify-between gap-4">
                          <span className="min-w-0">
                            <span className="block truncate text-sm font-medium">{m.name}</span>
                            <span className="block text-xs text-muted-foreground">
                              {m.status === "coming_soon"
                                ? "Not built yet"
                                : m.status === "retired"
                                  ? "Retired — off however this reads"
                                  : m.granted
                                    ? m.enabled
                                      ? "Granted · switched on by the customer"
                                      : "Granted · the customer has it switched off"
                                    : "Not granted"}
                            </span>
                          </span>
                          <button
                            onClick={() => void toggleModule(o.id, m.key, !m.granted)}
                            disabled={m.status !== "available"}
                            data-testid="toggle-module"
                            className="inline-flex h-12 shrink-0 items-center rounded-md border border-border px-3 text-sm disabled:opacity-40"
                          >
                            {m.granted ? "Withdraw" : "Grant"}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
