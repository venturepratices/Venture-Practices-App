import "dotenv/config";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { SALES_MEMBER_WHERE } from "@/lib/sales/access";
import { recordSalesAudit } from "@/lib/sales/audit";
import { IN_HOME_WEEK_FIELD_KEY } from "@/lib/sales/constants";
import { nameKey, organizationKeys } from "@/lib/sales/contact-keys";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import { runDeliveryCheck } from "@/lib/sales/delivery-check";
import {
  CHECK_FAILED_NOTE,
  CHECK_IS_APP_WIDE_NOTE,
  checkOwnerForWrite,
  chooseOwner,
  dryRunOrganizationNote,
  planCards,
  seedGateValues,
  seedProblems,
  SEED_LOCK_NAME,
  SEED_REQUIRED_FIELD_KEYS,
  SEED_OWNER_EMAIL,
  SEED_TRANSACTION_OPTIONS,
  type DeliveryCardSeed,
} from "@/lib/sales/delivery-seed-cards";
import { lockNamesInTransaction } from "@/lib/sales/lead-intake";
import { endOfDay } from "@/lib/utils";

// The go-live Client Delivery cards (Robert's build brief, item 11): Piedmont,
// Kings Mountain, three Lumos mailings and Landmark. Run by DJ, never by a test.
//
//   npx tsx scripts/seed-delivery-cards.ts            dry run: prints the plan, writes nothing
//   npx tsx scripts/seed-delivery-cards.ts --apply    writes the cards
//   ... --apply --allow-owner-fallback                also writes when the owner is the fallback admin, not Robert
//
// Safe to re-run: a card is skipped when an open Client Delivery card with the
// same title already exists, and an organization is found by its name key before
// one is made. Piedmont and Landmark (at Reporting, past Production) are
// existing, paid clients: they get Signed agreement and Payment processed =
// "Yes" (seedGateValues); the cards before Production get neither. Every row is
// written as the "import" system actor, so history
// says it was seeded and nothing is queued for HighLevel. The connection comes
// from DATABASE_URL via @/lib/prisma; nothing here prints it.

const PIPELINE_KEY = "client-delivery";
const SYSTEM = { system: "import" } as const;

type Tx = Prisma.TransactionClient;

/**
 * A card's open next steps. The daily rule flags a card that has a date missing
 * AND no open next step (delivery-check.ts), so Landmark, which has no In-Home
 * date on purpose, carries an open "Revisit" task due Jan 26 2027 and is left
 * alone. The first Lumos card carries an open "Art due" task for Dec 30 2026.
 * Both are plain tasks made by the card owner (createdBy is the owner's id, not
 * a rule marker), so the rule never treats them as its own and never closes them.
 */
function openTasks(card: DeliveryCardSeed): { subject: string; day: string }[] {
  return [
    ...(card.artDue ? [{ subject: "Art due", day: card.artDue }] : []),
    ...(card.revisitAt ? [{ subject: "Revisit", day: card.revisitAt }] : []),
  ];
}

async function findOrCreateOrganization(tx: Tx, name: string, ownerId: string): Promise<{ id: string; created: boolean }> {
  const key = nameKey(name);
  const found = key
    ? await tx.salesOrganization.findFirst({
        where: { nameKey: key, archivedAt: null, mergedIntoId: null },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      })
    : null;
  if (found) return { id: found.id, created: false };
  const fields = { name, ownerId };
  const organization = await tx.salesOrganization.create({ data: { ...fields, ...organizationKeys(fields) }, select: { id: true } });
  await recordSalesAudit(tx, SYSTEM, { entityType: "SalesOrganization", entityId: organization.id, action: "created", after: fields });
  return { id: organization.id, created: true };
}

