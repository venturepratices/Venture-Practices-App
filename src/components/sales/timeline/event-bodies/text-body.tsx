import { TimelineLink } from "../timeline-link";
import { Badge, KV, Related, na, str, type BodyProps } from "./body-parts";

export function TextBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const inbound = event.direction === "in";
  const workflow = str(r, "workflow");
  const sentBy = str(r, "sentBy");
  const rows = [
    { k: "Channel", v: na(str(r, "channel") ?? "SMS") },
    { k: "From", v: na(str(r, "from")) },
    { k: "To", v: na(str(r, "to")) },
    { k: "Status", v: <Badge>{na(str(r, "status"))}</Badge> },
    { k: "Segments", v: na(str(r, "segments")) },
    ...(workflow ? [{ k: "Workflow", v: workflow }] : []),
    ...(sentBy ? [{ k: "Sent by", v: sentBy }] : []),
    { k: "HL message ID", v: na(str(r, "messageId")) },
    { k: "Full thread", v: <TimelineLink dest="Conversation thread" ext>Open thread</TimelineLink> },
  ];
  return (
    <div>
      <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-muted-foreground">{inbound ? event.actor.name : "Sent"}</div>
      <div className={`mb-3 whitespace-pre-wrap rounded-xl px-3 py-2 text-sm ${inbound ? "bg-accent text-accent-foreground" : "bg-primary/15"}`}>
        {na(str(r, "body"))}
      </div>
      <KV rows={rows} />
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
