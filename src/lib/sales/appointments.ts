import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { SALES_MEMBER_WHERE } from "@/lib/sales/access";
import { recordSalesAudit, type SalesRequestMeta, type SalesSystemActor } from "@/lib/sales/audit";
import { SUBJECT_MAX, WEBHOOK_ACTIVITY_CREATOR } from "@/lib/sales/constants";
import { emailKey, nameKey, phoneKey } from "@/lib/sales/contact-keys";
import { recordDealAudit } from "@/lib/sales/deal-audit";
import { clockTime } from "@/lib/sales/format";
import { convertLeadInTransaction } from "@/lib/sales/lead-convert";
import {
  alertAdminsOnce,
  contactLockNames,
  findOrMakeLead,
  lockNamesInTransaction,
  type IntakeLimit,
} from "@/lib/sales/lead-intake";
import type { AppointmentEvent, AppointmentIntake, LeadIntake } from "@/lib/sales/lead-intake-payload";
import { addStageEntryActivities } from "@/lib/sales/stage-moves";

// What a HighLevel booking event does in the app (the lead link's appointment
// events). A booking puts the person on an open deal in the New Mover Mail
// pipeline at Demo Scheduled (turning their open lead into a deal with the
// app's own convert, or making the lead first when they are new, the way an
// opt-in does) and adds a meeting on the deal for the host. A cancel or a
// no-show closes that meeting and sends the deal to No Show/Cancel. A completed
// event ticks the meeting done. Nothing here changes who owns a deal or a lead:
// the meeting is the host's, the deal stays with its owner.
//
// The meeting keeps the appointment's id (`ghlAppointmentId`, unique), so
// HighLevel sending the same event twice makes one meeting and the repeat
// writes nothing. Each event runs in one transaction that first takes a
// Postgres advisory lock on the appointment (and, for a booking, on the
// contact), so two copies of one event take turns. Every row's history says
// "webhook" made it; nothing is sent anywhere (Sales code never messages a
// shared channel).

const WEBHOOK = { system: "webhook" } as const satisfies SalesSystemActor;

/** Found at run time by name, the way the Pipedrive import finds the pipelines and stages it copies into. */
export const APPOINTMENT_PIPELINE_NAME = "New Mover Mail";
export const BOOKED_STAGE_NAME = "Demo Scheduled";
export const MISSED_STAGE_NAME = "No Show/Cancel";

/** A runaway workflow is stopped after this many appointment changes in this many minutes, or in one day. Apart from the lead limits. */
export const APPOINTMENT_BURST_LIMIT = 600;
export const APPOINTMENT_BURST_MINUTES = 10;
export const APPOINTMENT_DAILY_LIMIT = 20_000;

type Meta = Partial<SalesRequestMeta>;

export type AppointmentResult =
  | { outcome: "booked" | "rescheduled" | "cancelled" | "no_show" | "completed" | "unchanged"; activityId: string; dealId: string | null }
  | { outcome: "ignored"; reason: string };

/**
 * The New Mover Mail pipeline, or one of its stages, is missing or renamed. It
 * is thrown (so the platform answers 500, Sentry records it, and HighLevel
 * retries) instead of answered as a refusal: a booking must not be lost, and
 * once the name is fixed the retry goes through.
 */
export class AppointmentSetupError extends Error {}

const STAGE_SELECT = { id: true, name: true, position: true, isWon: true, isLost: true, isNoShow: true } satisfies Prisma.SalesStageSelect;
type Stage = Prisma.SalesStageGetPayload<{ select: typeof STAGE_SELECT }>;

const DEAL_SELECT = {
  id: true,
  ownerId: true,
  personId: true,
  pipelineId: true,
  status: true,
  archivedAt: true,
  stageId: true,
  stageEnteredAt: true,
  stage: { select: STAGE_SELECT },
} satisfies Prisma.SalesDealSelect;
type Deal = Prisma.SalesDealGetPayload<{ select: typeof DEAL_SELECT }>;

const MEETING_SELECT = {
  id: true,
  subject: true,
  dueAt: true,
  hasTime: true,
  doneAt: true,
  archivedAt: true,
  note: true,
  dealId: true,
  deal: { select: DEAL_SELECT },
} satisfies Prisma.SalesActivitySelect;
type Meeting = Prisma.SalesActivityGetPayload<{ select: typeof MEETING_SELECT }>;

// --- The pipeline and its stages ---

type Pipeline = { id: string; stages: Stage[] };

