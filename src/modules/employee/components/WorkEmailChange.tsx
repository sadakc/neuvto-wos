/**
 * D125: an admin changes a person's work email, which is the address they
 * sign in with (Sada, 28 Nov 2026: "The admin serves as the identity for that
 * particular employee"). Offered on the Contact panel by the card
 * (capabilities.canChangeEmail): to an Employee Admin or Super Admin, never
 * for their own, and not for a draft, whose email the draft editor sets.
 *
 * For somebody signed in, nothing changes until they confirm it: on the
 * sign-in page, with the new address, by a code sent there, within 24 hours.
 * Then they are signed out on every other device and both addresses are told.
 * For somebody invited, the invitation waiting goes again to the new address.
 */

import { useState } from "react";
import { LabelText, FieldError } from "@/components/shared/required";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { emptyMessage } from "@/lib/required";
import { isAppError } from "@/platform/errors";
import type { EmployeeCard } from "../contracts";
import { checkField } from "../fieldRules";
import { formatDate } from "../format";
import { cancelEmailChange, requestEmailChange } from "../handlers";

const input =
  "mt-1 h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm aria-invalid:border-destructive";

const errorText = (err: unknown, fallback: string) => (isAppError(err) ? err.message : fallback);

export function WorkEmailChange({
  card,
  onChanged,
}: {
  card: EmployeeCard;
  onChanged?: () => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState("");

  if (!card.capabilities.canChangeEmail) return null;
  const waiting = card.capabilities.emailChange;
  const now = card.workEmail ?? "their present email";

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const typed = email.trim();
    // D113: what is wrong, said under the field on pressing the button.
    const wrong = !typed ? emptyMessage("New work email") : checkField("email", typed);
    setProblem(wrong ?? "");
    if (wrong) return;
    setBusy(true);
    try {
      const r = await requestEmailChange(card.id, typed);
      setDone(
        r.status === "pending"
          ? `Waiting for them to confirm ${r.email} on the sign-in page. Until they do, ${now} keeps working.`
          : r.status === "reinvited"
            ? `A new invitation went to ${r.email}. The old link no longer works.`
            : `Their work email is now ${r.email}.`,
      );
      await onChanged?.();
    } catch (err) {
      setProblem(errorText(err, "The email couldn't be changed."));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setCancelError("");
    setCancelling(true);
    try {
      await cancelEmailChange(card.id);
      await onChanged?.();
    } catch (err) {
      setCancelError(errorText(err, "The change couldn't be cancelled."));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      {waiting && (
        <div
          data-testid="email-change-waiting"
          className="w-full rounded-md border border-border bg-muted/40 px-3 py-2 text-sm"
        >
          {waiting.lapsed ? (
            <p>
              Lapsed: {waiting.newEmail} was not confirmed within 24 hours. {now} still signs in.
              Change it again to send a fresh request.
            </p>
          ) : (
            <p>
              Changing to <span className="font-medium">{waiting.newEmail}</span>, waiting for them
              to confirm it on the sign-in page by {formatDate(waiting.expiresAt.slice(0, 10))}{" "}
              {new Date(waiting.expiresAt).toLocaleTimeString("en-IN", {
                hour: "2-digit",
                minute: "2-digit",
              })}
              . Until then {now} keeps working.
            </p>
          )}
          <button
            type="button"
            onClick={() => void cancel()}
            className="mt-1 h-11 text-sm font-medium text-primary hover:underline"
          >
            {cancelling ? "Cancelling…" : "Cancel the change"}
          </button>
          <FieldError>{cancelError}</FieldError>
        </div>
      )}
      <button
        type="button"
        data-testid="change-work-email"
        onClick={() => {
          setEmail("");
          setProblem("");
          setDone("");
          setOpen(true);
        }}
        className="h-11 rounded-md border border-border px-4 text-sm font-medium"
      >
        Change work email
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Change work email</DialogTitle>
            <DialogDescription>
              {card.fullName ?? "They"} sign in today with {now}.
            </DialogDescription>
          </DialogHeader>
          {done ? (
            <div className="grid gap-3 text-sm">
              <p data-testid="email-change-done">{done}</p>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="h-11 justify-self-start rounded-md border border-border px-4 text-sm"
              >
                Close
              </button>
            </div>
          ) : (
            <form noValidate onSubmit={submit} className="grid gap-3 text-sm">
              {card.hasSignedIn ? (
                <p className="text-foreground-secondary">
                  Nothing changes until they confirm it: on the sign-in page, they enter the new
                  email and the code we send there, within 24 hours. {now} keeps working until then.
                  Once confirmed, they sign in with the new email, they're signed out on every other
                  device, and both addresses are told.
                </p>
              ) : (
                <p className="text-foreground-secondary">
                  The invitation waiting is withdrawn, and a new one goes to the new email.
                </p>
              )}
              <label className="min-w-0">
                <span className="block text-eyebrow font-semibold tracking-eyebrow text-muted-foreground uppercase">
                  <LabelText required>New work email</LabelText>
                </span>
                <input
                  type="email"
                  inputMode="email"
                  autoComplete="off"
                  maxLength={200}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    if (problem) {
                      const t = e.target.value.trim();
                      setProblem(
                        !t ? emptyMessage("New work email") : (checkField("email", t) ?? ""),
                      );
                    }
                  }}
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? "new-work-email-error" : undefined}
                  className={input}
                />
                <FieldError id="new-work-email-error">{problem}</FieldError>
              </label>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className="h-11 rounded-md bg-primary px-4 text-sm font-semibold text-primary-foreground"
                >
                  {busy ? "Changing…" : "Change email"}
                </button>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="h-11 rounded-md border border-border px-4 text-sm"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
