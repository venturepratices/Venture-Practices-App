import { TimelineLink } from "../timeline-link";
import { KV, Related, na, str, type BodyProps } from "./body-parts";

export function TextBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const inbound = event.direction === "in";
  // Workflow/segments fields are future HighLevel data
  const rows = [
    { k: "Channel", v: na(str(r, "channel") ?? "SMS") },
    { k: "Direction", v: inbound ? "Inbound" : event.direction === "out" ? "Outbound" : "Not available" },
    { k: "Sender", v: event.direction === "out" ? event.actor.name : "Lead" },
    { k: "HL message ID", v: na(str(r, "messageId")) },
    { k: "Full thread", v: <TimelineLink dest="Conversation thread" ext>Open thread</TimelineLink> },
  ];
  return (
    <div>
      <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">{inbound ? event.actor.name : "Sent"}</div>
      <div className={`mb-3 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl px-3 py-2 text-sm ${inbound ? "bg-accent text-accent-foreground" : "bg-primary/15"}`}>
        {na(str(r, "body"))}
      </div>
      <KV rows={rows} />
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
