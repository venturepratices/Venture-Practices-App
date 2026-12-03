"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Archive, MoreVertical } from "lucide-react";
import { toast } from "sonner";

import { setContactArchivedRequest } from "@/lib/sales/api-client";
import type { ContactKind } from "@/lib/sales/contacts-query";
import { refreshAfterWrite } from "@/lib/sales/panel-url";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

// The contact panel's three-dots menu (owner or admin only; the panel decides
// who sees it). One item for now: Archive. There is no confirm step: an
// archived contact drops out of the list, the panel and the history for
// everyone, so the toast's Undo is the only way back in the app and has to
// work after the panel has closed.

const UNDO_TOAST_MS = 10_000;

/** Puts the contact back after an Undo: says so and has the page behind show it again, or reports why it could not. */
async function restoreContact(kind: ContactKind, contactId: string, onRestored: () => void) {
  const result = await setContactArchivedRequest(kind, contactId, false);
  if (!result.ok) {
    toast.error(result.error);
    return;
  }
  toast("Contact restored.");
  onRestored();
}

/**
 * Archives the contact. On success the panel is handed over to close
 * (`onArchived`) and a toast offers Undo; on a refusal the error is shown and
 * nothing else happens, so the panel stays open.
 */
export async function archiveContact(
  kind: ContactKind,
  contactId: string,
  { onArchived, onRestored }: { onArchived: () => void; onRestored: () => void },
): Promise<void> {
  const result = await setContactArchivedRequest(kind, contactId, true);
  if (!result.ok) {
    toast.error(result.error);
    return;
  }
  onArchived();
  // Undo is the only way back in the app, so the toast stays up longer than Sonner's default.
  toast("Contact archived.", {
    duration: UNDO_TOAST_MS,
    cancel: { label: "Undo", onClick: () => void restoreContact(kind, contactId, onRestored) },
  });
}

export function ContactActionsMenu({
  kind,
  contactId,
  name,
  onArchived,
}: {
  kind: ContactKind;
  contactId: string;
  name: string;
  /** The contact is archived: close the panel (it is now unavailable) and refresh the page behind. */
  onArchived: () => void;
}) {
  const router = useRouter();
  const [archiving, setArchiving] = useState(false);

  async function archive() {
    setArchiving(true);
    try {
      await archiveContact(kind, contactId, { onArchived, onRestored: () => refreshAfterWrite(router) });
    } finally {
      setArchiving(false);
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Actions for ${name}`}
            className="size-[30px] shrink-0 pointer-coarse:size-10"
          />
        }
      >
        <MoreVertical aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={archiving} onClick={() => void archive()} className="pointer-coarse:min-h-10">
          <Archive aria-hidden="true" /> Archive
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
