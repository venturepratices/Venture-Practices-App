import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";

// Admin-only demo seed and cleanup for Hot 100. Everything it creates has one
// of the exact names in DEMO_DEALS and is owned by the admin who called it, so
// a cleanup only touches the caller's own demo rows and never a real deal, not
// even one somebody titled "DEMO: ..." themselves.

type DemoDeal = {
  org: string;
  person: string;
  role: string;
  deal: string;
  valueCents: number;
  source: string;
  lastTouchDaysAgo: number | null;
  activityCount14d: number;
};

const DEMO_DEALS: DemoDeal[] = [
  {
    org: "DEMO: Westside Smiles",
    person: "DEMO: Marcus Ellison",
    role: "Owner / Dentist",
    deal: "DEMO: Westside Smiles — new patient marketing",
    valueCents: 650_000,
    source: "Referral",
    lastTouchDaysAgo: 1,
    activityCount14d: 6,
  },
  {
    org: "DEMO: Lighthouse Dental Group",
    person: "DEMO: Priya Shah",
    role: "Managing Partner",
    deal: "DEMO: Lighthouse Dental — 3 locations launch",
    valueCents: 1_800_000,
    source: "Referral",
    lastTouchDaysAgo: 0,
    activityCount14d: 9,
  },
  {
    org: "DEMO: Sunrise Family Dental",
    person: "DEMO: Sarah Chen",
    role: "Office Manager",
    deal: "DEMO: Sunrise Family Dental — new location",
    valueCents: 450_000,
    source: "Check Availability",
    lastTouchDaysAgo: 4,
    activityCount14d: 4,
  },
  {
    org: "DEMO: Northstar Orthodontics",
    person: "DEMO: James Okafor",
    role: "Owner / Orthodontist",
    deal: "DEMO: Northstar Ortho — digital campaign",
    valueCents: 320_000,
    source: "Check Availability",
    lastTouchDaysAgo: 10,
    activityCount14d: 2,
  },
  {
    org: "DEMO: Clear Creek Dental",
    person: "DEMO: Anthony Vargas",
    role: "Dentist",
    deal: "DEMO: Clear Creek Dental — direct mail reboot",
    valueCents: 220_000,
    source: "Cold outreach",
    lastTouchDaysAgo: 18,
    activityCount14d: 0,
  },
];

type SeedResult =
  | { ok: true; createdDeals: number; pinnedEntries: number }
  | { ok: false; code: "NO_PIPELINE" | "NO_STAGE" };

