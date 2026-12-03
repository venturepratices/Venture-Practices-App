// Reads the real audit-row shape produced by auditEvents: raw = { action, entityType, before, after }.
// Stage-move audit rows store the new stage name at `after.stageName`; the previous stage is on `before.stageName`.
// Richer fields (pipeline name, time-in-stage) land in a later PR once the stage-move enricher writes them.
import type { ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { Badge, KV, Related, na, when, type BodyProps } from "./body-parts";

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}
function pickString(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

export function StageBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const before = rec(r.before);
  const after = rec(r.after);
  const fromStage = pickString(before.stageName);
  const toStage = pickString(after.stageName);
  const action = pickString(r.action);
  const reason = pickString(after.lostReason) ?? pickString(after.lostComment);
  const rows: Array<{ k: string; v: ReactNode }> = [
    { k: "Moved by", v: event.actor.name },
    { k: "When", v: when(event.occurredAt) },
    { k: "Action", v: na(action) },
    { k: "From stage", v: na(fromStage) },
    { k: "To stage", v: na(toStage) },
  ];
  if (reason) rows.push({ k: "Reason", v: reason });
  return (
    <div>
      <div className="mb-3 flex items-center gap-2">
        <Badge>{na(fromStage)}</Badge>
        <ArrowRight className="size-4 text-muted-foreground" aria-hidden="true" />
        <Badge>{na(toStage)}</Badge>
      </div>
      <KV rows={rows} />
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