/** The New Mover Mail pipeline with its live stages, matched by `nameKey` (capitals, spaces and punctuation do not matter). */
async function loadPipeline(tx: Prisma.TransactionClient): Promise<Pipeline> {
  const pipelines = await tx.salesPipeline.findMany({
    where: { archivedAt: null },
    orderBy: { position: "asc" },
    select: { id: true, name: true, stages: { where: { archivedAt: null }, orderBy: { position: "asc" }, select: STAGE_SELECT } },
  });
  const key = nameKey(APPOINTMENT_PIPELINE_NAME);
  const pipeline = pipelines.find((candidate) => nameKey(candidate.name) === key);
  if (!pipeline) throw new AppointmentSetupError(`The pipeline "${APPOINTMENT_PIPELINE_NAME}" was not found in Sales, so the booking could not be saved.`);
  return pipeline;
}

function stageNamed(pipeline: Pipeline, name: string): Stage {
  const key = nameKey(name);
  const stage = pipeline.stages.find((candidate) => nameKey(candidate.name) === key);
  if (!stage) throw new AppointmentSetupError(`The stage "${name}" was not found in "${APPOINTMENT_PIPELINE_NAME}", so the appointment could not be saved.`);
  return stage;
}

// --- Finding the person's deal ---

/** The ways a deal can belong to this contact: the spec's rule, the same as the lead lookup's. */
function dealIdentity(contact: LeadIntake): Prisma.SalesDealWhereInput[] {
  const email = emailKey(contact.email);
  const phone = phoneKey(contact.phone);
  const identity: Prisma.SalesDealWhereInput[] = [];
  if (contact.ghlContactId) identity.push({ convertedFromLead: { ghlContactId: contact.ghlContactId } });
  if (email) identity.push({ person: { emailKey: email } });
  if (phone) identity.push({ person: { phoneKey: phone } });
  if (identity.length === 0) {
    const practice = contact.practiceName ? nameKey(contact.practiceName) : null;
    const person = contact.personName ? nameKey(contact.personName) : null;
    if (practice) identity.push({ organization: { nameKey: practice, zip: contact.practiceZip } });
    else if (person) identity.push({ person: { nameKey: person } });
  }
  return identity;
}

/**
 * The contact's deal in the pipeline: the open one (the most recently changed
 * if there are several), else one already won, which keeps its place and still
 * gets the meeting. A deal that was lost, or deleted, or is in another
 * pipeline, is not theirs for this: they get a new one.
 */
async function findDealForContact(tx: Prisma.TransactionClient, pipelineId: string, contact: LeadIntake): Promise<Deal | null> {
  const identity = dealIdentity(contact);
  if (identity.length === 0) return null;
  for (const status of ["OPEN", "WON"] as const) {
    const deal = await tx.salesDeal.findFirst({
      where: { pipelineId, archivedAt: null, status, OR: identity },
      orderBy: { updatedAt: "desc" },
      select: DEAL_SELECT,
    });
    if (deal) return deal;
  }
  return null;
}

// --- The stage rules ---

/** A deal earlier than Demo Scheduled moves to it; one that is further along, or closed, or already there, stays. A deal in No Show/Cancel moves to it too: this is a new booking after a miss. */
function shouldMoveToDemo(deal: Deal, demo: Stage): boolean {
  if (deal.status !== "OPEN" || deal.archivedAt) return false;
  if (deal.stage.isWon || deal.stage.isLost || deal.stage.id === demo.id) return false;
  return deal.stage.isNoShow || deal.stage.position < demo.position;
}

/** Only a deal that is open, in this pipeline and earlier than No Show/Cancel goes there: never past a proposal, never a closed deal. */
function shouldMoveToMissed(deal: Deal, pipeline: Pipeline, missed: Stage): boolean {
  if (deal.status !== "OPEN" || deal.archivedAt || deal.pipelineId !== pipeline.id) return false;
  if (deal.stage.isWon || deal.stage.isLost || deal.stage.id === missed.id) return false;
  return deal.stage.position < missed.position;
}

/** Moves the deal only while it is still open in the stage it was read in; false when someone else changed it first. */
async function moveDeal(tx: Prisma.TransactionClient, deal: Deal, to: Stage, meta: Meta, now: Date): Promise<boolean> {
  const { count } = await tx.salesDeal.updateMany({
    where: { id: deal.id, status: "OPEN", archivedAt: null, stageId: deal.stageId },
    data: { stageId: to.id, stageEnteredAt: now },
  });
  if (count === 0) return false;
  await recordDealAudit(
    tx,
    WEBHOOK,
    deal.id,
    {
      action: "stage_changed",
      before: { stageId: deal.stageId, stageName: deal.stage.name, stageEnteredAt: deal.stageEnteredAt.toISOString() },
      after: { stageId: to.id, stageName: to.name },
    },
    meta,
  );
  return true;
}

