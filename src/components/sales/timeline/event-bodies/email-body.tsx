import { Badge, KV, Panel, Related, na, str, type BodyProps } from "./body-parts";

export function EmailBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  // Opens, clicks, attachments, thread and reply links are future-source stubs (the sources do not carry them yet).
  const opened = str(r, "opens");
  const clicks = str(r, "clicks");
  const attachments = Array.isArray(r.attachments) ? r.attachments.filter((a): a is string => typeof a === "string") : [];
  return (
    <div>
      <KV
        rows={[
          { k: "Subject", v: na(str(r, "subject") ?? event.title) },
          { k: "From", v: str(r, "fromName") ?? str(r, "fromEmail") ?? event.actor.name },
          { k: "To", v: na(str(r, "to")) }, // placeholder: sources do not carry `to` yet
          {
            k: "Status",
            v: (
              <span className="flex flex-wrap gap-1.5">
                <Badge>{na(str(r, "status"))}</Badge>
                {opened && <Badge>Opened {opened}x</Badge>}
                {clicks && <Badge>{clicks} link clicks</Badge>}
              </span>
            ),
          },
          { k: "Thread", v: "Linked in a later PR" },
          { k: "Gmail message ID", v: na(str(r, "messageId")) },
          { k: "In reply to", v: "Linked in a later PR" },
        ]}
      />
      <Panel title="Body preview"><div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{na(str(r, "body"))}</div></Panel>
      {event.direction === "out" && attachments.length > 0 && (
        <Panel title="Attachments">
          <ul className="space-y-1">{attachments.map((a) => <li key={a}>{a}</li>)}</ul>
        </Panel>
      )}
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
