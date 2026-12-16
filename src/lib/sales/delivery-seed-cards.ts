// The go-live Client Delivery cards (Robert's build brief, item 11). Pure data
// and plain decisions only: no database, so a test can read it. The script that
// writes these (scripts/seed-delivery-cards.ts) is run by DJ against the real
// database, dry-run first.

import { IN_HOME_WEEK_FIELD_KEY } from "@/lib/sales/constants";
import { nameKey } from "@/lib/sales/contact-keys";
import { DELIVERY_GATE_FIELD_KEYS } from "@/lib/sales/rules";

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

/** Each card's transaction waits up to 20 seconds, not Prisma's default 5: it makes an organization, a card, a value and tasks, each with a history row. */
export const SEED_TRANSACTION_OPTIONS = { timeout: 20_000 } as const;

/**
 * One fixed lock name every card's transaction takes first, so two runs at the
 * same moment take turns: the second then finds the first's card in its re-check.
 */
export const SEED_LOCK_NAME = "seed-delivery-cards";

/** Printed before applying: the check that follows is not limited to the seeded cards. */
export const CHECK_IS_APP_WIDE_NOTE =
  "Note: the daily check that runs after the cards are saved looks at every open Client Delivery card in the app, not only these.";

/** Printed when the check throws after the cards were written. */
export const CHECK_FAILED_NOTE = "The cards are saved. The daily check will catch up.";

/** Client Delivery stages at or after Production (seed-data.ts order): a card there has passed the gate. */
const PAST_GATE_STAGE_KEYS: ReadonlySet<string> = new Set(["production", "first-mailing-live", "reporting"]);

/**
 * The deal fields every run needs set up (by scripts/seed-sales.ts): the two
 * gate flags the seed writes, and Product, which Create delivery card copies.
 */
export const SEED_REQUIRED_FIELD_KEYS = [...DELIVERY_GATE_FIELD_KEYS, "product"] as const;

/**
 * The gate flags a seeded card starts with. A card placed at or after
 * Production (Piedmont and Landmark, at Reporting) belongs to an existing, paid
 * client: its agreement is signed and its payment processed, so both flags say
 * "Yes", as if it had passed the Payment Confirmed gate in the app. A card
 * before Production gets none: the team sets them as the client signs and pays.
 */
export function seedGateValues(card: DeliveryCardSeed): { fieldKey: string; value: string }[] {
  return PAST_GATE_STAGE_KEYS.has(card.stageKey) ? DELIVERY_GATE_FIELD_KEYS.map((fieldKey) => ({ fieldKey, value: "Yes" })) : [];
}

/**
 * What stops the run before anything is written, when at least one card would
 * be created: a deal field every run needs (the gate flags and Product) not set
 * up, named once; a stage the pipeline lacks, or the In-Home Week field not set
 * up, named for each card that would be created. `fieldKeys` holds the keys of
 * the deal fields that exist and are not archived.
 */
export function seedProblems(plan: PlannedCard[], stageKeys: ReadonlySet<string>, fieldKeys: ReadonlySet<string>): string[] {
  const creating = plan.filter((entry) => entry.action === "create");
  if (creating.length === 0) return [];
  return [
    ...SEED_REQUIRED_FIELD_KEYS.filter((key) => !fieldKeys.has(key)).map(
      (key) => `The "${key}" field is not set up. Run scripts/seed-sales.ts first.`,
    ),
    ...creating.flatMap((entry) => [
      ...(stageKeys.has(entry.card.stageKey) ? [] : [`${entry.card.title}: no stage "${entry.card.stageKey}"`]),
      ...(entry.card.inHomeWeek && !fieldKeys.has(IN_HOME_WEEK_FIELD_KEY)
        ? [`${entry.card.title}: the In-Home Week field is not set up. Run scripts/seed-sales.ts first.`]
        : []),
    ]),
  ];
}

/**
 * Whether the run may write with this owner. Only the real owner is accepted
 * without a word: a fallback (the first admin) must be asked for on purpose with
 * --allow-owner-fallback. A dry run never refuses; it says what --apply would do.
 */
export function checkOwnerForWrite(
  owner: { fallback: boolean; email: string },
  apply: boolean,
  allowFallback: boolean,
): { refuse: boolean; message: string | null } {
  if (!owner.fallback) return { refuse: false, message: null };
  if (!apply) {
    return {
      refuse: false,
      message: allowFallback
        ? `WARNING: the owner is a FALLBACK (${owner.email}), not ${SEED_OWNER_EMAIL}. --allow-owner-fallback is set, so --apply will write with them.`
        : `WARNING: the owner is a FALLBACK (${owner.email}), not ${SEED_OWNER_EMAIL}. --apply will refuse unless you also add --allow-owner-fallback.`,
    };
  }
  if (allowFallback) {
    return { refuse: false, message: `Writing with the fallback owner ${owner.email} because --allow-owner-fallback was passed.` };
  }
  return {
    refuse: true,
    message: `Refusing to write: the owner would be ${owner.email}, a fallback, not ${SEED_OWNER_EMAIL}. Nothing was written. To use ${owner.email} on purpose, run again with --allow-owner-fallback.`,
  };
}

/**
 * The dry run's line about one card's organization: "exists" when the practice
 * is already in the app; else "would be created", or, when an earlier card in
 * the same run creates it first, "will be created by card 01" (that card's
 * mailing number).
 */
export function dryRunOrganizationNote(plan: PlannedCard[], index: number, existingOrganizationKeys: ReadonlySet<string>): string {
  const key = nameKey(plan[index].card.organizationName);
  if (key && existingOrganizationKeys.has(key)) return "exists";
  const earlier = plan
    .slice(0, index)
    .find((entry) => entry.action === "create" && key !== null && nameKey(entry.card.organizationName) === key);
  return earlier ? `will be created by card ${String(earlier.card.mailingNumber).padStart(2, "0")}` : "would be created";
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
