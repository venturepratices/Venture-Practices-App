import type { SalesActivityType } from "@/generated/prisma/enums";
import { LOST_FOLLOW_UP_MONTHS, NEXT_PLAN_DAYS } from "@/lib/sales/constants";
import { addDaysToDateString, addMonthsToDateString, dateInputValue, endOfDay } from "@/lib/utils";

// The automatic Sales rules, as plain functions with no database access, so the
// server code that moves deals around can call them and tests can run them directly.
// Owner-required is not here: the non-null `ownerId` column and zod enforce it.

export type RuleViolation = { code: "PROPOSAL_NEEDS_VALUE" | "DELIVERY_GATE"; message: string };

/**
 * The Payment Confirmed hard gate on the Client Delivery pipeline: a card may
 * not reach Production (or any stage after it) until both of these deal fields
 * say "Yes". The keys are the seeded custom field keys; the stage keys are the
 * seeded stage keys (the kebab of the stage name).
 */
export const DELIVERY_GATE_PIPELINE_KEY = "client-delivery";
export const DELIVERY_GATE_FIRST_STAGE_KEY = "production";
export const DELIVERY_GATE_FIELD_KEYS = ["signed-agreement", "payment-processed"] as const;
/** The stage whose column header carries the "Hard gate" tag: where the two flags get set. */
export const DELIVERY_GATE_TAG_STAGE_KEY = "payment-confirmed";
export const DELIVERY_GATE_MESSAGE = "Production needs a signed agreement and a processed payment. Set both to Yes first.";

/**
 * Client Delivery cards can enter Production, and every stage after it, only
 * once the agreement is signed and the payment is processed. Judged on the
 * stage the card is going to, never the one it leaves, so a card dragged
 * straight from Agreement Signed to Reporting is stopped too. Moving to an
 * earlier stage is never blocked. A pipeline with no live Production stage
 * blocks every move until both flags say "Yes" (it fails closed). `fieldValues` holds the deal's stored values
 * by field key; a missing or blank one is not "Yes".
 */
export function checkDeliveryGate(args: {
  pipelineKey: string;
  targetStageKey: string;
  stageKeysInOrder: string[];
  fieldValues: Record<string, string | null>;
}): RuleViolation | null {
  if (args.pipelineKey !== DELIVERY_GATE_PIPELINE_KEY) return null;
  const gateAt = args.stageKeysInOrder.indexOf(DELIVERY_GATE_FIRST_STAGE_KEY);
  const targetAt = args.stageKeysInOrder.indexOf(args.targetStageKey);
  // Fails closed: with no live Production stage to judge by, every move waits for both flags.
  if (gateAt !== -1 && (targetAt === -1 || targetAt < gateAt)) return null;
  if (deliveryGateCleared(args.fieldValues)) return null;
  return { code: "DELIVERY_GATE", message: DELIVERY_GATE_MESSAGE };
}

/**
 * The ids of the Client Delivery stages before Production, in board order:
 * where a card still waits on the gate, so its card face warns while the two
 * flags are not both "Yes". Empty for any other pipeline, or when the pipeline
 * has no Production stage.
 */
export function stagesBeforeDeliveryGate(pipelineKey: string, stagesInOrder: { id: string; key: string }[]): Set<string> {
  if (pipelineKey !== DELIVERY_GATE_PIPELINE_KEY) return new Set();
  const gateAt = stagesInOrder.findIndex((stage) => stage.key === DELIVERY_GATE_FIRST_STAGE_KEY);
  if (gateAt === -1) return new Set();
  return new Set(stagesInOrder.slice(0, gateAt).map((stage) => stage.id));
}

/** Both gate flags say "Yes": the card may enter Production. */
export function deliveryGateCleared(fieldValues: Record<string, string | null>): boolean {
  return DELIVERY_GATE_FIELD_KEYS.every((key) => fieldValues[key] === "Yes");
}

export type NewActivity = {
  type: SalesActivityType;
  subject: string;
  dueAt: Date;
  hasTime: false;
  createdBy: string;
};

/** A deal can't enter a stage that requires value (Proposal Sent) until both amounts are filled in. */
export function checkStageMove(
  deal: { valueCents: number; mrrCents: number },
  target: { requiresValue: boolean },
): RuleViolation | null {
  if (target.requiresValue && (deal.valueCents <= 0 || deal.mrrCents <= 0)) {
    return {
      code: "PROPOSAL_NEEDS_VALUE",
      message: "Add the total value and monthly value before moving to Proposal Sent.",
    };
  }
  return null;
}

/** Follow-ups that get created automatically when a deal enters a stage. */
export function activitiesOnStageEntry(target: { isNoShow: boolean }, now: Date): NewActivity[] {
  if (!target.isNoShow) return [];
  return [
    {
      type: "CALL",
      subject: "Reschedule the missed demo",
      dueAt: endOfDay(dateInputValue(now)),
      hasTime: false,
      createdBy: "rule:no-show",
    },
  ];
}

/** When to check on a territory hold: 7 calendar days before it expires, end of that day in app time. */
export function territoryHoldCheckDate(expiry: Date): Date {
  return endOfDay(addDaysToDateString(dateInputValue(expiry), -7));
}

/**
 * When the territory hold check for a stored expiry ("YYYY-MM-DD") is due: 7 days
 * before, or the end of today when that day has already passed, so a short hold
 * still shows up as work rather than as an overdue check nobody saw coming.
 */
export function territoryHoldCheckDueAt(expiry: string, now: Date): Date {
  const check = territoryHoldCheckDate(endOfDay(expiry));
  const endOfToday = endOfDay(dateInputValue(now));
  return check.getTime() > endOfToday.getTime() ? check : endOfToday;
}

/**
 * When the follow-up on a lost deal is due: the same day of the month, one month
 * after the day it was marked lost (read in app time, not UTC), clamped to the
 * last day of a shorter month (Jan 31 is Feb 28, or Feb 29 in a leap year), as
 * the end of that day.
 */
export function lostFollowUpDueAt(lostAt: Date): Date {
  return endOfDay(addMonthsToDateString(dateInputValue(lostAt), LOST_FOLLOW_UP_MONTHS));
}

export type InHomeWeekTrigger = "none" | "flag" | "plan";

/**
 * What the next-plan rule wants for a Client Delivery card. In-Home Week is the
 * last scheduled mailing date ("YYYY-MM-DD"): "plan" once it is within 60
 * calendar days of today (app time) or already past, "flag" when there is no
 * date at all, "none" while it is further away. Pure: callers decide what an
 * existing open task changes.
 */
export function inHomeWeekTrigger(inHomeWeek: string | null, now: Date): InHomeWeekTrigger {
  if (!inHomeWeek) return "flag";
  return inHomeWeek <= addDaysToDateString(dateInputValue(now), NEXT_PLAN_DAYS) ? "plan" : "none";
}

/**
 * An open deal or lead with nothing scheduled is stalled. Won and lost deals,
 * and converted and archived leads, never are.
 */
export function isStalled(
  openActivityCount: number,
  status: "OPEN" | "WON" | "LOST" | "CONVERTED" | "ARCHIVED",
): boolean {
  return status === "OPEN" && openActivityCount === 0;
}
