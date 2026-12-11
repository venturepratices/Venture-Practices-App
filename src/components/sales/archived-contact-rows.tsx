"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Archive, Info, RotateCcw } from "lucide-react";
import { toast } from "sonner";

import { setContactArchivedRequest } from "@/lib/sales/api-client";
import { archivedLabel, contactMetaCount } from "@/lib/sales/contacts-client";
import type { ContactRow } from "@/lib/sales/contacts-page";
import type { ContactKind } from "@/lib/sales/contacts-query";
import { refreshAfterWrite } from "@/lib/sales/panel-url";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { MUTED_TEXT, OwnerAvatar } from "@/components/sales/sales-pills";

// What the Contacts page shows for `?scope=archived`: a note on whose
// contacts these are, then the archived ones with a Restore button on each
// (or "Nothing archived."). An archived contact has no panel to open, so a row
// is plain text with no link and no pointer cursor. Under 640px each row is two
// lines (the name, then the organization or people count and the "Archived"
// day, muted) with the Restore button on the right. Search, tabs and "Show
// more" are the page's own and work here as they do on the live list.

const HEAD = "border-b bg-muted/40 px-3 py-[9px] text-left text-[11.5px] font-semibold whitespace-nowrap text-muted-foreground";
const CELL = "px-3 py-[9px] align-middle [overflow-wrap:anywhere] max-sm:hidden";

/** The strip above the list: why these are missing elsewhere, whose they are, and what Restore does. */
export function ArchivedNote({ isAdmin }: { isAdmin: boolean }) {
  const whose = isAdmin ? "You are an admin, so you see everyone's." : "You see the contacts you own.";
  return (
    <div className="mb-3 flex items-start gap-2 rounded-[10px] border bg-muted/40 px-3 py-[9px] text-[13px]">
      <Info aria-hidden="true" className="mt-px size-4 shrink-0 text-muted-foreground" />
      <p>{`Archived contacts are hidden from Contacts, deals and search. ${whose} Restore puts one back.`}</p>
    </div>
  );
}

/** Nothing archived yet (no search): no action, since archiving happens from a contact's own panel. */
export function ArchivedEmpty() {
  return (
    <div className="rounded-[10px] border bg-card">
      <EmptyState
        icon={Archive}
        title="Nothing archived."
        description="Contacts you archive from their panel show up here, and you can restore them."
      />
    </div>
  );
}

/**
 * Puts an archived contact back: says so and has the page behind refreshed
 * (`onRestored`), or shows why it could not. Resolves true when it is back.
 */
export async function restoreArchivedContact(kind: ContactKind, id: string, onRestored: () => void): Promise<boolean> {
  const result = await setContactArchivedRequest(kind, id, false);
  if (!result.ok) {
    toast.error(result.error);
    return false;
  }
  toast("Contact restored.");
  onRestored();
  return true;
}

/** The archived rows of the tab shown, as a table (a stack of two-line rows under 640px). */
export function ArchivedTable({
  people,
  rows,
  ownerNames,
}: {
  people: boolean;
  rows: ContactRow[];
  /** Team member id to full name: the avatar's owner and the "by" in the Archived column. */
  ownerNames: ReadonlyMap<string, string>;
}) {
  const now = new Date();
  return (
    <div className="relative overflow-x-auto rounded-[10px] border bg-card">
      <table aria-label={people ? "Archived people" : "Archived organizations"} className="w-full border-collapse text-[13px] max-sm:block">
        <thead className="max-sm:hidden">
          <tr>
            <th className={cn(HEAD, "w-px")}>
              <span className="sr-only">Owner</span>
            </th>
            <th className={HEAD}>{people ? "Name" : "Organization"}</th>
            <th className={HEAD}>{people ? "Organization" : "People"}</th>
            <th className={HEAD}>Archived</th>
            <th className={cn(HEAD, "w-px")}>
              <span className="sr-only">Restore</span>
            </th>
          </tr>
        </thead>
        <tbody className="max-sm:block">
          {rows.map((row) => (
            <ArchivedRowView
              key={row.id}
              row={row}
              ownerName={ownerNames.get(row.ownerId) ?? null}
              archived={archivedLabel(row, ownerNames, now)}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ArchivedRowView({ row, ownerName, archived }: { row: ContactRow; ownerName: string | null; archived: string }) {
  const router = useRouter();
  const [restoring, setRestoring] = useState(false);
  const owner = ownerName ?? "No longer in Sales";
  // The People tab's second column is the organization; the Organizations tab's is how many people it has.
  const detail = row.kind === "person" ? row.organizationName : contactMetaCount(row.peopleCount ?? 0);

  async function restore() {
    setRestoring(true);
    const restored = await restoreArchivedContact(row.kind, row.id, () => refreshAfterWrite(router));
    // Back in the list means the row is about to go: it stays disabled until it does, so a second tap cannot restore it twice.
    if (!restored) setRestoring(false);
  }

  return (
    <tr className="border-b last:border-b-0 max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center max-sm:gap-x-3 max-sm:gap-y-0.5 max-sm:px-3 max-sm:py-2.5">
      <td className="w-px px-3 py-[9px] align-middle max-sm:hidden">
        <OwnerAvatar id={row.ownerId} name={owner} />
      </td>
      <td className={cn("px-3 py-[9px] align-middle font-semibold [overflow-wrap:anywhere]", MUTED_TEXT, "max-sm:col-start-1 max-sm:row-start-1 max-sm:p-0")}>
        {row.name}
      </td>
      <td className={CELL}>{detail ?? <span className={MUTED_TEXT}>None</span>}</td>
      <td className={cn(CELL, "whitespace-nowrap", MUTED_TEXT)}>{archived}</td>
      <td className={cn("hidden max-sm:block max-sm:col-start-1 max-sm:row-start-2 text-[12.5px] [overflow-wrap:anywhere]", MUTED_TEXT)}>
        {[detail, archived].filter(Boolean).join(" · ")}
      </td>
      {/* w-px shrinks the table column to the button; as a grid item under 640px it would make the auto track 1px wide. */}
      <td className="w-px px-3 py-[9px] text-right align-middle max-sm:w-auto max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1 max-sm:p-0">
        <Button
          variant="outline"
          size="sm"
          aria-label={`Restore ${row.name}`}
          disabled={restoring}
          onClick={() => void restore()}
          className="pointer-coarse:min-h-10"
        >
          <RotateCcw aria-hidden="true" />
          Restore
        </Button>
      </td>
    </tr>
  );
}
