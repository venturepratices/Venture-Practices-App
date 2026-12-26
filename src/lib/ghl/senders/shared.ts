import type { GhlSyncOutbox } from "@/generated/prisma/client";
import type { prisma } from "@/lib/prisma";

import { GhlApiError, type GhlClient, type SendResult } from "../client";
import type { SyncConfig } from "../config";

export type { SendResult };

export type SyncContext = {
  client: GhlClient;
  config: SyncConfig;
  prisma: typeof prisma;
};

export type Sender = (row: GhlSyncOutbox, ctx: SyncContext) => Promise<SendResult>;

// HighLevel's docs name the custom field value key `fieldValue`; some pages say `field_value`. UNCERTAIN: verify live, flip here.
export const CUSTOM_FIELD_VALUE_KEY = "fieldValue";

export const ok = (response: unknown = null): SendResult => ({ ok: true, response });
/** Nothing to send, and that is fine. The drain stores these rows as `skipped`. */
export const skip = (reason: string): SendResult => ({ ok: true, response: { skipped: reason } });
export const fail = (error: string, retryable = false, status?: number): SendResult => ({
  ok: false,
  retryable,
  error,
  ...(status === undefined ? {} : { status }),
});

/** Runs a sender body and turns a HighLevel error into a SendResult. Anything else propagates to the drain. */
export async function guard(run: () => Promise<SendResult>): Promise<SendResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GhlApiError) return fail(error.message, error.retryable, error.status);
    throw error;
  }
}

type Json = Record<string, unknown>;

/** A value from the outbox row's before/after snapshot. */
export function snapshot(row: GhlSyncOutbox, side: "before" | "after", key: string): unknown {
  const payload = row.payload as { before?: Json | null; after?: Json | null } | null;
  return payload?.[side]?.[key];
}

export function snapshotString(row: GhlSyncOutbox, key: string): string | null {
  const value = snapshot(row, "after", key) ?? snapshot(row, "before", key);
  return typeof value === "string" && value ? value : null;
}

/** The id of a created HighLevel record, from either `{ [key]: { id } }` or `{ id }`. */
export function idOf(response: unknown, key: string): string | null {
  const record = response as Record<string, unknown> | null | undefined;
  const nested = record?.[key] as { id?: unknown } | null | undefined;
  const id = nested?.id ?? record?.id;
  return typeof id === "string" && id ? id : null;
}

/** An id a previous attempt of this same row already got back from HighLevel. */
export function priorId(row: GhlSyncOutbox, key: string): string | null {
  return idOf(row.ghlResponse, key);
}

/** Saves a create response on the row at once, so a retry after a failed local write PUTs instead of creating twice. */
export async function rememberCreate(ctx: SyncContext, row: GhlSyncOutbox, response: unknown): Promise<void> {
  await ctx.prisma.ghlSyncOutbox
    .update({ where: { id: row.id }, data: { ghlResponse: response as never } })
    .catch(() => undefined);
}

/** Why nothing on a delivery card is sent. */
export const DELIVERY_NOT_MIRRORED = "Delivery pipelines are not mirrored to HighLevel";

/**
 * True when HighLevel may already hold the note or task this row is about to create: the row was tried before
 * (HighLevel can save it and still time out on us), or it is a later change to something whose own create never
 * reported back. The caller then looks on the contact before posting, so a slow answer never makes a second copy.
 */
export function mayAlreadyExist(row: GhlSyncOutbox): boolean {
  return row.lastAttemptAt !== null || row.attempts > 0 || !row.kind.endsWith("_added");
}

/** The notes or tasks on a contact. An answer that is not a list stops the row: sending blind could make a duplicate. */
export async function listOnContact(ctx: SyncContext, path: string, key: "notes" | "tasks"): Promise<Json[]> {
  const response = await ctx.client.get(path);
  const list = (response as Json | null)?.[key];
  if (!Array.isArray(list)) {
    throw new GhlApiError(0, `HighLevel did not list the contact's ${key}, so nothing was sent (it could be a duplicate)`, true);
  }
  return list as Json[];
}

/** Text as compared between the app and HighLevel, which may hand it back with its own tags and spacing. */
export function sameText(a: unknown, b: unknown): boolean {
  const plain = (value: unknown) =>
    typeof value === "string" ? value.replace(/<[^>]*>|&nbsp;|\s/g, "").replace(/&amp;/g, "&") : "";
  return plain(a) !== "" && plain(a) === plain(b);
}

export function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

