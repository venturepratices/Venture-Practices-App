import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppointmentIntake } from "@/lib/sales/lead-intake-payload";

import { makeFakeSalesDb, type FakeSalesDb, type Row } from "./fake-sales-db";

// What a HighLevel booking event does inside the app: a booking puts the person
// on an open deal in New Mover Mail at Demo Scheduled (turning their open lead
// into a deal, or making the lead first when they are new) and adds a meeting
// for the host; a cancel and a no-show close the meeting and send the deal to
// No Show/Cancel; a completed event ticks the meeting done. Run end to end
// against an in-memory copy of the Sales tables, with the real convert code.
// Nothing here reaches a real database.

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));

const holder = vi.hoisted(() => ({
  db: null as unknown as Record<string, unknown>,
  transactionOptions: [] as unknown[],
  notification: { findFirst: vi.fn(), createMany: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, key: string) => {
        if (key === "$transaction") {
          return async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) => {
            holder.transactionOptions.push(options);
            return fn(holder.db);
          };
        }
        if (key === "notification") return holder.notification;
        return holder.db[key];
      },
    },
  ),
}));
vi.mock("@/lib/sales/lead-assignment", () => ({ assignLeadOwner: async () => "m-owner" }));

import {
  appointmentLimitHit,
  alertAdminsOfAppointmentLimit,
  applyAppointment,
  APPOINTMENT_BURST_LIMIT,
  APPOINTMENT_DAILY_LIMIT,
} from "@/lib/sales/appointments";

const NOW = new Date("2026-11-27T15:00:00Z");
const START = new Date("2026-12-02T19:00:00Z");
const LATER = new Date("2026-12-04T15:00:00Z");
const META = { ipAddress: "203.0.113.9", userAgent: "HighLevel" };

const contact = {
  ghlContactId: "c1",
  personName: "Jane Doe",
  email: "Jane@Example.com",
  phone: "(980) 203-4777",
  practiceName: "Oak Creek Dental",
  practiceZip: "28210",
  formType: null,
};

function appointment(over: Partial<AppointmentIntake> = {}): AppointmentIntake {
  return {
    event: "booked",
    appointmentId: "appt-1",
    start: START,
    end: new Date("2026-12-02T19:30:00Z"),
    title: "New Mover Mail Demo",
    hostName: "Ben Smith",
    hostEmail: "ben@venture.test",
    contact,
    ...over,
  };
}

const STAGES = [
  ["s1", "New Lead - Check Availability", 1, {}],
  ["s2", "90 Day Trial/Get Started", 2, {}],
  ["s3", "Demo Scheduled", 3, {}],
  ["s4", "No Show/Cancel", 4, { isNoShow: true }],
  ["s5", "Proposal Sent", 5, { requiresValue: true }],
  ["s6", "Follow-Up", 6, {}],
  ["s7", "Deal Won", 7, { isWon: true }],
] as const;

let fake: FakeSalesDb;

const rows = (table: keyof FakeSalesDb["tables"]) => fake.tables[table];
const one = (table: keyof FakeSalesDb["tables"], id: string): Row => {
  const row = rows(table).find((candidate) => candidate.id === id);
  if (!row) throw new Error(`No ${table} row ${id}`);
  return row;
};
const audits = (entityType?: string, action?: string) =>
  rows("salesAuditLog").filter((row) => (!entityType || row.entityType === entityType) && (!action || row.action === action));
const meetings = () => rows("salesActivity").filter((row) => row.type === "MEETING");
const snapshot = () => JSON.stringify(Object.fromEntries(Object.entries(fake.tables)));

function seedWorld() {
  const member = (id: string, name: string, email: string, extra: Row = {}) =>
    fake.seed("teamMember", { id, name, email, isAdmin: false, canUseSales: true, ...extra });
  member("m-owner", "Olive Owner", "olive@venture.test");
  member("m-rob", "Robert Jones", "robert@venture.test");
  member("m-ben", "Ben Smith", "ben@venture.test");
  member("m-nosales", "Casey Outside", "casey@venture.test", { canUseSales: false });

  fake.seed("salesPipeline", { id: "p-nmm", key: "new-mover-mail", name: "New Mover Mail", kind: "SALES", position: 2, archivedAt: null });
  for (const [id, name, position, extra] of STAGES) {
    fake.seed("salesStage", { id, pipelineId: "p-nmm", key: id, name, position, isWon: false, isLost: false, requiresValue: false, isNoShow: false, archivedAt: null, ...extra });
  }
  // Another pipeline with a stage of the same name, to prove the finder reads the pipeline by name.
  fake.seed("salesPipeline", { id: "p-dm", key: "direct-mail", name: "Direct Mail", kind: "SALES", position: 1, archivedAt: null });
  fake.seed("salesStage", { id: "dm-demo", pipelineId: "p-dm", key: "demo-scheduled", name: "Demo Scheduled", position: 2, isWon: false, isLost: false, requiresValue: false, isNoShow: false, archivedAt: null });
}

