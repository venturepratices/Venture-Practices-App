import { sendActivity } from "./activity";
import { sendDeal } from "./deal";
import { sendLead } from "./lead";
import { sendNote } from "./note";
import { sendOrganization } from "./organization";
import { sendPerson } from "./person";
import type { Sender } from "./shared";

export type { Sender, SyncContext } from "./shared";

const BY_PREFIX: Record<string, Sender> = {
  deal: sendDeal,
  lead: sendLead,
  person: sendPerson,
  organization: sendOrganization,
  activity: sendActivity,
  note: sendNote,
};

/** The sender for an outbox kind such as "deal.stage_changed", or null for a kind we do not know. */
export function senderFor(kind: string): Sender | null {
  return BY_PREFIX[kind.split(".")[0]] ?? null;
}
