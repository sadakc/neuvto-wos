// @vitest-environment happy-dom
/**
 * D125: an admin changes a person's work email, from the Contact panel of
 * their card (Sada, 28 Nov 2026: "The admin serves as the identity for that
 * particular employee").
 *
 * For somebody signed in the change waits, 24 hours, for the person to confirm
 * it on the sign-in page with the new address; their old address works until
 * then. For somebody invited, the invitation goes again to the new address.
 * The form says what is missing under the field and never greys its button
 * (D113).
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmployeeCard } from "../contracts";
import cards from "./__fixtures__/cards.json";
import { AppError } from "@/platform/errors";

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  listDocumentViews: vi.fn(),
  getThisYear: vi.fn(),
  listCardViews: vi.fn(),
  listActiveUnits: vi.fn(),
  listDesignations: vi.fn(),
  getAdminOverview: vi.fn(),
  listManagerCandidates: vi.fn(),
  updateEmployee: vi.fn(),
  getRestrictedReads: vi.fn(),
  listChangeRequests: vi.fn(),
  listShifts: vi.fn(),
  requestEmailChange: vi.fn(),
  cancelEmailChange: vi.fn(),
}));
vi.mock("../handlers", () => api);
vi.mock("../recordExport", () => ({ downloadRecordPdf: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <a>{children}</a>,
}));

import { EmployeeCardView } from "./EmployeeCardView";

const admin = cards.admin as unknown as EmployeeCard;
/** An admin looking at a signed-in person's card, with the change offered. */
const signedIn: EmployeeCard = {
  ...admin,
  hasSignedIn: true,
  workEmail: "priya.emp@acme.test",
  capabilities: { ...admin.capabilities, canChangeEmail: true, emailChange: null },
};
const invited: EmployeeCard = { ...signedIn, hasSignedIn: false, stage: "invited" };

const user = () => userEvent.setup();
const contact = () => screen.getByTestId("panel-contact");

beforeEach(() => {
  vi.clearAllMocks();
  for (const f of Object.values(api)) f.mockResolvedValue([]);
  api.getThisYear.mockResolvedValue(null);
  api.getAdminOverview.mockResolvedValue(null);
});

async function open(card: EmployeeCard, onChanged = vi.fn()) {
  const u = user();
  render(<EmployeeCardView card={card} onChanged={onChanged} />);
  await u.click(within(contact()).getByRole("button", { name: "Change work email" }));
  return { u, dialog: await screen.findByRole("dialog"), onChanged };
}

describe("who is offered it", () => {
  it("is not offered where the card does not allow it: the person, or an admin's own", () => {
    render(
      <EmployeeCardView
        card={{ ...signedIn, capabilities: { ...signedIn.capabilities, canChangeEmail: false } }}
      />,
    );
    expect(within(contact()).queryByRole("button", { name: "Change work email" })).toBeNull();
  });
});

describe("changing it for somebody signed in", () => {
  it("says what will happen, and marks the field required", async () => {
    const { dialog } = await open(signedIn);
    expect(within(dialog).getByRole("heading", { name: "Change work email" })).toBeInTheDocument();
    const said = dialog.textContent ?? "";
    expect(said).toContain("Nothing changes until");
    expect(said).toContain("on the sign-in page");
    expect(said).toContain("within 24 hours");
    expect(said).toContain("priya.emp@acme.test keeps working until then");
    expect(said).toContain("signed out on every other device");
    expect(said).toContain("both addresses are told");
    expect(within(dialog).getByText("New work email")).toHaveAttribute("data-required", "true");
  });

  it("says what is missing under the field, and sends nothing", async () => {
    const { u, dialog } = await open(signedIn);
    const save = within(dialog).getByRole("button", { name: "Change email" });
    expect(save).not.toBeDisabled();
    await u.click(save);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("New work email can't be empty.");
    expect(within(dialog).getByLabelText(/New work email/)).toHaveAttribute("aria-invalid", "true");

    await u.type(within(dialog).getByLabelText(/New work email/), "priya.acme.test");
    await u.click(save);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "Enter an email address, like name@example.com.",
    );
    expect(api.requestEmailChange).not.toHaveBeenCalled();
  });

  it("puts the server's refusal under the field", async () => {
    api.requestEmailChange.mockRejectedValue(
      new AppError("VALIDATION_FAILED", "Somebody already signs in with that email."),
    );
    const { u, dialog } = await open(signedIn);
    await u.type(within(dialog).getByLabelText(/New work email/), "ravi.emp@acme.test");
    await u.click(within(dialog).getByRole("button", { name: "Change email" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Somebody already signs in with that email.",
    );
  });

  it("asks for it, then says it is waiting for the person", async () => {
    api.requestEmailChange.mockResolvedValue({
      status: "pending",
      email: "priya.k@acme.test",
      expiresAt: "2026-11-29T10:00:00Z",
    });
    const { u, dialog, onChanged } = await open(signedIn);
    await u.type(within(dialog).getByLabelText(/New work email/), " Priya.K@acme.test ");
    await u.click(within(dialog).getByRole("button", { name: "Change email" }));
    expect(api.requestEmailChange).toHaveBeenCalledWith(signedIn.id, "Priya.K@acme.test");
    expect(await within(dialog).findByTestId("email-change-done")).toHaveTextContent(
      "Waiting for them to confirm priya.k@acme.test",
    );
    expect(onChanged).toHaveBeenCalled();
  });
});

describe("for somebody invited", () => {
  it("says the invitation goes again, and says so once done", async () => {
    api.requestEmailChange.mockResolvedValue({ status: "reinvited", email: "deepak@acme.test" });
    const { u, dialog } = await open(invited);
    expect(dialog.textContent).toContain("The invitation waiting is withdrawn");
    expect(dialog.textContent).not.toContain("on the sign-in page");
    await u.type(within(dialog).getByLabelText(/New work email/), "deepak@acme.test");
    await u.click(within(dialog).getByRole("button", { name: "Change email" }));
    expect(await within(dialog).findByTestId("email-change-done")).toHaveTextContent(
      "A new invitation went to deepak@acme.test",
    );
  });
});

describe("a change waiting", () => {
  const waiting = (lapsed: boolean): EmployeeCard => ({
    ...signedIn,
    capabilities: {
      ...signedIn.capabilities,
      emailChange: { newEmail: "priya.k@acme.test", expiresAt: "2026-11-29T10:00:00Z", lapsed },
    },
  });

  it("is shown under the work email, and can be cancelled", async () => {
    api.cancelEmailChange.mockResolvedValue(undefined);
    const onChanged = vi.fn();
    const u = user();
    render(<EmployeeCardView card={waiting(false)} onChanged={onChanged} />);
    const note = within(contact()).getByTestId("email-change-waiting");
    expect(note).toHaveTextContent("Changing to priya.k@acme.test");
    expect(note).toHaveTextContent("waiting for them to confirm it on the sign-in page");
    await u.click(within(note).getByRole("button", { name: "Cancel the change" }));
    expect(api.cancelEmailChange).toHaveBeenCalledWith(signedIn.id);
    expect(onChanged).toHaveBeenCalled();
  });

  it("says when it has lapsed", () => {
    render(<EmployeeCardView card={waiting(true)} />);
    expect(within(contact()).getByTestId("email-change-waiting")).toHaveTextContent(
      "Lapsed: priya.k@acme.test was not confirmed within 24 hours",
    );
  });
});
