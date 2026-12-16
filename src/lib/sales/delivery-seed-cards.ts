// The go-live Client Delivery cards (Robert's build brief, item 11). Pure data
// and plain decisions only: no database, so a test can read it. The script that
// writes these (scripts/seed-delivery-cards.ts) is run by DJ against the real
// database, dry-run first.

/** The Sales member who owns every seeded card. */
export const SEED_OWNER_EMAIL = "rortiz@venturepractices.com";

/** The Client Delivery stage keys the seed uses (seed-data.ts). */
export type SeedStageKey = "agreement-signed" | "creative-and-approvals" | "reporting";

export type DeliveryCardSeed = {
  /** "<Practice> — Mailing 0N" (em dash), also the idempotency key. */
  title: string;
  organizationName: string;
  /** In-Home Week as YYYY-MM-DD, or null when the card has no date yet. */
  inHomeWeek: string | null;
  stageKey: SeedStageKey;
  mailingNumber: number;
  /** YYYY-MM-DD: when the art is due. Kept as an open "Art due" task on the card. */
  artDue?: string;
  /** YYYY-MM-DD: when to look at this practice again. Kept as an open "Revisit" task. */
  revisitAt?: string;
};

const mailingTitle = (organizationName: string, mailingNumber: number) =>
  `${organizationName} — Mailing ${String(mailingNumber).padStart(2, "0")}`;

type Spec = Omit<DeliveryCardSeed, "title">;
const card = (spec: Spec): DeliveryCardSeed => ({ title: mailingTitle(spec.organizationName, spec.mailingNumber), ...spec });

/**
 * The cards, in the order they are made.
 *   - Piedmont: In-Home Jan 10 2027, inside 60 days of go-live, so the next-plan
 *     task exists on day one. Reporting, as in the mockup's sample.
 *   - Kings Mountain: In-Home May 25 2027. Creative and Approvals, as in the mockup.
 *   - Lumos Dental Studio: three mailings. The first starts at Agreement Signed
 *     (the mockup's sample) with art due Dec 30 2026; a later mailing enters at
 *     Creative and Approvals.
 *   - Landmark: no In-Home date, a revisit on Jan 26 2027 and no trigger. The
 *     mockup does not place it; Reporting, since a revisit follows a mailing
 *     that has already run (chosen, not given).
 */
export function buildDeliveryCards(): DeliveryCardSeed[] {
  return [
    card({ organizationName: "Piedmont", mailingNumber: 1, inHomeWeek: "2027-01-10", stageKey: "reporting" }),
    card({ organizationName: "Kings Mountain", mailingNumber: 1, inHomeWeek: "2027-05-25", stageKey: "creative-and-approvals" }),
    card({ organizationName: "Lumos Dental Studio", mailingNumber: 1, inHomeWeek: "2027-02-07", stageKey: "agreement-signed", artDue: "2026-12-30" }),
    card({ organizationName: "Lumos Dental Studio", mailingNumber: 2, inHomeWeek: "2027-03-21", stageKey: "creative-and-approvals" }),
    card({ organizationName: "Lumos Dental Studio", mailingNumber: 3, inHomeWeek: "2027-04-25", stageKey: "creative-and-approvals" }),
    card({ organizationName: "Landmark", mailingNumber: 1, inHomeWeek: null, stageKey: "reporting", revisitAt: "2027-01-26" }),
  ];
}

export type PlannedCard = { card: DeliveryCardSeed; action: "create" | "skip" };

/**
 * What a run would do, given the titles of the open (not archived) Client
 * Delivery cards that already exist: a card whose title is there is skipped,
 * so a second run creates nothing. Titles match exactly.
 */
export function planCards(existingTitles: string[]): PlannedCard[] {
  const existing = new Set(existingTitles);
  return buildDeliveryCards().map((seed) => ({ card: seed, action: existing.has(seed.title) ? "skip" : "create" }));
}

export type OwnerCandidate = { id: string; email: string; isAdmin: boolean };
export type OwnerChoice<T extends OwnerCandidate> = { member: T | null; fallback: boolean; note: string };

/**
 * The owner of the seeded cards. `salesMembers` are the people who can own
 * deals (admins and anyone with the Sales switch), in a stable order. The
 * member whose email is SEED_OWNER_EMAIL (any case) when there is one; else
 * the first admin, with a note saying so; else nobody (the caller must stop).
 */
export function chooseOwner<T extends OwnerCandidate>(salesMembers: T[]): OwnerChoice<T> {
  const wanted = salesMembers.find((member) => member.email.trim().toLowerCase() === SEED_OWNER_EMAIL);
  if (wanted) return { member: wanted, fallback: false, note: `Owner: ${SEED_OWNER_EMAIL}` };
  const admin = salesMembers.find((member) => member.isAdmin) ?? null;
  const missing = `No Sales member has the email ${SEED_OWNER_EMAIL} (not found, or no Sales access).`;
  return admin
    ? { member: admin, fallback: true, note: `${missing} Falling back to the first admin: ${admin.email}.` }
    : { member: null, fallback: true, note: `${missing} There is no admin Sales member to fall back to.` };
}