// --- The host and the meeting's words ---

/** The team member the host is: by email first, else by name (only when one person has it). Only someone who can own Sales work counts. */
async function findHost(tx: Prisma.TransactionClient, appt: AppointmentIntake): Promise<{ id: string; name: string } | null> {
  if (!appt.hostEmail && !appt.hostName) return null;
  const members = await tx.teamMember.findMany({ where: SALES_MEMBER_WHERE, select: { id: true, name: true, email: true } });
  const email = emailKey(appt.hostEmail);
  if (email) {
    const byEmail = members.find((member) => emailKey(member.email) === email);
    if (byEmail) return byEmail;
  }
  const name = appt.hostName ? nameKey(appt.hostName) : null;
  if (name) {
    const named = members.filter((member) => nameKey(member.name) === name);
    if (named.length === 1) return named[0];
  }
  return null;
}

/** "Demo with Ben Smith". With no host named, plain "Demo". The host's name stays in the title even when no team member matches. */
function meetingSubject(appt: AppointmentIntake, host: { name: string } | null): string {
  const label = appt.hostName?.replace(/\s+/g, " ").trim() || host?.name || appt.hostEmail;
  return (label ? `Demo with ${label}` : "Demo").slice(0, SUBJECT_MAX);
}

/** The notes on the meeting: where it came from, the calendar's title, who hosts it when no team member matched, and when it ends. */
function meetingNote(appt: AppointmentIntake, host: { name: string } | null): string {
  const lines = ["Booked in HighLevel."];
  if (appt.title) lines.push(`Calendar: ${appt.title}`);
  if (!host && (appt.hostName || appt.hostEmail)) lines.push(`Host: ${[appt.hostName, appt.hostEmail].filter(Boolean).join(", ")}`);
  if (appt.end) lines.push(`Ends at ${clockTime(appt.end)} Eastern.`);
  return lines.join("\n");
}

/** The notes with one more line, e.g. "Cancelled in HighLevel." */
const withLine = (note: string | null, line: string) => (note ? `${note}\n${line}` : line);

// --- History ---

/**
 * The meeting's own record of an event, written against the meeting (not the
 * deal): it is what the appointment limit counts, and a history row nothing
 * else reads. The deal's History has its own readable rows.
 */
async function recordMeetingEvent(
  tx: Prisma.TransactionClient,
  activityId: string,
  action: AppointmentEvent | "rescheduled",
  appt: AppointmentIntake,
  dealId: string | null,
  meta: Meta,
): Promise<void> {
  await recordSalesAudit(
    tx,
    WEBHOOK,
    { entityType: "SalesActivity", entityId: activityId, action, after: { appointmentId: appt.appointmentId, dealId } },
    meta,
  );
}

// --- The events ---

/**
 * Applies one appointment event. See the file's note. Throws
 * `AppointmentSetupError` when New Mover Mail or one of its stages is missing.
 */
export async function applyAppointment(appt: AppointmentIntake, meta: Meta, now: Date): Promise<AppointmentResult> {
  return prisma.$transaction(
    async (tx): Promise<AppointmentResult> => {
      // The appointment's own lock first (a repeat of one event takes turns); a booking also locks the contact, so two bookings for a new contact make one lead.
      const locks = [`appointment:${appt.appointmentId}`];
      if (appt.event === "booked") locks.push(...contactLockNames(appt.contact));
      await lockNamesInTransaction(tx, locks.sort());

      const existing = await tx.salesActivity.findUnique({ where: { ghlAppointmentId: appt.appointmentId }, select: MEETING_SELECT });
      if (appt.event === "booked") return existing ? rebook(tx, appt, existing, meta, now) : book(tx, appt, meta, now);
      if (!existing) return { outcome: "ignored", reason: "No meeting is saved for that appointment id." };
      return appt.event === "completed" ? complete(tx, appt, existing, meta, now) : close(tx, appt, existing, meta, now);
    },
    // A request queued behind another for the same appointment or contact waits inside this limit, so it is generous.
    { timeout: 20_000 },
  );
}