export async function seedDemoHotEntries(actor: SalesActor, now: Date = new Date()): Promise<SeedResult> {
  const pipeline = await prisma.salesPipeline.findFirst({
    where: { kind: "SALES", archivedAt: null },
    orderBy: { position: "asc" },
    select: { id: true },
  });
  if (!pipeline) return { ok: false, code: "NO_PIPELINE" };

  const stage = await prisma.salesStage.findFirst({
    where: { pipelineId: pipeline.id, archivedAt: null, isWon: false, isLost: false },
    orderBy: { position: "asc" },
    select: { id: true },
  });
  if (!stage) return { ok: false, code: "NO_STAGE" };

  let createdDeals = 0;
  let pinnedEntries = 0;

  const maxRank = await prisma.hotListEntry.aggregate({
    where: { userId: actor.userId, droppedAt: null },
    _max: { rank: true },
  });
  let nextRank = (maxRank._max.rank ?? 0) + 1;

  for (const row of DEMO_DEALS) {
    const existingOrg = await prisma.salesOrganization.findFirst({
      where: { ownerId: actor.userId, name: row.org, archivedAt: null },
      select: { id: true },
    });
    const org =
      existingOrg ??
      (await prisma.salesOrganization.create({
        data: { name: row.org, ownerId: actor.userId },
        select: { id: true },
      }));

    const existingPerson = await prisma.salesPerson.findFirst({
      where: { ownerId: actor.userId, name: row.person, organizationId: org.id, archivedAt: null },
      select: { id: true },
    });
    const person =
      existingPerson ??
      (await prisma.salesPerson.create({
        data: { name: row.person, role: row.role, ownerId: actor.userId, organizationId: org.id },
        select: { id: true },
      }));

    const existingDeal = await prisma.salesDeal.findFirst({
      where: { ownerId: actor.userId, title: row.deal, archivedAt: null },
      select: { id: true },
    });
    const deal =
      existingDeal ??
      (await prisma.salesDeal.create({
        data: {
          title: row.deal,
          pipelineId: pipeline.id,
          stageId: stage.id,
          ownerId: actor.userId,
          organizationId: org.id,
          personId: person.id,
          valueCents: row.valueCents,
          source: row.source,
          stageEnteredAt: now,
          status: "OPEN",
        },
        select: { id: true },
      }));
    if (!existingDeal) createdDeals += 1;

    if (row.lastTouchDaysAgo !== null) {
      const touchedAt = new Date(now.getTime() - row.lastTouchDaysAgo * 86_400_000);
      await prisma.salesActivity.create({
        data: {
          type: "TASK",
          subject: `DEMO: last touch for ${row.org}`,
          dueAt: touchedAt,
          hasTime: false,
          doneAt: touchedAt,
          ownerId: actor.userId,
          dealId: deal.id,
          createdBy: actor.userId,
          note: null,
        },
      });
    }

    for (let i = 0; i < row.activityCount14d; i += 1) {
      const days = Math.max(0, row.lastTouchDaysAgo ?? 7) + i + 1;
      const doneAt = new Date(now.getTime() - days * 86_400_000);
      await prisma.salesActivity.create({
        data: {
          type: "CALL",
          subject: `DEMO: past activity ${i + 1}`,
          dueAt: doneAt,
          hasTime: false,
          doneAt,
          ownerId: actor.userId,
          dealId: deal.id,
          createdBy: actor.userId,
          note: null,
        },
      });
    }

    const existingPin = await prisma.hotListEntry.findFirst({
      where: { userId: actor.userId, dealId: deal.id },
      select: { id: true, droppedAt: true },
    });
    if (existingPin) {
      if (existingPin.droppedAt !== null) {
        await prisma.hotListEntry.update({
          where: { id: existingPin.id },
          data: { droppedAt: null, rank: nextRank, addedAt: now },
        });
        nextRank += 1;
        pinnedEntries += 1;
      }
    } else {
      await prisma.hotListEntry.create({
        data: { userId: actor.userId, dealId: deal.id, rank: nextRank, addedAt: now },
      });
      nextRank += 1;
      pinnedEntries += 1;
    }
  }

  return { ok: true, createdDeals, pinnedEntries };
}

/**
 * Removes the caller's demo deals with everything added to them since (notes,
 * field values, files, activities, anyone's Hot 100 row: each would block the
 * delete), then the demo people and practices nothing else uses. All or nothing.
 */
export async function clearDemoHotEntries(actor: SalesActor): Promise<{ removedDeals: number }> {
  return prisma.$transaction((tx) => clearDemo(tx, actor));
}

async function clearDemo(tx: Prisma.TransactionClient, actor: SalesActor): Promise<{ removedDeals: number }> {
  const deals = await tx.salesDeal.findMany({
    where: { ownerId: actor.userId, title: { in: DEMO_DEALS.map((row) => row.deal) } },
    select: { id: true, personId: true, organizationId: true },
  });
  const dealIds = deals.map((d) => d.id);
  const personIds = [...new Set(deals.map((d) => d.personId).filter((id): id is string => id !== null))];
  const orgIds = [...new Set(deals.map((d) => d.organizationId).filter((id): id is string => id !== null))];

  if (dealIds.length > 0) {
    const onDemoDeal = { where: { dealId: { in: dealIds } } };
    await tx.hotListEntry.deleteMany(onDemoDeal);
    await tx.salesCustomFieldValue.deleteMany(onDemoDeal);
    await tx.salesNote.deleteMany(onDemoDeal);
    await tx.salesFile.deleteMany(onDemoDeal);
    await tx.salesActivity.deleteMany(onDemoDeal);
    await tx.salesDeal.deleteMany({ where: { id: { in: dealIds } } });
  }

  const unused = { none: {} };
  if (personIds.length > 0) {
    await tx.salesPerson.deleteMany({
      where: {
        id: { in: personIds },
        name: { in: DEMO_DEALS.map((row) => row.person) },
        deals: unused,
        leads: unused,
        activities: unused,
        notes: unused,
        files: unused,
        history: unused,
      },
    });
  }

  if (orgIds.length > 0) {
    await tx.salesOrganization.deleteMany({
      where: {
        id: { in: orgIds },
        name: { in: DEMO_DEALS.map((row) => row.org) },
        people: unused,
        deals: unused,
        leads: unused,
        notes: unused,
        files: unused,
        history: unused,
      },
    });
  }

  return { removedDeals: dealIds.length };
}
