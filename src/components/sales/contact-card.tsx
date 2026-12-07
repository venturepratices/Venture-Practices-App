"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Building2, Check, Copy, Globe, Mail, MapPin, Pencil, Phone, User, type LucideIcon } from "lucide-react";
import { toast } from "sonner";

import { updateContactRequest, type ApiResult } from "@/lib/sales/api-client";
import { copyText } from "@/lib/sales/clipboard";
import {
  addLabel,
  copiedMessage,
  organizationCardRows,
  personCardRows,
  planSave,
  recordContactRows,
  type ContactCardField,
  type ContactCardRow,
} from "@/lib/sales/contact-card";
import type { UpdateOrganizationInput, UpdatePersonInput } from "@/lib/sales/contacts-edit";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MUTED_TEXT, MUTED_TONE } from "@/components/sales/sales-pills";

// The Contact card at the top of the lead, deal, person and practice panels
// (Mockup "Revenue Team Panels", screens 5 to 8): the email and phone big enough
// to read at a glance, each a real link (tap to write or call) with a Copy
// button. The practice's phone sits under the person's in smaller type. A
// missing value shows "No phone on file" with an Add tap target for whoever may
// change the contact, and "Not on file" for everyone else. Saving uses the
// same contact edit route as the contact panel's Details, so the checks and
// the history row are the same. The Copy and edit buttons sit in the label row,
// not beside the value, so a long email keeps the full width on a phone.

const ICONS: Record<ContactCardRow["icon"], LucideIcon> = {
  mail: Mail,
  phone: Phone,
  building: Building2,
  globe: Globe,
  pin: MapPin,
};

/** The link ink used across Sales panels (AA on the card in both themes). */
const LINK_INK = "text-cyan-700 dark:text-sky-300";

/** Copy and edit: 36px, 44px on a touch screen. */
const ICON_BUTTON = "size-9 text-muted-foreground transition-colors duration-150 pointer-coarse:size-11";

/** "Add phone" and "Add person": a text tap target, 44px on a touch screen. */
const ADD_BUTTON = cn(
  "inline-flex min-h-9 items-center rounded-sm px-1 text-[12.5px] font-semibold underline underline-offset-2 outline-none hover:decoration-current focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:min-h-11",
  LINK_INK,
);

const LABEL = cn("text-[11.5px] leading-4 font-semibold", MUTED_TEXT);

export type ContactCardProps = {
  rows: ContactCardRow[];
  /** Saves one contact field (the contact edit route); null clears it. */
  save: (field: ContactCardField, value: string | null) => Promise<ApiResult<unknown>>;
  /** After a field is saved: reload the panel. */
  onSaved: () => void;
  /** A pencil beside a value that is already there (the contact panels). Without it, only a missing value offers Add. */
  allowEditExisting?: boolean;
  /** A lead or deal with no person: a line that says so, and Add person for someone who may add one. */
  missingPerson?: { noun: "lead" | "deal"; canAdd: boolean };
  ariaLabel?: string;
};

export function ContactCard({ rows, save, onSaved, allowEditExisting = false, missingPerson, ariaLabel = "Contact" }: ContactCardProps) {
  if (rows.length === 0 && !missingPerson) return null;

  return (
    <section aria-label={ariaLabel} className="divide-y rounded-[10px] border bg-card">
      {missingPerson ? <MissingPersonRow noun={missingPerson.noun} canAdd={missingPerson.canAdd} /> : null}
      {rows.map((row) => (
        <CardRow key={row.key} row={row} save={save} onSaved={onSaved} allowEditExisting={allowEditExisting} />
      ))}
    </section>
  );
}

function IconTile({ icon, secondary = false }: { icon: LucideIcon; secondary?: boolean }) {
  const Icon = icon;
  return (
    <span
      aria-hidden="true"
      className={cn(
        "mt-1 inline-flex size-[34px] shrink-0 items-center justify-center rounded-[9px]",
        secondary ? MUTED_TONE : "bg-accent text-accent-foreground",
      )}
    >
      <Icon className={secondary ? "size-4" : "size-[18px]"} />
    </span>
  );
}

const ROW = "grid grid-cols-[34px_minmax(0,1fr)] gap-x-3 py-2 pr-2 pl-3";
const LABEL_ROW = "flex min-h-9 items-center justify-between gap-2 pointer-coarse:min-h-11";

