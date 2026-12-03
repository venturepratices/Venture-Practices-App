"use client";

import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-types";
import { KIND_ICON, KIND_TINT } from "@/components/sales/timeline/event-row";
import { AdBody } from "./event-bodies/ad-body";
import { BookingBody } from "./event-bodies/booking-body";
import { CallBody } from "./event-bodies/call-body";
import { EmailBody } from "./event-bodies/email-body";
import { FormBody } from "./event-bodies/form-body";
import { NoteBody } from "./event-bodies/note-body";
import { StageBody } from "./event-bodies/stage-body";
import { TaskBody } from "./event-bodies/task-body";
import { TextBody } from "./event-bodies/text-body";
import type { BodyProps } from "./event-bodies/body-parts";

export { KV } from "./event-bodies/body-parts";

const BODIES: Record<TimelineEventKind, (p: BodyProps) => ReactNode> = {
  ad: AdBody, form: FormBody, text: TextBody, call: CallBody, booking: BookingBody, email: EmailBody, stage: StageBody, note: NoteBody, task: TaskBody,
};

export function EventModal({ event, onClose, onJump }: { event: TimelineEventV2 | null; onClose: () => void; onJump: (eventId: string) => void }) {
  if (event === null) return null;
  const Icon = KIND_ICON[event.kind];
  const Body = BODIES[event.kind];
  const d = new Date(event.occurredAt);
  const stamp = Number.isNaN(d.getTime())
    ? ""
    : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="w-[calc(100vw-2rem)] max-w-[480px] p-0">
        <div className="flex items-center gap-3 border-b p-4 pr-12">
          <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-md", KIND_TINT[event.kind])}>
            <Icon className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <DialogTitle className="truncate font-bold">{event.title}</DialogTitle>
            <DialogDescription className="text-xs">{[stamp, event.actor.name].filter(Boolean).join(" | ")}</DialogDescription>
          </div>
        </div>
        <div className="max-h-[70vh] overflow-y-auto p-4">
          <Body event={event} onJump={onJump} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