function seedJane() {
  fake.seed("salesOrganization", { id: "o-oak", name: "Oak Creek Dental", nameKey: "oakcreekdental", zip: "28210", ownerId: "m-rob" });
  fake.seed("salesPerson", {
    id: "p-jane",
    name: "Jane Doe",
    email: "jane@example.com",
    phone: "9802034777",
    emailKey: "jane@example.com",
    phoneKey: "9802034777",
    nameKey: "janedoe",
    organizationId: "o-oak",
    ownerId: "m-rob",
  });
}

function seedLead(extra: Row = {}) {
  return fake.seed("salesLead", {
    id: "l-jane",
    title: "Oak Creek Dental",
    ownerId: "m-rob",
    source: "Referral",
    personId: "p-jane",
    organizationId: "o-oak",
    ghlContactId: null,
    ...extra,
  });
}

function seedDeal(extra: Row = {}) {
  return fake.seed("salesDeal", {
    id: "d-jane",
    title: "Oak Creek Dental",
    pipelineId: "p-nmm",
    stageId: "s1",
    ownerId: "m-rob",
    personId: "p-jane",
    organizationId: "o-oak",
    source: "Referral",
    stageEnteredAt: new Date("2026-11-10T12:00:00Z"),
    ...extra,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  holder.transactionOptions.length = 0;
  fake = makeFakeSalesDb();
  holder.db = { ...fake.db, salesAuditLog: fake.db.salesAuditLog };
  seedWorld();
});

describe("a booking from someone the app does not know", () => {
  it("makes the lead, turns it into a deal at Demo Scheduled, and adds the meeting", async () => {
    const result = await applyAppointment(appointment(), META, NOW);

    expect(result).toMatchObject({ outcome: "booked" });
    expect(rows("salesLead")).toHaveLength(1);
    const lead = rows("salesLead")[0];
    expect(lead).toMatchObject({ ghlContactId: "c1", ownerId: "m-owner", status: "CONVERTED", title: "Oak Creek Dental" });

    expect(rows("salesDeal")).toHaveLength(1);
    const deal = rows("salesDeal")[0];
    expect(deal).toMatchObject({ pipelineId: "p-nmm", stageId: "s3", ownerId: "m-owner", status: "OPEN", title: "Oak Creek Dental", valueCents: 0 });
    expect(lead.convertedDealId).toBe(deal.id);

    expect(meetings()).toHaveLength(1);
    expect(meetings()[0]).toMatchObject({
      type: "MEETING",
      subject: "Demo with Ben Smith",
      dueAt: START,
      hasTime: true,
      dealId: deal.id,
      personId: deal.personId,
      ghlAppointmentId: "appt-1",
      createdBy: "webhook:highlevel",
      doneAt: null,
      archivedAt: null,
    });
    expect(result).toMatchObject({ dealId: deal.id, activityId: meetings()[0].id });
  });

  it("gives the meeting to the host and leaves the deal and the lead with the lead owner", async () => {
    await applyAppointment(appointment(), META, NOW);
    expect(meetings()[0].ownerId).toBe("m-ben");
    expect(rows("salesDeal")[0].ownerId).toBe("m-owner");
    expect(rows("salesLead")[0].ownerId).toBe("m-owner");
  });

  it("writes the calendar title and the end time into the meeting's notes", async () => {
    await applyAppointment(appointment(), META, NOW);
    const note = String(meetings()[0].note);
    expect(note).toContain("New Mover Mail Demo");
    expect(note).toMatch(/2:30 PM/);
  });

  it("records the booking in the deal's history as the webhook, and in the meeting's own record", async () => {
    await applyAppointment(appointment(), META, NOW);
    const dealId = String(rows("salesDeal")[0].id);
    const added = audits("SalesDeal", "activity_added").filter((row) => (row.after as Row).type === "MEETING");
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      entityId: dealId,
      actorType: "WEBHOOK",
      actorId: null,
      ipAddress: "203.0.113.9",
      after: { type: "MEETING", subject: "Demo with Ben Smith", dueAt: START.toISOString(), hasTime: true, createdBy: "webhook:highlevel" },
    });
    expect(audits("SalesActivity")).toHaveLength(1);
    expect(audits("SalesActivity")[0]).toMatchObject({
      action: "booked",
      entityId: meetings()[0].id,
      actorType: "WEBHOOK",
      after: { appointmentId: "appt-1", dealId },
    });
  });

  it("runs as one transaction that first locks the contact and the appointment, in a fixed order", async () => {
    await applyAppointment(appointment(), META, NOW);
    expect(holder.transactionOptions).toEqual([{ timeout: 20_000 }]);
    expect(fake.locks).toEqual([
      "appointment:appt-1",
      "email:jane@example.com",
      "ghl:c1",
      "org:oakcreekdental|28210",
      "phone:9802034777",
    ]);
  });
});

