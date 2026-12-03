// Fields in this body read from `event.raw` keys that only appear once a Meta Ads / Form webhook / Calendar webhook / Pipeline event enricher is wired up. Until then most fields show "Not available"; the layout is the final target.
import { KV, Panel, Related, na, str, when, type BodyProps } from "./body-parts";

export function FormBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const resp = r.responses && typeof r.responses === "object" && !Array.isArray(r.responses) ? (r.responses as Record<string, unknown>) : {};
  return (
    <div>
      <KV
        rows={[
          { k: "Form", v: na(str(r, "form")) },
          { k: "Landing page", v: na(str(r, "landingPage")) },
          { k: "Submitted at", v: when(event.occurredAt) },
          { k: "HL contact ID", v: na(str(r, "contactId")) },
          { k: "IP", v: na(str(r, "ip")) },
        ]}
      />
      <Panel title="Form responses">
        <KV
          rows={[
            { k: "Full name", v: na(str(resp, "fullName")) },
            { k: "Email", v: na(str(resp, "email")) },
            { k: "Phone", v: na(str(resp, "phone")) },
            { k: "Practice", v: na(str(resp, "practice")) },
            { k: "City", v: na(str(resp, "city")) },
            { k: "Monthly ad spend", v: na(str(resp, "monthlyAdSpend")) },
            { k: "Message", v: <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{na(str(resp, "message"))}</span> },
          ]}
        />
      </Panel>
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