async function writeCard(
  card: DeliveryCardSeed,
  ctx: {
    ownerId: string;
    pipelineId: string;
    stages: Map<string, { id: string; name: string }>;
    /** The deal fields the seed writes, by key (In-Home Week and the two gate flags). */
    fields: Map<string, { id: string; label: string }>;
    now: Date;
  },
): Promise<"created" | "skipped"> {
  const stage = ctx.stages.get(card.stageKey);
  if (!stage) throw new Error(`Client Delivery has no stage "${card.stageKey}".`);
  return prisma.$transaction(async (tx) => {
    // One fixed lock first, so two runs at the same moment take turns; the second then finds the first's card below.
    await lockNamesInTransaction(tx, [SEED_LOCK_NAME]);
    const again = await tx.salesDeal.findFirst({
      where: { pipelineId: ctx.pipelineId, title: card.title, archivedAt: null },
      select: { id: true },
    });
    if (again) return "skipped";

    const organization = await findOrCreateOrganization(tx, card.organizationName, ctx.ownerId);
    const row = {
      title: card.title,
      pipelineId: ctx.pipelineId,
      stageId: stage.id,
      ownerId: ctx.ownerId,
      organizationId: organization.id,
      personId: null,
      valueCents: 0,
      mrrCents: 0,
    };
    const deal = await tx.salesDeal.create({ data: { ...row, stageEnteredAt: ctx.now }, select: { id: true } });
    await recordDealAudit(tx, SYSTEM, deal.id, { action: "created", after: { ...row, stageName: stage.name, source: null } });

    const values = [...(card.inHomeWeek ? [{ fieldKey: IN_HOME_WEEK_FIELD_KEY, value: card.inHomeWeek }] : []), ...seedGateValues(card)];
    for (const { fieldKey, value } of values) {
      // seedProblems stopped the run before any write if one of these fields is missing.
      const field = ctx.fields.get(fieldKey);
      if (!field) throw new Error(`The "${fieldKey}" field is not set up. Run scripts/seed-sales.ts first.`);
      await tx.salesCustomFieldValue.create({ data: { fieldId: field.id, dealId: deal.id, value } });
      await recordDealAudit(tx, SYSTEM, deal.id, {
        action: "field_changed",
        before: { fieldKey, label: field.label, value: null },
        after: { fieldKey, label: field.label, value },
      });
    }

    for (const task of openTasks(card)) {
      const dueAt = endOfDay(task.day);
      const activity = await tx.salesActivity.create({
        data: { type: "TASK", subject: task.subject, dueAt, hasTime: false, ownerId: ctx.ownerId, dealId: deal.id, createdBy: ctx.ownerId },
        select: { id: true },
      });
      await recordDealAudit(tx, SYSTEM, deal.id, {
        action: "activity_added",
        after: { activityId: activity.id, type: "TASK", subject: task.subject, dueAt: dueAt.toISOString(), hasTime: false, createdBy: ctx.ownerId },
      });
    }
    return "created";
  }, SEED_TRANSACTION_OPTIONS);
}

