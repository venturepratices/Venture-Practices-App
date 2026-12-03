import { Play } from "lucide-react";
import { TimelineLink } from "../timeline-link";
import { Badge, KV, Panel, Related, na, str, type BodyProps } from "./body-parts";

export function CallBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const voicemail = (str(r, "status") ?? "").toLowerCase() === "voicemail";
  const meet = str(r, "meetLink");
  return (
    <div>
      <KV
        rows={[
          { k: "Direction", v: event.direction === "in" ? "Inbound" : event.direction === "out" ? "Outbound" : "Not available" },
          { k: "Rep", v: event.actor.name },
          // Duration is omitted: the sources do not carry it yet.
          { k: "Outcome", v: <Badge>{str(r, "status") ?? "Logged"}</Badge> },
          { k: "Number", v: na(str(r, "trackingNumber")) },
          { k: "Meet link", v: meet ? <TimelineLink dest={meet} ext>{meet}</TimelineLink> : "Not available" },
          { k: "HL call ID", v: na(str(r, "callId")) },
        ]}
      />
      {/* Recording and AI summary require per-message HL access we don't have yet */}
      {!voicemail && (
        <>
          <Panel title="Recording">
            <div className="flex items-center gap-3">
              <span className="flex size-8 items-center justify-center rounded-full bg-primary text-primary-foreground"><Play className="size-4" aria-hidden="true" /></span>
              <div className="h-1.5 flex-1 rounded-full bg-muted"><div className="h-full w-1/3 rounded-full bg-primary" /></div>
              <span className="text-xs tabular-nums text-muted-foreground"></span>
            </div>
          </Panel>
          <Panel title="AI summary"><p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{na(str(r, "summary"))}</p></Panel>
        </>
      )}
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
