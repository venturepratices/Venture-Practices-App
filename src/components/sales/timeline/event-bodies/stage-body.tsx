// Fields in this body read from `event.raw` keys that only appear once a Meta Ads / Form webhook / Calendar webhook / Pipeline event enricher is wired up. Until then most fields show "Not available"; the layout is the final target.
import { ArrowRight } from "lucide-react";
import { Badge, KV, Related, na, str, when, type BodyProps } from "./body-parts";

export function StageBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  return (
    <div>
      <div className="mb-3 flex items-center gap-2">
        <Badge>{na(str(r, "from"))}</Badge>
        <ArrowRight className="size-4 text-muted-foreground" aria-hidden="true" />
        <Badge>{na(str(r, "to"))}</Badge>
      </div>
      <KV
        rows={[
          { k: "Moved by", v: event.actor.name },
          { k: "When", v: when(event.occurredAt) },
          { k: "Pipeline", v: na(str(r, "pipeline")) },
          { k: "From stage", v: na(str(r, "from")) },
          { k: "To stage", v: na(str(r, "to")) },
          { k: "Time in prev stage", v: na(str(r, "timeInPrevStage")) },
          { k: "Age in new stage", v: na(str(r, "ageInNewStage")) },
          { k: "Reason", v: na(str(r, "reason")) },
          { k: "Auto-assigned", v: na(str(r, "autoAssigned")) },
          { k: "Deal", v: na(str(r, "deal")) },
        ]}
      />
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