function CardRow({
  row,
  save,
  onSaved,
  allowEditExisting,
}: {
  row: ContactCardRow;
  save: ContactCardProps["save"];
  onSaved: () => void;
  allowEditExisting: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const canEdit = row.field !== null;
  const value = row.value;
  const noun = row.label.toLowerCase();

  return (
    <div className={ROW}>
      <IconTile icon={ICONS[row.icon]} secondary={row.secondary} />
      <div className="min-w-0">
        <div className={LABEL_ROW}>
          <span className={LABEL}>{row.label}</span>
          {editing ? null : (
            <div className="flex shrink-0 items-center gap-0.5">
              {value !== null ? <CopyButton row={row} value={value} /> : null}
              {value !== null && canEdit && allowEditExisting ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Edit ${noun}`}
                  title="Edit"
                  onClick={() => setEditing(true)}
                  className={ICON_BUTTON}
                >
                  <Pencil aria-hidden="true" className="size-4" />
                </Button>
              ) : null}
              {value === null && canEdit ? (
                <button type="button" aria-label={addLabel(row)} onClick={() => setEditing(true)} className={ADD_BUTTON}>
                  {addLabel(row)}
                </button>
              ) : null}
            </div>
          )}
        </div>
        <div className="-mt-1.5 pb-1">
          {editing ? (
            <Editor row={row} save={save} onSaved={onSaved} onDone={() => setEditing(false)} />
          ) : value !== null ? (
            <Value row={row} value={value} />
          ) : (
            <span className={cn("block text-sm font-medium", MUTED_TEXT)}>{canEdit ? `No ${noun} on file` : "Not on file"}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** The value itself: a real link when it passed the link checks, plain text when it did not. Wraps, never clips. */
function Value({ row, value }: { row: ContactCardRow; value: string }) {
  const size = row.secondary ? "text-sm font-semibold" : "text-base font-[650]";
  const base = cn("block min-w-0 leading-snug [overflow-wrap:anywhere]", size);
  if (!row.href) return <span className={cn(base, "text-foreground")}>{value}</span>;
  return (
    <a
      href={row.href}
      target={row.external ? "_blank" : undefined}
      rel={row.external ? "noopener noreferrer" : undefined}
      className={cn(
        base,
        "rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50",
        LINK_INK,
      )}
    >
      {value}
    </a>
  );
}

/** Copy: the toast names what was copied, and the button says Copied for a moment. A refused copy says so. */
function CopyButton({ row, value }: { row: ContactCardRow; value: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    if (!(await copyText(value))) {
      toast.error("Could not copy. Select the text and copy it instead.");
      return;
    }
    toast(copiedMessage(row));
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={`Copy ${row.label.toLowerCase()}`}
      onClick={() => void copy()}
      className={cn(
        ICON_BUTTON,
        copied && "w-auto gap-1 bg-status-success px-2 text-status-success-foreground hover:bg-status-success hover:text-status-success-foreground",
      )}
    >
      {copied ? (
        <>
          <Check aria-hidden="true" className="size-4" strokeWidth={3} />
          <span className="text-[12.5px] font-semibold">Copied</span>
        </>
      ) : (
        <Copy aria-hidden="true" className="size-4" />
      )}
    </Button>
  );
}

/**
 * The inline editor, the same one the contact panel's Details used: Enter or
 * leaving the box saves, Esc puts the value back, and a refusal shows under
 * the box with the typed text kept so it can be fixed.
 */
function Editor({
  row,
  save,
  onSaved,
  onDone,
}: {
  row: ContactCardRow;
  save: ContactCardProps["save"];
  onSaved: () => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(row.value ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = useId();

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // A refused save puts the cursor back in the box once it is enabled again, so Esc cancels the edit
  // (focus() on a still-disabled box does nothing, and Esc from the page behind would close the panel).
  useEffect(() => {
    if (error !== null && !saving) inputRef.current?.focus();
  }, [error, saving]);

  async function commit() {
    if (saving || row.field === null) return;
    const plan = planSave(row.value, draft);
    if (plan.kind === "skip") {
      onDone();
      return;
    }
    setSaving(true);
    const result = await save(row.field, plan.value);
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast("Saved.");
    onSaved();
    onDone();
  }

  return (
    <div aria-busy={saving || undefined}>
      <Input
        ref={inputRef}
        type={row.inputType}
        inputMode={row.inputType === "text" ? undefined : row.inputType}
        autoComplete="off"
        maxLength={200}
        placeholder={row.label}
        aria-label={row.label}
        aria-invalid={error !== null || undefined}
        aria-describedby={error ? errorId : undefined}
        disabled={saving}
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            // Esc puts the value back; a second Esc closes the panel.
            event.preventDefault();
            event.stopPropagation();
            setDraft(row.value ?? "");
            setError(null);
            onDone();
          }
        }}
        className="h-9 pointer-coarse:h-11"
      />
      {error ? (
        <p id={errorId} role="alert" className="m-0 mt-1 text-xs text-destructive">
          {error}
        </p>
      ) : (
        <p className="m-0 mt-1 text-[11.5px] text-muted-foreground">Enter to save, Esc to cancel.</p>
      )}
    </div>
  );
}

/**
 * A lead or deal with no person. "Add person" opens the Details Person row's
 * picker (the same one "Add" there opens), found by the mark on its button.
 */
function MissingPersonRow({ noun, canAdd }: { noun: "lead" | "deal"; canAdd: boolean }) {
  function openPicker(event: React.MouseEvent<HTMLButtonElement>) {
    const panel = event.currentTarget.closest("[role='dialog']") ?? document;
    panel.querySelector<HTMLButtonElement>('[data-contact-action="person"]')?.click();
  }

  return (
    <div className={ROW}>
      <IconTile icon={User} />
      <div className="min-w-0">
        <div className={LABEL_ROW}>
          <span className={LABEL}>Contact</span>
          {canAdd ? (
            <button type="button" aria-label="Add person" onClick={openPicker} className={ADD_BUTTON}>
              Add person
            </button>
          ) : null}
        </div>
        <div className="-mt-1.5 pb-1">
          <span className={cn("block text-sm font-medium", MUTED_TEXT)}>{`No person on this ${noun} yet`}</span>
        </div>
      </div>
    </div>
  );
}

// --- The card on each panel ---

/** The card on a lead or a deal: the person's lines and the practice's phone. Edits save to the person. */
export function RecordContactCard({
  person,
  practicePhone,
  noun,
  canAddPerson,
  onSaved,
}: {
  person: { id: string; email: string | null; phone: string | null; canEdit: boolean } | null;
  practicePhone: string | null;
  noun: "lead" | "deal";
  /** Whoever may change the lead or deal itself: they may pick a person for it. */
  canAddPerson: boolean;
  onSaved: () => void;
}) {
  return (
    <ContactCard
      rows={recordContactRows({ person, practicePhone })}
      save={(field, value) => updateContactRequest("person", person?.id ?? "", { [field]: value } as UpdatePersonInput)}
      onSaved={onSaved}
      missingPerson={person ? undefined : { noun, canAdd: canAddPerson }}
    />
  );
}

/** The card at the top of a person's own panel: Email and Phone (changed here with the pencil), then the practice's phone. */
export function PersonContactCard({
  person,
  practicePhone,
  canEdit,
  onSaved,
}: {
  person: { id: string; email: string | null; phone: string | null };
  practicePhone: string | null;
  canEdit: boolean;
  onSaved: () => void;
}) {
  return (
    <ContactCard
      ariaLabel="Contact details"
      rows={personCardRows({ email: person.email, phone: person.phone, practicePhone, canEdit })}
      save={(field, value) => updateContactRequest("person", person.id, { [field]: value } as UpdatePersonInput)}
      onSaved={onSaved}
      allowEditExisting
    />
  );
}

/** The card at the top of a practice's panel: Phone, Website and Address, changed here with the pencil. */
export function OrganizationContactCard({
  organization,
  canEdit,
  onSaved,
}: {
  organization: { id: string; phone: string | null; website: string | null; address: string | null };
  canEdit: boolean;
  onSaved: () => void;
}) {
  return (
    <ContactCard
      ariaLabel="Contact details"
      rows={organizationCardRows({ phone: organization.phone, website: organization.website, address: organization.address, canEdit })}
      save={(field, value) => updateContactRequest("organization", organization.id, { [field]: value } as UpdateOrganizationInput)}
      onSaved={onSaved}
      allowEditExisting
    />
  );
}
