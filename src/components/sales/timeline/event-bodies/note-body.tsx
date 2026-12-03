import { KV, Related, na, str, when, type BodyProps } from "./body-parts";

export function NoteBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  return (
    <div>
      <KV
        rows={[
          { k: "Author", v: event.actor.name },
          { k: "Written at", v: when(event.occurredAt) },
          { k: "Visible to", v: na(str(r, "visibleTo") ?? "Team") },
          { k: "Context", v: na(str(r, "context")) },
          { k: "Mentions", v: na(str(r, "mentions")) },
        ]}
      />
      <div className="mt-3 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg bg-amber-50 p-3 text-[13.5px] leading-[1.55] text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
        {na(str(r, "body") ?? (event.preview || null))}
      </div>
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