/** A booking for an appointment not seen before: the deal, then the meeting. */
async function book(tx: Prisma.TransactionClient, appt: AppointmentIntake, meta: Meta, now: Date): Promise<AppointmentResult> {
  const start = appt.start;
  if (!start) throw new Error("A booking needs a start time.");
  const pipeline = await loadPipeline(tx);
  const demo = stageNamed(pipeline, BOOKED_STAGE_NAME);

  let deal = await findDealForContact(tx, pipeline.id, appt.contact);
  if (deal) {
    if (shouldMoveToDemo(deal, demo)) await moveDeal(tx, deal, demo, meta, now);
  } else {
    // No deal yet: their open lead (or a new one, made the way an opt-in is) becomes one, at Demo Scheduled.
    const lead = await findOrMakeLead(tx, appt.contact, meta, now);
    const converted = await convertLeadInTransaction(tx, WEBHOOK, lead.leadId, { pipelineId: pipeline.id, stageId: demo.id }, meta, now);
    if (!converted.ok) throw new Error(`The booking could not turn the lead into a deal: ${converted.error}`);
    deal = await tx.salesDeal.findUnique({ where: { id: converted.deal.id }, select: DEAL_SELECT });
    if (!deal) throw new Error("The deal made from the lead could not be read back.");
  }

  const host = await findHost(tx, appt);
  const subject = meetingSubject(appt, host);
  const meeting = await tx.salesActivity.create({
    data: {
      type: "MEETING",
      subject,
      dueAt: start,
      hasTime: true,
      // The host's meeting; with no match, the deal owner's. Never changes who owns the deal.
      ownerId: host?.id ?? deal.ownerId,
      dealId: deal.id,
      personId: deal.personId,
      note: meetingNote(appt, host),
      createdBy: WEBHOOK_ACTIVITY_CREATOR,
      ghlAppointmentId: appt.appointmentId,
    },
    select: { id: true },
  });
  await recordDealAudit(
    tx,
    WEBHOOK,
    deal.id,
    {
      action: "activity_added",
      after: { activityId: meeting.id, type: "MEETING", subject, dueAt: start.toISOString(), hasTime: true, createdBy: WEBHOOK_ACTIVITY_CREATOR },
    },
    meta,
  );
  await recordMeetingEvent(tx, meeting.id, "booked", appt, deal.id, meta);
  return { outcome: "booked", activityId: meeting.id, dealId: deal.id };
}

/**
 * The same appointment booked again. The same time and still open is a repeat
 * (HighLevel retried): nothing is written. A new time, or a meeting that was
 * cancelled or marked a no-show, moves the one meeting to the new time and
 * brings it back; a meeting already done is left alone.
 */
async function rebook(
  tx: Prisma.TransactionClient,
  appt: AppointmentIntake,
  meeting: Meeting,
  meta: Meta,
  now: Date,
): Promise<AppointmentResult> {
  const start = appt.start;
  if (!start) throw new Error("A booking needs a start time.");
  const unchanged: AppointmentResult = { outcome: "unchanged", activityId: meeting.id, dealId: meeting.dealId };
  if (meeting.doneAt) return unchanged;
  if (!meeting.archivedAt && meeting.dueAt.getTime() === start.getTime()) return unchanged;

  const { count } = await tx.salesActivity.updateMany({
    where: { id: meeting.id, doneAt: null },
    data: { dueAt: start, hasTime: true, archivedAt: null },
  });
  if (count === 0) return unchanged;

  const deal = meeting.deal;
  if (deal) {
    await recordDealAudit(
      tx,
      WEBHOOK,
      deal.id,
      { action: "activity_rescheduled", after: { activityId: meeting.id, type: "MEETING", subject: meeting.subject, dueAt: start.toISOString(), hasTime: true } },
      meta,
    );
    // A cancelled meeting that is booked again puts the deal back where a booked demo belongs.
    const pipeline = await loadPipeline(tx);
    const demo = stageNamed(pipeline, BOOKED_STAGE_NAME);
    if (deal.pipelineId === pipeline.id && shouldMoveToDemo(deal, demo)) await moveDeal(tx, deal, demo, meta, now);
  }
  await recordMeetingEvent(tx, meeting.id, "rescheduled", appt, meeting.dealId, meta);
  return { outcome: "rescheduled", activityId: meeting.id, dealId: meeting.dealId };
}

/**
 * A cancel or a no-show: the meeting is closed (archived, the way the app's
 * own missed-meeting rule closes one, with the History line saying cancelled or
 * missed) and its deal goes to No Show/Cancel, with the reschedule call that
 * stage always adds. A meeting already closed or done is left alone. The deal
 * stays put when it is further along or closed, and while another HighLevel
 * meeting on it is still coming up (a cancel and a re-book of one visit).
 */