describe("a booking from someone with an open lead", () => {
  beforeEach(() => {
    seedJane();
    seedLead({ ghlContactId: "c1" });
  });

  it("converts that lead to a deal at Demo Scheduled, owned by the lead owner, and makes no second lead", async () => {
    await applyAppointment(appointment(), META, NOW);

    expect(rows("salesLead")).toHaveLength(1);
    expect(rows("salesLead")[0]).toMatchObject({ id: "l-jane", status: "CONVERTED", ownerId: "m-rob" });
    expect(rows("salesDeal")).toHaveLength(1);
    expect(rows("salesDeal")[0]).toMatchObject({
      pipelineId: "p-nmm",
      stageId: "s3",
      ownerId: "m-rob",
      personId: "p-jane",
      organizationId: "o-oak",
      source: "Referral",
    });
    expect(rows("salesLead")[0].convertedDealId).toBe(rows("salesDeal")[0].id);
  });

  it("uses the app's own convert: the deal's history says it came from the lead, and the lead's says converted", async () => {
    await applyAppointment(appointment(), META, NOW);
    const created = audits("SalesDeal", "created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ actorType: "WEBHOOK", after: { fromLeadId: "l-jane", stageName: "Demo Scheduled" } });
    expect(audits("SalesLead", "converted")).toHaveLength(1);
  });

  it("matches the lead by email when HighLevel sends no contact id", async () => {
    await applyAppointment(appointment({ contact: { ...contact, ghlContactId: null } }), META, NOW);
    expect(rows("salesLead")).toHaveLength(1);
    expect(rows("salesDeal")).toHaveLength(1);
    expect(rows("salesLead")[0].status).toBe("CONVERTED");
  });

  it("keeps the lead's open call with the deal and adds the meeting beside it", async () => {
    fake.seed("salesActivity", { id: "a-call", type: "CALL", subject: "Reach out within 1 business day", dueAt: START, hasTime: false, ownerId: "m-rob", leadId: "l-jane", createdBy: "webhook:highlevel" });
    await applyAppointment(appointment(), META, NOW);
    const dealId = String(rows("salesDeal")[0].id);
    expect(one("salesActivity", "a-call").dealId).toBe(dealId);
    expect(meetings()[0].dealId).toBe(dealId);
  });
});

describe("a booking from someone who is already on a deal", () => {
  beforeEach(() => {
    seedJane();
  });

  it("moves a deal that is earlier than Demo Scheduled, and leaves its owner alone", async () => {
    seedDeal({ stageId: "s1", ownerId: "m-rob" });
    await applyAppointment(appointment(), META, NOW);

    expect(rows("salesDeal")).toHaveLength(1);
    expect(rows("salesLead")).toHaveLength(0);
    expect(one("salesDeal", "d-jane")).toMatchObject({ stageId: "s3", ownerId: "m-rob", stageEnteredAt: NOW });
    expect(meetings()[0]).toMatchObject({ dealId: "d-jane", ownerId: "m-ben", personId: "p-jane" });
    const moves = audits("SalesDeal", "stage_changed");
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({
      entityId: "d-jane",
      actorType: "WEBHOOK",
      before: { stageId: "s1", stageName: "New Lead - Check Availability" },
      after: { stageId: "s3", stageName: "Demo Scheduled" },
    });
  });

  it("moves a deal that sits in No Show/Cancel, because this is a new booking after a miss", async () => {
    seedDeal({ stageId: "s4" });
    await applyAppointment(appointment(), META, NOW);
    expect(one("salesDeal", "d-jane").stageId).toBe("s3");
  });

  it.each([
    ["Demo Scheduled itself", "s3"],
    ["Proposal Sent", "s5"],
    ["Follow-Up", "s6"],
    ["Deal Won", "s7"],
  ])("never moves a deal backwards: %s stays put and still gets the meeting", async (_label, stageId) => {
    seedDeal({ stageId });
    await applyAppointment(appointment(), META, NOW);
    expect(one("salesDeal", "d-jane").stageId).toBe(stageId);
    expect(one("salesDeal", "d-jane").stageEnteredAt).toEqual(new Date("2026-11-10T12:00:00Z"));
    expect(audits("SalesDeal", "stage_changed")).toHaveLength(0);
    expect(meetings()).toHaveLength(1);
    expect(meetings()[0].dealId).toBe("d-jane");
    expect(rows("salesDeal")).toHaveLength(1);
  });

  it("finds the deal through the lead it was converted from, by HighLevel's contact id", async () => {
    fake.seed("salesPerson", { id: "p-other", name: "Someone Else", ownerId: "m-rob", emailKey: null, phoneKey: null, nameKey: "someoneelse" });
    seedDeal({ personId: "p-other", stageId: "s2" });
    fake.seed("salesLead", { id: "l-old", ghlContactId: "c1", status: "CONVERTED", convertedDealId: "d-jane", ownerId: "m-rob", title: "Old", source: "Referral" });
    await applyAppointment(appointment({ contact: { ...contact, email: null, phone: null } }), META, NOW);
    expect(rows("salesDeal")).toHaveLength(1);
    expect(one("salesDeal", "d-jane").stageId).toBe("s3");
    expect(meetings()[0].dealId).toBe("d-jane");
  });

  it("finds the deal by phone when there is no email", async () => {
    seedDeal({ stageId: "s2" });
    await applyAppointment(appointment({ contact: { ...contact, ghlContactId: null, email: null } }), META, NOW);
    expect(rows("salesDeal")).toHaveLength(1);
    expect(one("salesDeal", "d-jane").stageId).toBe("s3");
  });

  it("finds the deal by the practice's name and ZIP when HighLevel sends no id, email or phone", async () => {
    seedDeal({ stageId: "s2" });
    await applyAppointment(appointment({ contact: { ...contact, ghlContactId: null, email: null, phone: null } }), META, NOW);
    expect(rows("salesDeal")).toHaveLength(1);
    expect(one("salesDeal", "d-jane").stageId).toBe("s3");
  });

  it("prefers the open deal to a won one", async () => {
    seedDeal({ id: "d-won", stageId: "s7", status: "WON", updatedAt: new Date("2026-11-20T12:00:00Z") });
    seedDeal({ id: "d-open", stageId: "s2", updatedAt: new Date("2026-11-05T12:00:00Z") });
    await applyAppointment(appointment(), META, NOW);
    expect(one("salesDeal", "d-open").stageId).toBe("s3");
    expect(one("salesDeal", "d-won").stageId).toBe("s7");
    expect(meetings()[0].dealId).toBe("d-open");
  });

  it("adds the meeting to a deal that is already won, without moving or reopening it, and makes no new deal", async () => {
    seedDeal({ stageId: "s7", status: "WON" });
    await applyAppointment(appointment(), META, NOW);
    expect(rows("salesDeal")).toHaveLength(1);
    expect(rows("salesLead")).toHaveLength(0);
    expect(one("salesDeal", "d-jane")).toMatchObject({ stageId: "s7", status: "WON" });
    expect(meetings()[0].dealId).toBe("d-jane");
  });

  it("starts a new deal for someone whose only deal was lost", async () => {
    seedDeal({ stageId: "s5", status: "LOST" });
    await applyAppointment(appointment(), META, NOW);
    expect(rows("salesDeal")).toHaveLength(2);
    expect(one("salesDeal", "d-jane")).toMatchObject({ stageId: "s5", status: "LOST" });
    const fresh = rows("salesDeal").find((deal) => deal.id !== "d-jane");
    expect(fresh).toMatchObject({ stageId: "s3", status: "OPEN" });
    expect(meetings()[0].dealId).toBe(fresh?.id);
  });

  it("ignores a deleted deal and a deal in another pipeline", async () => {
    seedDeal({ id: "d-gone", stageId: "s2", archivedAt: new Date("2026-11-11T12:00:00Z") });
    seedDeal({ id: "d-dm", pipelineId: "p-dm", stageId: "dm-demo" });
    await applyAppointment(appointment(), META, NOW);
    expect(one("salesDeal", "d-gone").stageId).toBe("s2");
    expect(one("salesDeal", "d-dm").stageId).toBe("dm-demo");
    const fresh = rows("salesDeal").filter((deal) => !["d-gone", "d-dm"].includes(String(deal.id)));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toMatchObject({ pipelineId: "p-nmm", stageId: "s3" });
  });
});

describe("finding the pipeline and the stages by name", () => {
  it("matches capitals, spaces and punctuation the way the import does", async () => {
    one("salesPipeline", "p-nmm").name = "new-mover  MAIL";
    one("salesStage", "s3").name = "demo scheduled";
    await applyAppointment(appointment(), META, NOW);
    expect(rows("salesDeal")[0]).toMatchObject({ pipelineId: "p-nmm", stageId: "s3" });
  });

  it("ignores an archived pipeline and an archived stage of the same name", async () => {
    fake.seed("salesPipeline", { id: "p-old", key: "old", name: "New Mover Mail", kind: "SALES", position: 9, archivedAt: new Date("2026-01-01T00:00:00Z") });
    fake.seed("salesStage", { id: "old-demo", pipelineId: "p-nmm", key: "old-demo", name: "Demo Scheduled", position: 0, isWon: false, isLost: false, requiresValue: false, isNoShow: false, archivedAt: new Date("2026-01-01T00:00:00Z") });
    await applyAppointment(appointment(), META, NOW);
    expect(rows("salesDeal")[0]).toMatchObject({ pipelineId: "p-nmm", stageId: "s3" });
  });

  it.each([
    ["the pipeline is gone", () => { one("salesPipeline", "p-nmm").archivedAt = new Date(); }, /New Mover Mail/],
    ["the Demo Scheduled stage is gone", () => { one("salesStage", "s3").archivedAt = new Date(); }, /Demo Scheduled/],
  ])("refuses loudly, and writes nothing, when %s", async (_label, breakIt, message) => {
    breakIt();
    const before = snapshot();
    await expect(applyAppointment(appointment(), META, NOW)).rejects.toThrow(message);
    expect(snapshot()).toBe(before);
  });

  it("refuses loudly when the No Show/Cancel stage is gone, for a cancel", async () => {
    seedJane();
    seedDeal({ stageId: "s3" });
    await applyAppointment(appointment(), META, NOW);
    one("salesStage", "s4").archivedAt = new Date();
    await expect(applyAppointment(appointment({ event: "cancelled" }), META, NOW)).rejects.toThrow(/No Show\/Cancel/);
  });
});

describe("the same booking sent twice", () => {
  it("makes one meeting, and the repeat writes nothing", async () => {
    const first = await applyAppointment(appointment(), META, NOW);
    const after = snapshot();
    const second = await applyAppointment(appointment(), META, new Date(NOW.getTime() + 60_000));

    expect(meetings()).toHaveLength(1);
    expect(second).toMatchObject({ outcome: "unchanged", activityId: (first as { activityId: string }).activityId });
    expect(snapshot()).toBe(after);
  });

  it("does not touch the stage on a repeat, even after someone moved the deal", async () => {
    await applyAppointment(appointment(), META, NOW);
    const deal = rows("salesDeal")[0];
    deal.stageId = "s1";
    await applyAppointment(appointment(), META, NOW);
    expect(deal.stageId).toBe("s1");
    expect(meetings()).toHaveLength(1);
  });

  it("answers a repeat for an appointment that was already completed with no change", async () => {
    await applyAppointment(appointment(), META, NOW);
    await applyAppointment(appointment({ event: "completed" }), META, NOW);
    const after = snapshot();
    expect((await applyAppointment(appointment(), META, NOW)).outcome).toBe("unchanged");
    expect(snapshot()).toBe(after);
  });

  it("moves the one meeting when the same appointment comes with a new time, and says so in History", async () => {
    await applyAppointment(appointment(), META, NOW);
    const result = await applyAppointment(appointment({ start: LATER }), META, NOW);

    expect(result).toMatchObject({ outcome: "rescheduled" });
    expect(meetings()).toHaveLength(1);
    expect(meetings()[0].dueAt).toEqual(LATER);
    expect(audits("SalesDeal", "activity_rescheduled")).toHaveLength(1);
    expect(audits("SalesDeal", "activity_rescheduled")[0]).toMatchObject({
      actorType: "WEBHOOK",
      after: { type: "MEETING", subject: "Demo with Ben Smith", dueAt: LATER.toISOString(), hasTime: true },
    });
    expect(audits("SalesActivity", "rescheduled")).toHaveLength(1);
    expect(audits("SalesDeal", "activity_added").filter((row) => (row.after as Row).type === "MEETING")).toHaveLength(1);
  });

  it("brings a cancelled meeting back, and the deal back to Demo Scheduled, when the same appointment is booked again", async () => {
    await applyAppointment(appointment(), META, NOW);
    await applyAppointment(appointment({ event: "cancelled" }), META, NOW);
    expect(rows("salesDeal")[0].stageId).toBe("s4");
    expect(meetings()[0].archivedAt).not.toBeNull();

    const result = await applyAppointment(appointment({ start: LATER }), META, new Date(NOW.getTime() + 3_600_000));
    expect(result).toMatchObject({ outcome: "rescheduled" });
    expect(meetings()).toHaveLength(1);
    expect(meetings()[0]).toMatchObject({ archivedAt: null, dueAt: LATER });
    expect(rows("salesDeal")[0].stageId).toBe("s3");
  });
});

describe("the host", () => {
  it("is found by email, whatever the capitals", async () => {
    await applyAppointment(appointment({ hostEmail: "BEN@Venture.TEST", hostName: "ben" }), META, NOW);
    expect(meetings()[0].ownerId).toBe("m-ben");
  });

  it("is found by name when only a name is sent, ignoring capitals, spaces and punctuation", async () => {
    await applyAppointment(appointment({ hostEmail: null, hostName: "ROBERT  jones." }), META, NOW);
    expect(meetings()[0].ownerId).toBe("m-rob");
    expect(meetings()[0].subject).toBe("Demo with ROBERT jones.");
  });

  it("is found by email first even when the name is someone else's", async () => {
    await applyAppointment(appointment({ hostEmail: "robert@venture.test", hostName: "Ben Smith" }), META, NOW);
    expect(meetings()[0].ownerId).toBe("m-rob");
    expect(meetings()[0].subject).toBe("Demo with Ben Smith");
  });

  it("uses the team member's name when only an email is sent and it matches", async () => {
    await applyAppointment(appointment({ hostName: null, hostEmail: "ben@venture.test" }), META, NOW);
    expect(meetings()[0]).toMatchObject({ ownerId: "m-ben", subject: "Demo with Ben Smith" });
  });

  it("when nobody matches, keeps the name in the title and gives the meeting to the deal owner", async () => {
    await applyAppointment(appointment({ hostName: "Dana Outside", hostEmail: "dana@elsewhere.test" }), META, NOW);
    expect(meetings()[0]).toMatchObject({ subject: "Demo with Dana Outside", ownerId: "m-owner" });
    expect(rows("salesDeal")[0].ownerId).toBe("m-owner");
    expect(rows("salesLead")[0].ownerId).toBe("m-owner");
  });

  it("treats a team member without Sales access as no match", async () => {
    await applyAppointment(appointment({ hostName: "Casey Outside", hostEmail: "casey@venture.test" }), META, NOW);
    expect(meetings()[0]).toMatchObject({ subject: "Demo with Casey Outside", ownerId: "m-owner" });
  });

  it("does not guess between two team members with the same name", async () => {
    fake.seed("teamMember", { id: "m-ben2", name: "Ben Smith", email: "ben.two@venture.test", isAdmin: false, canUseSales: true });
    await applyAppointment(appointment({ hostEmail: null }), META, NOW);
    expect(meetings()[0].ownerId).toBe("m-owner");
  });

  it("names the host by the email when only an unknown email is sent", async () => {
    await applyAppointment(appointment({ hostName: null, hostEmail: "dana@elsewhere.test" }), META, NOW);
    expect(meetings()[0]).toMatchObject({ subject: "Demo with dana@elsewhere.test", ownerId: "m-owner" });
  });

  it("titles the meeting plain Demo when no host is sent at all", async () => {
    await applyAppointment(appointment({ hostName: null, hostEmail: null }), META, NOW);
    expect(meetings()[0]).toMatchObject({ subject: "Demo", ownerId: "m-owner" });
  });

  it("never changes the owner of an existing deal or lead, whoever the host is", async () => {
    seedJane();
    seedDeal({ stageId: "s1", ownerId: "m-rob" });
    await applyAppointment(appointment(), META, NOW);
    expect(one("salesDeal", "d-jane").ownerId).toBe("m-rob");
    expect(audits("SalesDeal", "owner_changed")).toHaveLength(0);
  });
});

describe("a cancelled appointment", () => {
  beforeEach(async () => {
    await applyAppointment(appointment(), META, NOW);
  });

  const later = new Date("2026-11-28T15:00:00Z");

  it("closes the meeting, says so in History, and sends the deal to No Show/Cancel", async () => {
    const result = await applyAppointment(appointment({ event: "cancelled", start: null }), META, later);

    expect(result).toMatchObject({ outcome: "cancelled" });
    expect(meetings()[0]).toMatchObject({ archivedAt: later, doneAt: null });
    expect(String(meetings()[0].note)).toMatch(/Cancelled in HighLevel/);
    const dealId = String(rows("salesDeal")[0].id);
    expect(rows("salesDeal")[0]).toMatchObject({ stageId: "s4", stageEnteredAt: later });
    expect(audits("SalesDeal", "activity_cancelled")).toHaveLength(1);
    expect(audits("SalesDeal", "activity_cancelled")[0]).toMatchObject({
      entityId: dealId,
      actorType: "WEBHOOK",
      after: { type: "MEETING", subject: "Demo with Ben Smith" },
    });
    expect(audits("SalesDeal", "stage_changed").at(-1)).toMatchObject({
      actorType: "WEBHOOK",
      before: { stageId: "s3", stageName: "Demo Scheduled" },
      after: { stageId: "s4", stageName: "No Show/Cancel" },
    });
    expect(audits("SalesActivity", "cancelled")).toHaveLength(1);
  });

  it("adds the No Show reschedule call, as the app's own stage rule does", async () => {
    await applyAppointment(appointment({ event: "cancelled" }), META, later);
    const calls = rows("salesActivity").filter((row) => row.createdBy === "rule:no-show");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ subject: "Reschedule the missed demo", dealId: rows("salesDeal")[0].id, ownerId: "m-owner" });
  });

  it("does nothing the second time", async () => {
    await applyAppointment(appointment({ event: "cancelled" }), META, later);
    const after = snapshot();
    const again = await applyAppointment(appointment({ event: "cancelled" }), META, new Date(later.getTime() + 60_000));
    expect(again.outcome).toBe("unchanged");
    expect(snapshot()).toBe(after);
  });

  it.each([
    ["Proposal Sent", "s5", "OPEN"],
    ["Follow-Up", "s6", "OPEN"],
    ["a won deal", "s7", "WON"],
    ["a lost deal", "s5", "LOST"],
  ])("never moves a deal that is further along or closed: %s", async (_label, stageId, status) => {
    Object.assign(rows("salesDeal")[0], { stageId, status });
    await applyAppointment(appointment({ event: "cancelled" }), META, later);
    expect(rows("salesDeal")[0]).toMatchObject({ stageId, status });
    expect(meetings()[0].archivedAt).toEqual(later);
    expect(audits("SalesDeal", "stage_changed")).toHaveLength(0);
    expect(rows("salesActivity").filter((row) => row.createdBy === "rule:no-show")).toHaveLength(0);
  });

  it("leaves the deal where it is when another HighLevel meeting on it is still coming up", async () => {
    await applyAppointment(appointment({ appointmentId: "appt-2", start: LATER }), META, NOW);
    await applyAppointment(appointment({ event: "cancelled" }), META, later);
    expect(meetings().find((row) => row.ghlAppointmentId === "appt-1")?.archivedAt).toEqual(later);
    expect(meetings().find((row) => row.ghlAppointmentId === "appt-2")?.archivedAt).toBeNull();
    expect(rows("salesDeal")[0].stageId).toBe("s3");
  });

  it("still moves the deal when the other HighLevel meeting is already over", async () => {
    await applyAppointment(appointment({ appointmentId: "appt-2", start: new Date("2026-11-20T15:00:00Z") }), META, NOW);
    await applyAppointment(appointment({ event: "cancelled" }), META, later);
    expect(rows("salesDeal")[0].stageId).toBe("s4");
  });

  it("leaves a meeting that was already completed alone", async () => {
    await applyAppointment(appointment({ event: "completed" }), META, later);
    const after = snapshot();
    expect((await applyAppointment(appointment({ event: "cancelled" }), META, later)).outcome).toBe("unchanged");
    expect(snapshot()).toBe(after);
  });
});

