import { z } from "zod";

import { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";
import type { SalesRequestMeta } from "@/lib/sales/audit";
import { DEAL_LINK_LABEL_MAX, DEAL_LINK_URL_MAX, DEAL_LINKS_MAX } from "@/lib/sales/constants";
import { findDealForEdit } from "@/lib/sales/deal-access";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import type { PanelLink } from "@/lib/sales/deal-panel";
import { fail, type SalesFail } from "@/lib/sales/http";

// Pinned document links on a deal card: a Drive client folder, buyer notes, a
// deck, a talk track, an analysis, the signed agreement. Only the address is
// kept, never the file. Only the deal owner or an admin may pin or remove one
// (the same edit right as everything else on the deal). A link opens in
// someone's browser from the panel, so only a plain https address is accepted:
// `javascript:`, `data:`, `http:`, `file:`, a relative path and an address with
// a user name or password in it are all refused. The route checks this with the
// schema below and addDealLink checks it again, so no caller can skip it.

type Meta = Partial<SalesRequestMeta>;
type LinkDb = Pick<typeof prisma, "$transaction">;

export const LINK_NOT_FOUND = "Link not found.";
const LABEL_MESSAGE = `Enter a label (up to ${DEAL_LINK_LABEL_MAX} characters).`;
const URL_MESSAGE = "Enter a link that starts with https://";
const URL_TOO_LONG = `That link is too long (over ${DEAL_LINK_URL_MAX} characters).`;
const URL_HAS_SPACE = "A link can't have spaces in it.";
const DEAL_FULL = `A deal can have up to ${DEAL_LINKS_MAX} links. Remove one first.`;

// --- Input ---

/** Any space or control character inside the address: a real link has none, and one can hide a scheme from a naive check. */
const UNSAFE_CHARS = /[\u0000-\u0020\u007f-\u009f]/;

/** What is wrong with an address, in plain words, or null when it is a plain https address with a host and no user name or password. */
export function linkUrlProblem(value: string): string | null {
  if (value.length > DEAL_LINK_URL_MAX) return URL_TOO_LONG;
  if (UNSAFE_CHARS.test(value)) return URL_HAS_SPACE;
  // Written out, not left to the parser: `https:evil.com` and `https:/evil.com` parse as https but a browser
  // reads them as relative links on our own site.
  if (!/^https:\/\//i.test(value)) return URL_MESSAGE;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return URL_MESSAGE;
  }
  const plain = parsed.protocol === "https:" && parsed.hostname !== "" && parsed.username === "" && parsed.password === "";
  return plain ? null : URL_MESSAGE;
}

/** True only for a plain https address with a host and no user name or password. */
export function isSafeLinkUrl(value: string): boolean {
  return linkUrlProblem(value) === null;
}

export const dealLinkSchema = z.strictObject({
  label: z
    .string({ error: LABEL_MESSAGE })
    .trim()
    .min(1, { error: LABEL_MESSAGE })
    .max(DEAL_LINK_LABEL_MAX, { error: LABEL_MESSAGE }),
  url: z
    .string({ error: URL_MESSAGE })
    .trim()
    .superRefine((value, ctx) => {
      const problem = linkUrlProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
});

export type DealLinkInput = z.infer<typeof dealLinkSchema>;

// --- Add ---

type AddLinkResult = { ok: true; link: PanelLink } | SalesFail;

/** Pins a link on a deal (owner or admin). The deal may carry at most 20. Writes `link_added`. */
export async function addDealLink(
  actor: SalesActor,
  dealId: string,
  input: DealLinkInput,
  meta: Meta,
  db: LinkDb = prisma,
): Promise<AddLinkResult> {
  const parsed = dealLinkSchema.safeParse(input);
  if (!parsed.success) return fail(400, parsed.error.issues[0]?.message || URL_MESSAGE);
  const { label, url } = parsed.data;

  return db.$transaction(async (tx): Promise<AddLinkResult> => {
    const found = await findDealForEdit(tx, actor, dealId, { id: true, ownerId: true });
    if (!found.ok) return found;

    const count = await tx.salesDealLink.count({ where: { dealId } });
    if (count >= DEAL_LINKS_MAX) return fail(400, DEAL_FULL);

    const link = await tx.salesDealLink.create({
      data: { dealId, label, url, createdBy: actor.userId },
      select: { id: true, label: true, url: true },
    });
    await recordDealAudit(tx, actor, dealId, { action: "link_added", after: { linkId: link.id, label: link.label, url: link.url } }, meta);
    return { ok: true, link };
  });
}

// --- Remove ---

type RemoveLinkResult = { ok: true } | SalesFail;

/** Removes a link from a deal (owner or admin). The row is deleted; `link_removed` keeps what it was. */
export async function removeDealLink(
  actor: SalesActor,
  dealId: string,
  linkId: string,
  meta: Meta,
  db: LinkDb = prisma,
): Promise<RemoveLinkResult> {
  return db.$transaction(async (tx): Promise<RemoveLinkResult> => {
    const found = await findDealForEdit(tx, actor, dealId, { id: true, ownerId: true });
    if (!found.ok) return found;

    // Found through this deal only, so a link id from another deal is "not found".
    const link = await tx.salesDealLink.findFirst({ where: { id: linkId, dealId }, select: { id: true, label: true, url: true } });
    if (!link) return fail(404, LINK_NOT_FOUND);

    await tx.salesDealLink.deleteMany({ where: { id: link.id, dealId } });
    await recordDealAudit(tx, actor, dealId, { action: "link_removed", before: { linkId: link.id, label: link.label, url: link.url } }, meta);
    return { ok: true };
  });
}
