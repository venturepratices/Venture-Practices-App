"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Flag, Plus, X } from "lucide-react";
import { toast } from "sonner";

import { addToClientDeliveryRequest, setDealFieldRequest } from "@/lib/sales/api-client";
import type { ClientDeliveryBoardData, DeliveryCard, DeliveryUrgency } from "@/lib/sales/client-delivery";
import { IN_HOME_WEEK_FIELD_KEY } from "@/lib/sales/constants";
import { shortName } from "@/lib/sales/format";
import { cn, formatDate, startOfDay } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { CARD_CLASS } from "@/components/sales/deal-card";
import { type ContactChoice, contactBody, ContactPicker } from "@/components/sales/contact-picker";
import type { DealsViewer } from "@/components/sales/deal-quick-actions";
import { OwnerAvatar } from "@/components/sales/sales-pills";
import { DEAL_PANEL_SHEET_CLASS } from "@/lib/sales/panel-client";

// Robert's Client Delivery board (docs/superpowers/plans/2026-12-15-client-
// delivery-tracker-scope.md, Layout C "Urgency board" — DJ's pick 2026-12-15):
// cards grouped by how urgent their In-Home Week date is, not by production
// stage. A card opens a detail panel where the only real action is recording
// the next mailing's date — booking one resets the clock (deals.ts). "+ Add to
// Client Delivery" covers the hybrid's manual half (a client with no Sales/
// Consulting deal to win); the auto half happens on its own when a deal is won.

const URGENCY_TONE: Record<DeliveryUrgency, string> = {
  flagged: "bg-secondary-accent text-secondary-accent-foreground",
  overdue: "bg-status-danger text-status-danger-foreground",
  "within-60": "bg-status-warning text-status-warning-foreground",
  "on-track": "bg-status-success text-status-success-foreground",
};

const URGENCY_PILL_LABEL: Record<DeliveryUrgency, (card: DeliveryCard) => string> = {
  flagged: () => "No date on record",
  overdue: (card) => `Overdue${card.inHomeWeek ? ` · ${formatDate(startOfDay(card.inHomeWeek), { month: "short", day: "numeric" })}` : ""}`,
  "within-60": (card) => (card.inHomeWeek ? formatDate(startOfDay(card.inHomeWeek), { month: "short", day: "numeric" }) : ""),
  "on-track": (card) => (card.inHomeWeek ? formatDate(startOfDay(card.inHomeWeek), { month: "short", day: "numeric" }) : "In motion"),
};

function UrgencyPill({ card }: { card: DeliveryCard }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-[7px] py-0.5 text-[11px] leading-[1.4] font-semibold whitespace-nowrap [&_svg]:size-3",
        URGENCY_TONE[card.urgency],
      )}
    >
      {card.urgency === "flagged" ? <Flag aria-hidden="true" /> : null}
      {URGENCY_PILL_LABEL[card.urgency](card)}
    </span>
  );
}

function DeliveryCardButton({ card, onOpen }: { card: DeliveryCard; onOpen: () => void }) {
  return (
    <button type="button" onClick={onOpen} className={cn(CARD_CLASS, "w-full")}>
      <div className="flex items-center gap-1.5">
        <OwnerAvatar id={card.ownerId} name={card.ownerName} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{card.organizationName ?? card.personName ?? card.title}</span>
      </div>
      <span className="text-[11px] text-muted-foreground">{card.stageName}</span>
      <UrgencyPill card={card} />
    </button>
  );
}

function ColumnSection({
  urgency,
  label,
  cards,
  onOpen,
}: {
  urgency: DeliveryUrgency;
  label: string;
  cards: DeliveryCard[];
  onOpen: (card: DeliveryCard) => void;
}) {
  return (
    <div className="flex min-w-[260px] shrink-0 snap-start flex-col gap-2 sm:min-w-0 sm:shrink sm:flex-1">
      <div className="flex items-center gap-1.5 px-0.5">
        <span className={cn("size-2 rounded-full", URGENCY_TONE[urgency].split(" ")[0])} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-foreground">{label}</h2>
        <span className="text-[12px] text-muted-foreground">{cards.length}</span>
      </div>
      <div className="flex flex-col gap-2">
        {cards.length === 0 ? (
          <p className="rounded-lg border border-dashed px-2.5 py-3 text-center text-[12px] text-muted-foreground">Nothing here.</p>
        ) : (
          cards.map((card) => <DeliveryCardButton key={card.id} card={card} onOpen={() => onOpen(card)} />)
        )}
      </div>
    </div>
  );
}

function DeliveryDetailPanel({ card, onClose, onChanged }: { card: DeliveryCard; onClose: () => void; onChanged: () => void }) {
  const [date, setDate] = useState(card.inHomeWeek ?? "");
  const [saving, setSaving] = useState(false);

  async function commit(next: string) {
    const value = next === "" ? null : next;
    if (value === (card.inHomeWeek ?? null)) return;
    setSaving(true);
    const result = await setDealFieldRequest(card.id, IN_HOME_WEEK_FIELD_KEY, value);
    setSaving(false);
    if (!result.ok) {
      toast.error(result.error);
      setDate(card.inHomeWeek ?? "");
      return;
    }
    toast(value ? "In-Home Week saved. The clock on the mailing-plan check resets." : "Date cleared.");
    onChanged();
  }

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start justify-between gap-2 border-b px-4 py-3.5">
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold">{card.organizationName ?? card.personName ?? card.title}</h2>
          <p className="text-[12px] text-muted-foreground">{card.stageName}</p>
        </div>
        <Button variant="ghost" size="icon" className="size-7 shrink-0" onClick={onClose} aria-label="Close">
          <X className="size-4" />
        </Button>
      </div>
      <div className="flex flex-col gap-4 overflow-y-auto px-4 py-4">
        <div className="flex items-center gap-2">
          <OwnerAvatar id={card.ownerId} name={card.ownerName} />
          <span className="text-[13px]">{shortName(card.ownerName)}</span>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="in-home-week" className="text-xs text-muted-foreground">
            In-Home Week
          </Label>
          <Input
            id="in-home-week"
            type="date"
            value={date}
            disabled={saving}
            onChange={(event) => setDate(event.target.value)}
            onBlur={() => void commit(date)}
            className="tabular-nums pointer-coarse:h-10"
          />
          <p className="text-[12px] text-muted-foreground">
            The date of this client&apos;s last scheduled mailing. Booking a new one resets the clock on the weekly check.
          </p>
        </div>
        <UrgencyPill card={card} />
      </div>
    </div>
  );
}