describe("a no-show", () => {
  const later = new Date("2026-12-02T21:00:00Z");

  beforeEach(async () => {
    await applyAppointment(appointment(), META, NOW);
  });

  it("marks the meeting missed the way the app's own missed-meeting rule does, and sends the deal to No Show/Cancel", async () => {
    const result = await applyAppointment(appointment({ event: "no_show" }), META, later);

    expect(result).toMatchObject({ outcome: "no_show" });
    expect(meetings()[0]).toMatchObject({ archivedAt: later, doneAt: null });
    expect(String(meetings()[0].note)).toMatch(/no-show in HighLevel/i);
    expect(audits("SalesDeal", "activity_missed")).toHaveLength(1);
    expect(audits("SalesDeal", "activity_missed")[0]).toMatchObject({ actorType: "WEBHOOK", after: { type: "MEETING", subject: "Demo with Ben Smith" } });
    expect(rows("salesDeal")[0].stageId).toBe("s4");
    expect(audits("SalesActivity", "no_show")).toHaveLength(1);
    expect(rows("salesActivity").filter((row) => row.createdBy === "rule:no-show")).toHaveLength(1);
  });

  it("does nothing the second time", async () => {
    await applyAppointment(appointment({ event: "no_show" }), META, later);
    const after = snapshot();
    expect((await applyAppointment(appointment({ event: "no_show" }), META, later)).outcome).toBe("unchanged");
    expect(snapshot()).toBe(after);
  });

  it("never moves a deal that is further along", async () => {
    rows("salesDeal")[0].stageId = "s5";
    await applyAppointment(appointment({ event: "no_show" }), META, later);
    expect(rows("salesDeal")[0].stageId).toBe("s5");
    expect(meetings()[0].archivedAt).toEqual(later);
  });
});

