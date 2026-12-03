import { CalendarCheck, CheckCircle2, Eye, FileText, Mail, MessageCircle, MoveRight, Phone, Star, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TimelineEventKind, TimelineEventV2 } from "@/lib/sales/timeline-sources";

export const KIND_ICON: Record<TimelineEventKind, LucideIcon> = {
  ad: Eye, form: FileText, text: MessageCircle, call: Phone, booking: CalendarCheck, email: Mail, stage: MoveRight, note: FileText, task: CheckCircle2,
};

export const KIND_TINT: Record<TimelineEventKind, string> = {
  ad: "bg-purple-50 text-purple-700 dark:bg-purple-900/20 dark:text-purple-300",
  form: "bg-accent text-accent-foreground",
  text: "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300",
  call: "bg-orange-50 text-orange-700 dark:bg-orange-900/20 dark:text-orange-300",
  booking: "bg-accent text-accent-foreground",
  email: "bg-indigo-50 text-indigo-700 dark:bg-indigo-900/20 dark:text-indigo-300",
  note: "bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300",
  stage: "bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300",
  task: "bg-muted text-foreground",
};

// The row is a div with role="button" because it holds the star button, and a button
// cannot nest inside a button.
export function EventRow({ event, pinned, onOpen, onTogglePin }: { event: TimelineEventV2; pinned: boolean; onOpen: () => void; onTogglePin: () => void }) {
  const Icon = KIND_ICON[event.kind];
  const time = new Date(event.occurredAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div
      role="button"
      tabIndex={0}
      data-event-id={event.id}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onOpen();
        }
      }}
      className="grid w-full cursor-pointer grid-cols-[52px_32px_1fr_28px] items-center gap-2.5 border-b px-2 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 md:grid-cols-[56px_36px_1fr_auto_auto]"
    >
      <span className="text-right text-xs tabular-nums text-muted-foreground">{time}</span>
      <span className={cn("flex size-8 items-center justify-center rounded-md md:size-9", KIND_TINT[event.kind])}>
        <Icon className="size-4" aria-hidden="true" />
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold">{event.title}</span>
        {event.preview && <span className="line-clamp-1 text-xs text-muted-foreground">{event.preview}</span>}
      </span>
      {event.direction ? (
        <span className="hidden rounded-full bg-muted px-2 py-0.5 text-[10px] font-bold uppercase text-muted-foreground md:inline">{event.direction === "in" ? "IN" : "OUT"}</span>
      ) : (
        <span className="hidden md:inline" />
      )}
      <button
        type="button"
        aria-label={pinned ? "Unpin this moment" : "Pin this moment"}
        aria-pressed={pinned}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin();
        }}
        className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-muted"
      >
        <Star className={cn("size-4", pinned && "fill-secondary-accent text-secondary-accent")} aria-hidden="true" />
      </button>
    </div>
  );
}