async function main() {
  const apply = process.argv.includes("--apply");
  const allowOwnerFallback = process.argv.includes("--allow-owner-fallback");
  console.log(apply ? "APPLY: cards will be written." : "DRY RUN: nothing is written. Add --apply to write.");

  const pipeline = await prisma.salesPipeline.findFirst({
    where: { key: PIPELINE_KEY, kind: "DELIVERY", archivedAt: null },
    select: { id: true },
  });
  if (!pipeline) throw new Error("The Client Delivery pipeline isn't set up. Run scripts/seed-sales.ts first.");
  const stageRows = await prisma.salesStage.findMany({
    where: { pipelineId: pipeline.id, archivedAt: null },
    select: { id: true, key: true, name: true },
  });
  const stages = new Map(stageRows.map((stage) => [stage.key, { id: stage.id, name: stage.name }]));

  const members = await prisma.teamMember.findMany({
    where: SALES_MEMBER_WHERE,
    orderBy: { email: "asc" },
    select: { id: true, email: true, isAdmin: true },
  });
  const owner = chooseOwner(members);
  console.log(owner.note);
  if (!owner.member) throw new Error("No owner could be chosen. Nothing was written.");

  const fieldRows = await prisma.salesCustomField.findMany({
    where: { key: { in: [IN_HOME_WEEK_FIELD_KEY, ...SEED_REQUIRED_FIELD_KEYS] }, entity: "DEAL", archivedAt: null },
    select: { id: true, key: true, label: true },
  });
  const fields = new Map(fieldRows.map((field) => [field.key, { id: field.id, label: field.label }]));

  const titles = planCards([]).map((entry) => entry.card.title);
  const existing = await prisma.salesDeal.findMany({
    where: { pipelineId: pipeline.id, archivedAt: null, title: { in: titles } },
    select: { title: true },
  });
  const plan = planCards(existing.map((deal) => deal.title));

  // Stop before writing anything when the setup cannot hold a card (a missing stage, or a field: In-Home Week, the gate flags, Product).
  const problems = seedProblems(plan, new Set(stages.keys()), new Set(fields.keys()));
  if (problems.length > 0) throw new Error(`Cannot continue, nothing was written:\n${problems.join("\n")}`);

  console.log(`\nOwner used: ${owner.member.email}${owner.fallback ? " (FALLBACK)" : ""}`);
  // A fallback owner is refused when writing unless asked for on purpose; a dry run only says so.
  const ownerCheck = checkOwnerForWrite({ fallback: owner.fallback, email: owner.member.email }, apply, allowOwnerFallback);
  if (ownerCheck.message) console.log(ownerCheck.message);
  if (ownerCheck.refuse) throw new Error("No owner was approved. Nothing was written.");
  console.log("");

  // Which practices are already in the app, by name key, so the dry run can say which cards create one.
  const existingOrganizationKeys = new Set<string>();
  for (const name of new Set(plan.map((entry) => entry.card.organizationName))) {
    const key = nameKey(name);
    if (!key) continue;
    const org = await prisma.salesOrganization.findFirst({
      where: { nameKey: key, archivedAt: null, mergedIntoId: null },
      select: { id: true },
    });
    if (org) existingOrganizationKeys.add(key);
  }
  for (const [index, { card, action }] of plan.entries()) {
    const stageName = stages.get(card.stageKey)?.name ?? card.stageKey;
    console.log(
      [
        action === "create" ? "WOULD CREATE" : "SKIP (already exists)",
        card.title,
        `stage: ${stageName}`,
        `in-home: ${card.inHomeWeek ?? "none"}`,
        ...(seedGateValues(card).length > 0 ? ["signed agreement: Yes, payment processed: Yes"] : []),
        ...(card.artDue ? [`art due: ${card.artDue}`] : []),
        ...(card.revisitAt ? [`revisit: ${card.revisitAt}`] : []),
        `organization: ${dryRunOrganizationNote(plan, index, existingOrganizationKeys)}`,
        `owner: ${owner.member.email}`,
      ].join(" | "),
    );
  }

  if (!apply) {
    console.log("\nDry run done. Nothing was written.");
    return;
  }

  console.log(CHECK_IS_APP_WIDE_NOTE);
  const now = new Date();
  const ctx = { ownerId: owner.member.id, pipelineId: pipeline.id, stages, fields, now };
  let created = 0;
  let skipped = 0;
  for (const { card, action } of plan) {
    if (action === "skip") {
      skipped += 1;
      continue;
    }
    const result = await writeCard(card, ctx);
    console.log(`${result === "created" ? "Created" : "Skipped (made by another run)"}: ${card.title}`);
    if (result === "created") created += 1;
    else skipped += 1;
  }
  console.log(`\nCards created: ${created}, skipped: ${skipped}.`);

  // Day one: a card whose In-Home Week is inside 60 days (Piedmont) gets its "Build the next mailing plan" task now.
  try {
    const check = await runDeliveryCheck(new Date());
    console.log(
      `Delivery check: ${check.planCreated} next-plan task(s) created, ${check.flagCreated} missing-date flag(s) created${check.failed > 0 ? `, ${check.failed} card(s) failed (tomorrow's run tries them again)` : ""}.`,
    );
  } catch (error) {
    // The cards are already written; the daily cron runs the same check tomorrow.
    console.error(`The delivery check failed: ${error instanceof Error ? error.message : "unknown error"}`);
    console.log(CHECK_FAILED_NOTE);
  }
  console.log(`Owner used for every card: ${owner.member.email}${owner.fallback ? " (FALLBACK, not " + SEED_OWNER_EMAIL + ")" : ""}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "Seed failed.");
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