describe("a completed appointment", () => {
  const later = new Date("2026-12-02T20:00:00Z");

  beforeEach(async () => {
    await applyAppointment(appointment(), META, NOW);
  });

  it("ticks the meeting done and leaves the stage alone", async () => {
    const result = await applyAppointment(appointment({ event: "completed" }), META, later);

    expect(result).toMatchObject({ outcome: "completed" });
    expect(meetings()[0]).toMatchObject({ doneAt: later, archivedAt: null });
    expect(rows("salesDeal")[0].stageId).toBe("s3");
    expect(audits("SalesDeal", "stage_changed")).toHaveLength(0);
    expect(audits("SalesDeal", "activity_done")).toHaveLength(1);
    expect(audits("SalesDeal", "activity_done")[0]).toMatchObject({ actorType: "WEBHOOK", after: { type: "MEETING", subject: "Demo with Ben Smith" } });
    expect(audits("SalesActivity", "completed")).toHaveLength(1);
  });

  it("writes a note naming the event, so the closed meeting says why", async () => {
    const before = meetings()[0].note as string;
    await applyAppointment(appointment({ event: "completed" }), META, later);

    expect(meetings()[0].note).toBe(`${before}\nClosed automatically: the meeting was held (HighLevel marked it completed).`);
  });

  it("adds the line under a note the team already wrote", async () => {
    meetings()[0].note = "Bring the sample piece.";
    await applyAppointment(appointment({ event: "completed" }), META, later);

    expect(meetings()[0].note).toBe("Bring the sample piece.\nClosed automatically: the meeting was held (HighLevel marked it completed).");
  });

  it("does nothing the second time", async () => {
    await applyAppointment(appointment({ event: "completed" }), META, later);
    const after = snapshot();
    expect((await applyAppointment(appointment({ event: "completed" }), META, new Date(later.getTime() + 1000))).outcome).toBe("unchanged");
    expect(snapshot()).toBe(after);
  });

  it("counts a meeting wrongly marked a no-show as done once HighLevel says the person came", async () => {
    await applyAppointment(appointment({ event: "no_show" }), META, later);
    await applyAppointment(appointment({ event: "completed" }), META, new Date(later.getTime() + 60_000));
    expect(meetings()[0]).toMatchObject({ archivedAt: null });
    expect(meetings()[0].doneAt).not.toBeNull();
  });
});

