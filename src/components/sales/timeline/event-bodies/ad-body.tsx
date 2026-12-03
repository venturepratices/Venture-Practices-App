// Fields in this body read from `event.raw` keys that only appear once a Meta Ads / Form webhook / Calendar webhook / Pipeline event enricher is wired up. Until then most fields show "Not available"; the layout is the final target.
import { TimelineLink } from "../timeline-link";
import { Badge, KV, Panel, Related, na, str, type BodyProps } from "./body-parts";

export function AdBody({ event, onJump }: BodyProps) {
  const r = event.raw;
  const isClick = str(r, "subtype") === "adclick";
  const link = (key: string, dest: string) => {
    const v = str(r, key);
    return v ? <TimelineLink dest={dest}>{v}</TimelineLink> : "Not available";
  };
  const rows = isClick
    ? [
        { k: "Campaign", v: link("campaign", "Meta campaign") },
        { k: "Ad set", v: link("adSet", "Meta ad set") },
        { k: "Landing page", v: link("landingPage", str(r, "landingPage") ?? "Landing page") },
        { k: "Referrer", v: na(str(r, "referrer")) },
        { k: "UTM source", v: na(str(r, "utmSource")) },
        { k: "UTM medium", v: na(str(r, "utmMedium")) },
        { k: "UTM campaign", v: na(str(r, "utmCampaign")) },
        { k: "UTM content", v: na(str(r, "utmContent")) },
        { k: "Device", v: na(str(r, "device")) },
        { k: "Time on page", v: na(str(r, "timeOnPage")) },
        { k: "Meta event ID", v: na(str(r, "metaEventId")) },
      ]
    : [
        { k: "Campaign", v: link("campaign", "Meta campaign") },
        { k: "Ad set", v: link("adSet", "Meta ad set") },
        { k: "Audience", v: na(str(r, "audience")) },
        { k: "Creative", v: link("creative", "Ad creative") },
        { k: "Impression cost", v: na(str(r, "impressionCost")) },
        { k: "Device", v: na(str(r, "device")) },
        { k: "Meta event ID", v: na(str(r, "metaEventId")) },
      ];
  return (
    <div>
      <div className="mb-2"><Badge>{isClick ? "Ad click" : "Ad view"}</Badge></div>
      <KV rows={rows} />
      {!isClick && (
        <Panel title="Ad creative">
          <div className="flex gap-3">
            <div className="flex size-16 shrink-0 items-center justify-center rounded-md bg-purple-50 text-xs text-purple-700 dark:bg-purple-900/20 dark:text-purple-300">Image</div>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{na(str(r, "adCopy"))}</p>
          </div>
        </Panel>
      )}
      <Related raw={r} onJump={onJump} />
    </div>
  );
}
