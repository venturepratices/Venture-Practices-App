// Fields in this body read from `event.raw` keys that only appear once a Meta Ads / Form webhook / Calendar webhook / Pipeline event enricher is wired up. Until then most fields show "Not available"; the layout is the final target.
import { TimelineLink } from "../timeline-link";
import { KV, Panel, Related, na, str, type BodyProps } from "./body-parts";

export function BookingBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const meet = str(r, "meetLink");
  return (
    <div>
      <KV
        rows={[
          { k: "Title", v: na(str(r, "title") ?? event.title) },
          { k: "When", v: na(str(r, "when")) },
          { k: "Calendar", v: na(str(r, "calendar")) },
          { k: "Host", v: na(str(r, "host")) },
          { k: "Attendee", v: na(str(r, "attendee")) },
          { k: "Lead timezone", v: na(str(r, "timezone")) },
          { k: "Meet link", v: meet ? <TimelineLink dest={meet} ext>{meet}</TimelineLink> : "Not available" },
          { k: "Calendly booking", v: <TimelineLink dest="Calendly booking" ext>View booking</TimelineLink> },
          { k: "Reschedules", v: na(str(r, "reschedules") ?? "0") },
        ]}
      />
      <Panel title="Pre-form answer">
        <blockquote className="border-l-2 border-primary/40 pl-3 italic">{na(str(r, "preFormAnswer"))}</blockquote>
      </Panel>
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