async function close(
  tx: Prisma.TransactionClient,
  appt: AppointmentIntake,
  meeting: Meeting,
  meta: Meta,
  now: Date,
): Promise<AppointmentResult> {
  const cancelled = appt.event === "cancelled";
  const unchanged: AppointmentResult = { outcome: "unchanged", activityId: meeting.id, dealId: meeting.dealId };
  if (meeting.doneAt || meeting.archivedAt) return unchanged;

  const { count } = await tx.salesActivity.updateMany({
    where: { id: meeting.id, doneAt: null, archivedAt: null },
    data: { archivedAt: now, note: withLine(meeting.note, cancelled ? "Cancelled in HighLevel." : "Marked a no-show in HighLevel.") },
  });
  if (count === 0) return unchanged;

  const deal = meeting.deal;
  if (deal) {
    await recordDealAudit(
      tx,
      WEBHOOK,
      deal.id,
      { action: cancelled ? "activity_cancelled" : "activity_missed", after: { activityId: meeting.id, type: "MEETING", subject: meeting.subject } },
      meta,
    );

    const pipeline = await loadPipeline(tx);
    const missed = stageNamed(pipeline, MISSED_STAGE_NAME);
    if (shouldMoveToMissed(deal, pipeline, missed)) {
      const another = await tx.salesActivity.count({
        where: {
          dealId: deal.id,
          type: "MEETING",
          doneAt: null,
          archivedAt: null,
          ghlAppointmentId: { not: null },
          id: { not: meeting.id },
          dueAt: { gte: now },
        },
      });
      if (another === 0 && (await moveDeal(tx, deal, missed, meta, now))) {
        await addStageEntryActivities(tx, deal, missed, now);
      }
    }
  }
  await recordMeetingEvent(tx, meeting.id, appt.event, appt, meeting.dealId, meta);
  return { outcome: cancelled ? "cancelled" : "no_show", activityId: meeting.id, dealId: meeting.dealId };
}

/** A completed appointment: the meeting is ticked done (also one closed as a no-show, once HighLevel says they came). The stage is not touched. */
async function complete(
  tx: Prisma.TransactionClient,
  appt: AppointmentIntake,
  meeting: Meeting,
  meta: Meta,
  now: Date,
): Promise<AppointmentResult> {
  if (meeting.doneAt) return { outcome: "unchanged", activityId: meeting.id, dealId: meeting.dealId };
  const { count } = await tx.salesActivity.updateMany({
    where: { id: meeting.id, doneAt: null },
    data: { doneAt: now, archivedAt: null, note: withLine(meeting.note, "Closed automatically: the meeting was held (HighLevel marked it completed).") },
  });
  if (count === 0) return { outcome: "unchanged", activityId: meeting.id, dealId: meeting.dealId };

  if (meeting.deal) {
    await recordDealAudit(
      tx,
      WEBHOOK,
      meeting.deal.id,
      { action: "activity_done", after: { activityId: meeting.id, type: "MEETING", subject: meeting.subject } },
      meta,
    );
  }
  await recordMeetingEvent(tx, meeting.id, "completed", appt, meeting.dealId, meta);
  return { outcome: "completed", activityId: meeting.id, dealId: meeting.dealId };
}

// --- The limit ---

/** Which appointment limit has been reached on meetings the webhook changed (a few minutes, or one day), else null. */
export async function appointmentLimitHit(now: Date): Promise<IntakeLimit | null> {
  const changedSince = (minutes: number) =>
    prisma.salesAuditLog.count({
      where: {
        actorType: "WEBHOOK",
        entityType: "SalesActivity",
        at: { gte: new Date(now.getTime() - minutes * 60_000) },
      },
    });
  const [burst, daily] = await Promise.all([changedSince(APPOINTMENT_BURST_MINUTES), changedSince(24 * 60)]);
  if (burst >= APPOINTMENT_BURST_LIMIT) return "burst";
  if (daily >= APPOINTMENT_DAILY_LIMIT) return "daily";
  return null;
}

const LIMIT_MESSAGES: Record<IntakeLimit, string> = {
  burst: `The HighLevel lead link refused appointment events: more than ${APPOINTMENT_BURST_LIMIT.toLocaleString("en-US")} arrived in ${APPOINTMENT_BURST_MINUTES} minutes. Check HighLevel for a workflow that is looping. The link accepts them again by itself.`,
  daily: `The HighLevel lead link refused appointment events: more than ${APPOINTMENT_DAILY_LIMIT.toLocaleString("en-US")} arrived in one day. If that is real, ask Claude to raise the limit. If not, check HighLevel for a workflow that is looping.`,
};

/** Tells every admin, in the app only, that the link refused appointment events, at most once an hour for each limit. */
export async function alertAdminsOfAppointmentLimit(limit: IntakeLimit, now: Date): Promise<void> {
  await alertAdminsOnce(`appointment-${limit}`, LIMIT_MESSAGES[limit], now);
}
