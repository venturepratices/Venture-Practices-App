// Fields in this body read from `event.raw` keys that only appear once a Meta Ads / Form webhook / Calendar webhook / Pipeline event enricher is wired up. Until then most fields show "Not available"; the layout is the final target.
import { Badge, KV, Panel, Related, na, str, type BodyProps } from "./body-parts";

export function TaskBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  return (
    <div>
      <KV
        rows={[
          { k: "Task", v: na(str(r, "task") ?? event.title) },
          { k: "Assignee", v: na(str(r, "assignee")) },
          { k: "Due", v: na(str(r, "due")) },
          { k: "Priority", v: <Badge>{na(str(r, "priority"))}</Badge> },
          { k: "Created by", v: na(str(r, "createdBy") ?? event.actor.name) },
          { k: "Status", v: na(str(r, "status")) },
          { k: "Related deal", v: na(str(r, "deal")) },
          { k: "Related lead", v: na(str(r, "lead")) },
        ]}
      />
      <Panel title="Notes"><div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{na(str(r, "notes"))}</div></Panel>
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