describe("an event for an appointment the app has never seen", () => {
  it.each(["cancelled", "no_show", "completed"] as const)("%s is acknowledged and changes nothing", async (event) => {
    seedJane();
    seedDeal({ stageId: "s3" });
    const before = snapshot();
    const result = await applyAppointment(appointment({ event, appointmentId: "never-booked" }), META, NOW);
    expect(result).toMatchObject({ outcome: "ignored" });
    expect(snapshot()).toBe(before);
  });

  it("takes only the appointment's lock, not the contact's", async () => {
    await applyAppointment(appointment({ event: "cancelled" }), META, NOW);
    expect(fake.locks).toEqual(["appointment:appt-1"]);
  });
});

describe("the appointment limit", () => {
  const webhookMeeting = (at: Date, entityId: string): Row => ({
    actorType: "WEBHOOK",
    entityType: "SalesActivity",
    entityId,
    action: "booked",
    at,
  });
  const seedMany = (count: number, at: Date, make = webhookMeeting) => {
    for (let i = 0; i < count; i++) fake.seed("salesAuditLog", { id: `log-${at.getTime()}-${i}-${fake.tables.salesAuditLog.length}`, ...make(at, `a-${i}`) });
  };

  it("is 600 in ten minutes and 20,000 in a day, apart from the lead limits", () => {
    expect(APPOINTMENT_BURST_LIMIT).toBe(600);
    expect(APPOINTMENT_DAILY_LIMIT).toBe(20_000);
  });

  it("is clear below the limits", async () => {
    seedMany(APPOINTMENT_BURST_LIMIT - 1, new Date(NOW.getTime() - 60_000));
    expect(await appointmentLimitHit(NOW)).toBeNull();
  });

  it("trips the burst limit at 600 in ten minutes", async () => {
    seedMany(APPOINTMENT_BURST_LIMIT, new Date(NOW.getTime() - 5 * 60_000));
    expect(await appointmentLimitHit(NOW)).toBe("burst");
  });

  it("does not count what is older than ten minutes toward the burst", async () => {
    seedMany(APPOINTMENT_BURST_LIMIT, new Date(NOW.getTime() - 11 * 60_000));
    expect(await appointmentLimitHit(NOW)).toBeNull();
  });

  it("trips the daily limit at 20,000 in a day", async () => {
    seedMany(APPOINTMENT_DAILY_LIMIT, new Date(NOW.getTime() - 3 * 3_600_000));
    expect(await appointmentLimitHit(NOW)).toBe("daily");
  });

  it("counts only meetings the webhook changed: not leads, not a person's edits", async () => {
    seedMany(APPOINTMENT_BURST_LIMIT, new Date(NOW.getTime() - 60_000), (at, entityId) => ({ actorType: "WEBHOOK", entityType: "SalesLead", entityId, action: "created", at }));
    seedMany(APPOINTMENT_BURST_LIMIT, new Date(NOW.getTime() - 60_000), (at, entityId) => ({ actorType: "USER", entityType: "SalesActivity", entityId, action: "booked", at }));
    expect(await appointmentLimitHit(NOW)).toBeNull();
  });

  it("is not tripped by the lead limit: 60 new leads in ten minutes leave appointments open", async () => {
    seedMany(60, new Date(NOW.getTime() - 60_000), (at, entityId) => ({ actorType: "WEBHOOK", entityType: "SalesLead", entityId, action: "created", at }));
    expect(await appointmentLimitHit(NOW)).toBeNull();
  });
});

