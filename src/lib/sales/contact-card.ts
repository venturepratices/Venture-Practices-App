import { mailtoHref, safeWebHref, telHref } from "@/lib/sales/contact-links";

// The Contact card at the top of the lead, deal, person and practice panels:
// which lines it shows, which are real links, and which the viewer may fill in
// or change on the spot. Pure and client-safe, so the panels and their tests
// share one answer. Links come only from the checks in contact-links.ts, so an
// odd stored value is shown as text and never as a link.

/** The contact field a row's editor saves (the same names the contact edit route takes). */
export type ContactCardField = "email" | "phone" | "website" | "address";

export type ContactCardRow = {
  key: "email" | "phone" | "practicePhone" | "website" | "address";
  label: string;
  icon: "mail" | "phone" | "building" | "globe" | "pin";
  /** The stored text, or null when the contact has none (blank counts as none). */
  value: string | null;
  /** `mailto:`, `tel:` or a web address that passed the link checks; null shows the value as text. */
  href: string | null;
  /** A website opens in a new tab. */
  external: boolean;
  /** Smaller type: the practice's phone under the person's, and an address. */
  secondary: boolean;
  /** The contact field the inline editor saves; null when this viewer cannot change the row here. */
  field: ContactCardField | null;
  inputType: "email" | "tel" | "url" | "text";
};

/** Stored text with nothing in it counts as not set. */
function present(value: string | null): string | null {
  return value !== null && value.trim() !== "" ? value : null;
}

type RowSeed = Pick<ContactCardRow, "key" | "label" | "icon" | "inputType"> & {
  field: ContactCardField | null;
  secondary?: boolean;
  external?: boolean;
};

function row(seed: RowSeed, rawValue: string | null, href: (value: string) => string | null, canEdit: boolean): ContactCardRow {
  const value = present(rawValue);
  return {
    key: seed.key,
    label: seed.label,
    icon: seed.icon,
    value,
    href: value ? href(value) : null,
    external: seed.external ?? false,
    secondary: seed.secondary ?? false,
    field: canEdit ? seed.field : null,
    inputType: seed.inputType,
  };
}

/**
 * A person's lines: Email and Phone first, the practice's phone under them
 * when the practice has one. The practice's phone is read only here (it is
 * changed on the practice).
 */
export function personCardRows(input: {
  email: string | null;
  phone: string | null;
  practicePhone: string | null;
  /** The contact's owner or an admin. */
  canEdit: boolean;
}): ContactCardRow[] {
  const rows = [
    row({ key: "email", label: "Email", icon: "mail", inputType: "email", field: "email" }, input.email, mailtoHref, input.canEdit),
    row({ key: "phone", label: "Phone", icon: "phone", inputType: "tel", field: "phone" }, input.phone, telHref, input.canEdit),
  ];
  const practice = row(
    { key: "practicePhone", label: "Practice phone", icon: "building", inputType: "tel", field: null, secondary: true },
    input.practicePhone,
    telHref,
    false,
  );
  return practice.value ? [...rows, practice] : rows;
}

/**
 * The lines on a lead or a deal: its person's, plus the practice's phone. With
 * no person only the practice's phone is left (and nothing when it has none).
 */
export function recordContactRows(input: {
  person: { email: string | null; phone: string | null; canEdit: boolean } | null;
  practicePhone: string | null;
}): ContactCardRow[] {
  const rows = personCardRows({
    email: input.person?.email ?? null,
    phone: input.person?.phone ?? null,
    practicePhone: input.practicePhone,
    canEdit: input.person?.canEdit ?? false,
  });
  return input.person ? rows : rows.filter((row) => row.key === "practicePhone");
}

/** A practice's lines: Phone, Website, then Address in smaller type. All three stay, so an editor can fill them in. */
export function organizationCardRows(input: {
  phone: string | null;
  website: string | null;
  address: string | null;
  /** The contact's owner or an admin. */
  canEdit: boolean;
}): ContactCardRow[] {
  return [
    row({ key: "phone", label: "Phone", icon: "phone", inputType: "tel", field: "phone" }, input.phone, telHref, input.canEdit),
    row(
      { key: "website", label: "Website", icon: "globe", inputType: "url", field: "website", external: true },
      input.website,
      safeWebHref,
      input.canEdit,
    ),
    row(
      { key: "address", label: "Address", icon: "pin", inputType: "text", field: "address", secondary: true },
      input.address,
      () => null,
      input.canEdit,
    ),
  ];
}

/** The toast after Copy: "Email copied." */
export function copiedMessage(row: Pick<ContactCardRow, "label">): string {
  return `${row.label} copied.`;
}

/** The button that stands where a missing value would be: "Add phone". */
export function addLabel(row: Pick<ContactCardRow, "label">): string {
  return `Add ${row.label.toLowerCase()}`;
}

/** What leaving or confirming an editor does: nothing, or save this value (null clears it). */
export type SavePlan = { kind: "skip" } | { kind: "save"; value: string | null };

/**
 * Decides what to do with a typed value. The spaces around it never count,
 * so a box left as it was changes nothing (and writes no history row), and an
 * emptied box clears the field.
 */
export function planSave(stored: string | null, draft: string): SavePlan {
  const next = draft.trim();
  if (next === (stored ?? "").trim()) return { kind: "skip" };
  return { kind: "save", value: next === "" ? null : next };
}