export function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/);
  const firstName = parts.shift() ?? "";
  return { firstName, lastName: parts.join(" ") };
}

export function customFieldEntry(config: SyncConfig, fieldKey: string, value: string | null) {
  const mapped = config.customFieldMap[fieldKey]?.ghlCustomFieldId;
  if (!mapped) return null;
  // Clearing sends an empty string. UNCERTAIN whether HighLevel wants null here; verify live.
  return { id: mapped, [CUSTOM_FIELD_VALUE_KEY]: value ?? "" };
}

/** Queues a create for the entity this row depends on, unless one is already waiting. */
export async function enqueuePrecursor(
  ctx: SyncContext,
  waiting: GhlSyncOutbox,
  kind: string,
  entityType: string,
  entityId: string,
): Promise<void> {
  const open = await ctx.prisma.ghlSyncOutbox.findFirst({
    where: { kind, entityId, status: { in: ["pending", "in_flight"] } },
    select: { id: true },
  });
  if (open) return;
  try {
    await ctx.prisma.ghlSyncOutbox.create({
      data: {
        kind,
        entityType,
        entityId,
        payload: { before: null, after: null, precursorOf: waiting.id },
        idempotencyKey: `${kind}:${entityId}:precursor:${waiting.id}`,
      },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
}

export type ContactRef = { contactId: string } | { early: SendResult };

const AWAITING_CONTACT = "awaiting contact create";
const NO_CONTACT = "no HighLevel contact to attach this to";

export async function contactForPerson(ctx: SyncContext, row: GhlSyncOutbox, personId: string): Promise<ContactRef> {
  const person = await ctx.prisma.salesPerson.findUnique({
    where: { id: personId },
    select: { ghlContactId: true, email: true, phone: true },
  });
  if (!person) return { early: skip("person no longer exists") };
  if (person.ghlContactId) return { contactId: person.ghlContactId };
  if (!person.email && !person.phone) return { early: skip(NO_CONTACT) };
  await enqueuePrecursor(ctx, row, "person.created", "SalesPerson", personId);
  return { early: fail(AWAITING_CONTACT, true) };
}

export async function contactForLead(ctx: SyncContext, row: GhlSyncOutbox, leadId: string): Promise<ContactRef> {
  const lead = await ctx.prisma.salesLead.findUnique({
    where: { id: leadId },
    select: { ghlContactId: true, personId: true, person: { select: { ghlContactId: true } } },
  });
  if (!lead) return { early: skip("lead no longer exists") };
  const known = lead.ghlContactId ?? lead.person?.ghlContactId;
  if (known) return { contactId: known };
  if (!lead.personId) return { early: skip(NO_CONTACT) };
  return contactForPerson(ctx, row, lead.personId);
}

/** `fresh` ignores the contact stored on the deal, for when the deal's person just changed. */
export async function contactForDeal(
  ctx: SyncContext,
  row: GhlSyncOutbox,
  dealId: string,
  options: { fresh?: boolean } = {},
): Promise<ContactRef> {
  const deal = await ctx.prisma.salesDeal.findUnique({
    where: { id: dealId },
    select: {
      ghlContactId: true,
      personId: true,
      person: { select: { ghlContactId: true } },
      convertedFromLead: { select: { ghlContactId: true } },
    },
  });
  if (!deal) return { early: skip("deal no longer exists") };
  const known =
    (options.fresh ? null : deal.ghlContactId) ?? deal.person?.ghlContactId ?? deal.convertedFromLead?.ghlContactId;
  if (known) return { contactId: known };
  if (!deal.personId) return { early: skip(NO_CONTACT) };
  return contactForPerson(ctx, row, deal.personId);
}

export const GHL_PATHS = {
  contact: (id: string) => `/contacts/${encodeURIComponent(id)}`,
  contactTags: (id: string) => `/contacts/${encodeURIComponent(id)}/tags`,
  contactNotes: (id: string) => `/contacts/${encodeURIComponent(id)}/notes`,
  contactNote: (id: string, noteId: string) => `/contacts/${encodeURIComponent(id)}/notes/${encodeURIComponent(noteId)}`,
  contactTasks: (id: string) => `/contacts/${encodeURIComponent(id)}/tasks`,
  contactTask: (id: string, taskId: string) => `/contacts/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}`,
  opportunity: (id: string) => `/opportunities/${encodeURIComponent(id)}`,
  opportunityStatus: (id: string) => `/opportunities/${encodeURIComponent(id)}/status`,
};