describe("the appointment limit alert", () => {
  beforeEach(() => {
    fake.seed("teamMember", { id: "m-admin", name: "Ada Admin", email: "ada@venture.test", isAdmin: true, canUseSales: true });
    holder.notification.findFirst.mockResolvedValue(null);
    holder.notification.createMany.mockResolvedValue({ count: 1 });
  });

  it("tells every admin in the app, naming appointments and the limit", async () => {
    await alertAdminsOfAppointmentLimit("burst", NOW);
    expect(holder.notification.createMany).toHaveBeenCalledTimes(1);
    const { data } = holder.notification.createMany.mock.calls[0][0] as { data: Row[] };
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ recipientId: "m-admin", type: "BOT_ALERT", entityType: "LeadLink", entityId: "appointment-burst" });
    expect(String(data[0].message)).toMatch(/appointment/i);
    expect(String(data[0].message)).toContain("600");
  });

  it("says 20,000 for the daily limit", async () => {
    await alertAdminsOfAppointmentLimit("daily", NOW);
    const { data } = holder.notification.createMany.mock.calls[0][0] as { data: Row[] };
    expect(String(data[0].message)).toMatch(/20,000/);
  });

  it("tells them at most once an hour for each limit, apart from the lead limit's own alert", async () => {
    holder.notification.findFirst.mockResolvedValue({ id: "n1" });
    await alertAdminsOfAppointmentLimit("burst", NOW);
    expect(holder.notification.createMany).not.toHaveBeenCalled();
    const where = holder.notification.findFirst.mock.calls[0][0].where as Row;
    expect(where).toMatchObject({ type: "BOT_ALERT", entityType: "LeadLink", entityId: "appointment-burst" });
  });

  it("never fails the request that raised it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    holder.notification.findFirst.mockRejectedValue(new Error("database down"));
    await expect(alertAdminsOfAppointmentLimit("burst", NOW)).resolves.toBeUndefined();
    warn.mockRestore();
  });
});