function AddToClientDeliveryDialog({
  open,
  onOpenChange,
  members,
  viewer,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  members: ClientDeliveryBoardData["members"];
  viewer: DealsViewer;
  onAdded: () => void;
}) {
  const id = useId();
  const personRef = useRef<HTMLInputElement>(null);
  const [person, setPerson] = useState<ContactChoice | null>(null);
  const [organization, setOrganization] = useState<ContactChoice | null>(null);
  const [ownerId, setOwnerId] = useState(viewer.userId);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ownerItems = Object.fromEntries(members.map((member) => [member.id, shortName(member.name)]));

  /** Closing any way (Cancel, Escape, backdrop) clears the pick, the owner and any error, so a reopen starts clean. */
  function handleOpenChange(next: boolean) {
    if (!next) {
      setPerson(null);
      setOrganization(null);
      setOwnerId(viewer.userId);
      setError(null);
    }
    onOpenChange(next);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!person && !organization) {
      setError("Add a person or an organization.");
      personRef.current?.focus();
      return;
    }
    setSaving(true);
    const result = await addToClientDeliveryRequest({ ownerId, organization: contactBody(organization), person: contactBody(person) });
    setSaving(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    toast("Added to Client Delivery.");
    handleOpenChange(false);
    onAdded();
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-[460px]" initialFocus={personRef}>
        <form onSubmit={submit} className="grid gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>Add to Client Delivery</DialogTitle>
            <DialogDescription className="sr-only">Pick or type a person or an organization, and who owns it.</DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 min-[400px]:grid-cols-2">
            <ContactPicker
              kind="person"
              label="Person"
              placeholder="Sarah K."
              inputRef={personRef}
              value={person}
              onChange={(choice) => {
                setPerson(choice);
                if (choice) setError(null);
              }}
            />
            <ContactPicker
              kind="organization"
              label="Organization"
              placeholder="Practice name"
              value={organization}
              onChange={(choice) => {
                setOrganization(choice);
                if (choice) setError(null);
              }}
            />
          </div>

          <div className="grid gap-1.5">
            <Label id={`${id}-owner`} className="text-xs text-muted-foreground">
              Owner
            </Label>
            <Select
              items={ownerItems}
              value={ownerId}
              disabled={!viewer.isAdmin}
              onValueChange={(next) => typeof next === "string" && setOwnerId(next)}
            >
              <SelectTrigger aria-labelledby={`${id}-owner`} className="w-full pointer-coarse:h-10">
                <SelectValue className="truncate" />
              </SelectTrigger>
              <SelectContent>
                {members.map((member) => (
                  <SelectItem key={member.id} value={member.id} className="pointer-coarse:min-h-10">
                    {shortName(member.name)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {error ? (
            <p role="alert" className="-mt-2 text-[0.8rem] text-destructive">
              {error}
            </p>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => handleOpenChange(false)} className="pointer-coarse:min-h-10">
              Cancel
            </Button>
            <Button type="submit" disabled={saving} className="pointer-coarse:min-h-10">
              Add
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ClientDeliveryView({ data, viewer }: { data: ClientDeliveryBoardData; viewer: DealsViewer }) {
  const router = useRouter();
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const allCards = data.columns.flatMap((column) => column.cards);
  const openCard = allCards.find((card) => card.id === openCardId) ?? null;

  function refresh() {
    router.refresh();
  }

  const summaryLine = `${data.summary.total} client${data.summary.total === 1 ? "" : "s"} in delivery · ${data.summary.overdue} overdue · ${data.summary.flagged} flagged`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <div>
          <h1 className="text-[15px] font-semibold">Client Delivery</h1>
          <p className="text-[12px] text-muted-foreground">{summaryLine}</p>
        </div>
        <Button onClick={() => setAddOpen(true)} size="sm" className="gap-1 pointer-coarse:h-10">
          <Plus className="size-4" />
          Add to Client Delivery
        </Button>
      </div>

      <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto overscroll-x-contain px-4 py-3 max-sm:snap-x max-sm:snap-mandatory sm:flex-row">
        {data.columns.map((column) => (
          <ColumnSection
            key={column.urgency}
            urgency={column.urgency}
            label={column.label}
            cards={column.cards}
            onOpen={(card) => setOpenCardId(card.id)}
          />
        ))}
      </div>

      <Sheet open={openCard !== null} onOpenChange={(next) => !next && setOpenCardId(null)}>
        <SheetContent side="right" showCloseButton={false} className={DEAL_PANEL_SHEET_CLASS}>
          {openCard ? <DeliveryDetailPanel card={openCard} onClose={() => setOpenCardId(null)} onChanged={refresh} /> : null}
        </SheetContent>
      </Sheet>

      <AddToClientDeliveryDialog open={addOpen} onOpenChange={setAddOpen} members={data.members} viewer={viewer} onAdded={refresh} />
    </div>
  );
}
