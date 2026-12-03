import type { prisma } from "@/lib/prisma";
import type { SalesActor } from "@/lib/sales/access";

type PinDb = Pick<typeof prisma, "salesTimelinePin">;

export type PinTarget = { kind: "lead" | "deal"; id: string };
// eventKind is a plain string here; the route layer narrows it to the timeline's event kinds.
export type PinKey = { eventKind: string; eventId: string };

function keyOf(actor: SalesActor, target: PinTarget, key: PinKey) {
  return {
    userId: actor.userId,
    targetKind: target.kind,
    targetId: target.id,
    eventKind: key.eventKind,
    eventId: key.eventId,
  };
}

async function defaultDb(): Promise<PinDb> {
  return (await import("@/lib/prisma")).prisma;
}

/** Stars one event for this user. Pinning twice is a no-op. */
export async function pinEvent(actor: SalesActor, target: PinTarget, key: PinKey, db?: PinDb): Promise<void> {
  const row = keyOf(actor, target, key);
  const client = db ?? (await defaultDb());
  await client.salesTimelinePin.upsert({
    where: { userId_targetKind_targetId_eventKind_eventId: row },
    create: row,
    update: {},
  });
}

/** Removes this user's star. A missing pin is not an error. */
export async function unpinEvent(actor: SalesActor, target: PinTarget, key: PinKey, db?: PinDb): Promise<void> {
  const client = db ?? (await defaultDb());
  await client.salesTimelinePin.deleteMany({ where: keyOf(actor, target, key) });
}

/** This user's pins on one lead or deal, newest first. */
export async function loadPinsForTarget(actor: SalesActor, target: PinTarget, db?: PinDb): Promise<PinKey[]> {
  const client = db ?? (await defaultDb());
  return client.salesTimelinePin.findMany({
    where: { userId: actor.userId, targetKind: target.kind, targetId: target.id },
    orderBy: { createdAt: "desc" },
    select: { eventKind: true, eventId: true },
  });
}
