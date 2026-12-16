"use client";

import { useId, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";

import { createDeliveryCardRequest } from "@/lib/sales/api-client";
import { HANDOFF_STAGES, MAILING_NUMBER_MAX } from "@/lib/sales/constants";
import { changePanelUrl, panelHref, refreshAfterWrite } from "@/lib/sales/panel-url";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// "Create delivery card" in the deal panel's header: hands a Sales deal off to
// Client Delivery as one card per mailing, in the stage picked. Shown to
// everyone, but only the deal owner or an admin can press it (the server
// checks again). On success the board behind refreshes and the panel opens the
// new card, through the same URL change as opening any deal (panel-url.ts).

type StageKey = (typeof HANDOFF_STAGES)[number]["key"];

const STAGE_ITEMS = Object.fromEntries(HANDOFF_STAGES.map((stage) => [stage.key, stage.name]));
const MAILING_NUMBERS = Array.from({ length: MAILING_NUMBER_MAX }, (_, index) => index + 1);
const MAILING_ITEMS = Object.fromEntries(MAILING_NUMBERS.map((number) => [String(number), `Mailing ${String(number).padStart(2, "0")}`]));

export function DeliveryHandoffButton({ dealId, canEdit }: { dealId: string; canEdit: boolean }) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        disabled={!canEdit}
        aria-disabled={!canEdit || undefined}
        title={canEdit ? undefined : "Only the deal owner or an admin can do this."}
        onClick={() => setOpen(true)}
        className="max-sm:flex-1 pointer-coarse:min-h-10"
      >
        Create delivery card
      </Button>
      <Dialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
        <DialogContent className="sm:max-w-[420px]">
          {open ? <HandoffForm dealId={dealId} saving={saving} onSavingChange={setSaving} onClose={() => setOpen(false)} /> : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function HandoffForm({
  dealId,
  saving,
  onSavingChange,
  onClose,
}: {
  dealId: string;
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onClose: () => void;
}) {
  const id = useId();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [stage, setStage] = useState<StageKey>(HANDOFF_STAGES[0].key);
  const [mailing, setMailing] = useState("1");
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setError(null);
    onSavingChange(true);
    const result = await createDeliveryCardRequest(dealId, { stage, mailingNumber: Number(mailing) });
    onSavingChange(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onClose();
    toast("Delivery card created.");
    // The board behind refreshes, then the panel switches to the new card.
    refreshAfterWrite(router);
    changePanelUrl(panelHref(pathname, searchParams.toString(), { kind: "deal", id: result.data.deal.id }), "push", router);
  }

  return (
    <form onSubmit={submit} className="grid gap-4" noValidate>
      <DialogHeader>
        <DialogTitle>Create delivery card</DialogTitle>
        <DialogDescription>
          Adds one card to Client Delivery for this practice. This deal stays where it is.
        </DialogDescription>
      </DialogHeader>

      <div className="grid gap-3 min-[400px]:grid-cols-2">
        <div className="grid min-w-0 gap-1.5">
          <Label id={`${id}-stage`} className="text-xs text-muted-foreground">
            Starting stage
          </Label>
          <Select items={STAGE_ITEMS} value={stage} onValueChange={(next) => typeof next === "string" && next in STAGE_ITEMS && setStage(next as StageKey)}>
            <SelectTrigger aria-labelledby={`${id}-stage`} className="w-full pointer-coarse:h-10">
              <SelectValue className="truncate" />
            </SelectTrigger>
            <SelectContent>
              {HANDOFF_STAGES.map((option) => (
                <SelectItem key={option.key} value={option.key} className="pointer-coarse:min-h-10">
                  {option.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="grid min-w-0 gap-1.5">
          <Label id={`${id}-mailing`} className="text-xs text-muted-foreground">
            Mailing
          </Label>
          <Select items={MAILING_ITEMS} value={mailing} onValueChange={(next) => typeof next === "string" && next in MAILING_ITEMS && setMailing(next)}>
            <SelectTrigger aria-labelledby={`${id}-mailing`} className="w-full pointer-coarse:h-10">
              <SelectValue className="truncate" />
            </SelectTrigger>
            <SelectContent>
              {MAILING_NUMBERS.map((number) => (
                <SelectItem key={number} value={String(number)} className="pointer-coarse:min-h-10">
                  {MAILING_ITEMS[String(number)]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {error ? (
        <p role="alert" className="-mt-2 text-[0.8rem] text-destructive">
          {error}
        </p>
      ) : null}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose} disabled={saving} className="pointer-coarse:min-h-10">
          Cancel
        </Button>
        <Button type="submit" disabled={saving} className="pointer-coarse:min-h-10">
          Create card
        </Button>
      </DialogFooter>
    </form>
  );
}
