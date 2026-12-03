import { parseAppointmentTime, resolveZone } from "@/lib/sales/appointment-time";
import { DEAL_SOURCES } from "@/lib/sales/constants";
import { addDaysToDateString } from "@/lib/utils";

// Reading what HighLevel's workflow sends when a lead opts in. HighLevel's
// payload shape depends on how each workflow is set up (its default fields sit
// at the top level, the ones typed in "Custom Data" under `customData`, the
// contact under `contact`) and the same field gets spelled many ways, so every
// key is matched by its lower-case letters and digits only. Pure and
// client-safe: no database, no server-only imports.

export type LeadIntake = {
  ghlContactId: string | null;
  personName: string | null;
  email: string | null;
  phone: string | null;
  practiceName: string | null;
  practiceZip: string | null;
  formType: string | null;
};

export type AppointmentEvent = "booked" | "cancelled" | "no_show" | "completed";

/**
 * One appointment event from a HighLevel calendar workflow. `start` is always
 * set on a booking and is read when sent on the others; the contact is the
 * same shape an opt-in has, and only a booking needs it to name someone.
 */
export type AppointmentIntake = {
  event: AppointmentEvent;
  appointmentId: string;
  start: Date | null;
  end: Date | null;
  title: string | null;
  hostName: string | null;
  hostEmail: string | null;
  contact: LeadIntake;
};

export type ParsedIntake =
  | { kind: "lead"; intake: LeadIntake }
  | { kind: "appointment"; appointment: AppointmentIntake }
  | { kind: "ignored"; reason: string }
  | { kind: "invalid"; error: string }
  /** An appointment event that can never work (no appointment id, no start time): answered 400, unlike the old events. */
  | { kind: "rejected"; error: string };

const NAME_MAX = 200;
const EMAIL_MAX = 254;
const PHONE_MAX = 40;
const ZIP_MAX = 20;
const FORM_MAX = 100;
const CONTACT_ID_MAX = 100;
const APPOINTMENT_ID_MAX = 100;
const APPOINTMENT_TITLE_MAX = 200;
const TIME_TEXT_MAX = 100;
/** Fewer digits than this is not a phone number. */
const PHONE_MIN_DIGITS = 7;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const ALIASES = {
  event: ["event"],
  contactId: ["ghlcontactid", "contactid"],
  firstName: ["firstname"],
  lastName: ["lastname"],
  fullName: ["fullname", "name", "contactname"],
  email: ["email", "emailaddress"],
  phone: ["phone", "phonenumber", "mobile", "mobilephone"],
  practiceName: ["practicename", "companyname", "company", "businessname", "practice"],
  practiceZip: ["practicezip", "postalcode", "zip", "zipcode", "practicepostalcode"],
  formType: ["formtype", "formname", "formsource", "form", "contactsource", "source"],
  secret: ["secret"],
  appointmentId: ["appointmentid", "calendarappointmentid"],
  appointmentStart: ["appointmentstart", "appointmentstarttime", "starttime", "start"],
  appointmentEnd: ["appointmentend", "appointmentendtime", "endtime", "end"],
  appointmentTitle: ["appointmenttitle", "calendartitle", "title", "calendarname"],
  timeZone: ["appointmenttimezone", "timezone", "selectedtimezone", "contacttimezone"],
  hostName: ["hostname", "host", "assignedusername", "assignedtoname"],
  hostEmail: ["hostemail", "assigneduseremail", "assignedtoemail"],
} as const;

/** The event names a booking workflow sends, in the spellings people use, and what each means. */
const APPOINTMENT_EVENTS = new Map<string, AppointmentEvent>([
  ["appointment_booked", "booked"],
  ["appointment_cancelled", "cancelled"],
  ["appointment_canceled", "cancelled"],
  ["appointment_no_show", "no_show"],
  ["appointment_noshow", "no_show"],
  ["appointment_completed", "completed"],
]);

type Bag = Map<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The object's keys by their lower-case letters and digits; the first of two spellings wins. */
function bagOf(value: unknown): Bag {
  const bag: Bag = new Map();
  if (!isRecord(value)) return bag;
  for (const [name, entry] of Object.entries(value)) {
    const key = keyOf(name);
    if (!bag.has(key)) bag.set(key, entry);
  }
  return bag;
}

/** The text of a string or a number; anything else (an object, a flag) is not text. Blank is null. */
function textOf(value: unknown): string | null {
  const text = typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** Every alias (in the order given) found in any bag (in the order given) that holds text. */
function pickAll(bags: Bag[], aliases: readonly string[], max?: number): string[] {
  const found: string[] = [];
  for (const alias of aliases) {
    for (const bag of bags) {
      const text = textOf(bag.get(alias));
      if (text) found.push(max ? text.slice(0, max) : text);
    }
  }
  return found;
}

/** The first of `pickAll`, or null. */
function pick(bags: Bag[], aliases: readonly string[], max?: number): string | null {
  return pickAll(bags, aliases, max)[0] ?? null;
}

function bagsOf(body: Record<string, unknown>): { top: Bag; custom: Bag; contact: Bag; search: Bag[] } {
  const top = bagOf(body);
  const custom = bagOf(top.get("customdata"));
  const contact = bagOf(top.get("contact"));
  return { top, custom, contact, search: [top, custom, contact] };
}

/** `customData.secret` (or a top-level `secret`), for senders that cannot set a header. Null when absent. */
export function intakeSecret(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const { top, custom } = bagsOf(body);
  return pick([custom, top], ALIASES.secret);
}

function validEmail(email: string | null): string | null {
  return email && email.length <= EMAIL_MAX && EMAIL_SHAPE.test(email) ? email : null;
}

function validPhone(phone: string | null): string | null {
  if (!phone) return null;
  return phone.replace(/[^0-9]/g, "").length >= PHONE_MIN_DIGITS ? phone.slice(0, PHONE_MAX) : null;
}

const EVENT_LIST =
  "opt_in, get_started, text_reply, appointment_booked, appointment_cancelled, appointment_no_show or appointment_completed";

/** The contact an opt-in or a booking names. `personName` is null when nobody is named; the caller decides if that is allowed. */
function readContact(body: { contact: Bag; search: Bag[] }): LeadIntake {
  const { contact, search } = body;
  const email = validEmail(pick(search, ALIASES.email));
  const phone = validPhone(pick(search, ALIASES.phone));
  const first = pick(search, ALIASES.firstName);
  const last = pick(search, ALIASES.lastName);
  const named = [first, last].filter(Boolean).join(" ") || pick(search, ALIASES.fullName);
  return {
    ghlContactId: pick(search, ALIASES.contactId, CONTACT_ID_MAX) ?? pick([contact], ["id"], CONTACT_ID_MAX),
    personName: (named ?? email ?? phone)?.slice(0, NAME_MAX) ?? null,
    email,
    phone,
    practiceName: pick(search, ALIASES.practiceName, NAME_MAX),
    practiceZip: pick(search, ALIASES.practiceZip, ZIP_MAX),
    formType: pick(search, ALIASES.formType, FORM_MAX),
  };
}

/**
 * An appointment event. The keys sit in Custom Data first, then at the top
 * level, then in the `calendar` block HighLevel adds to a calendar workflow's
 * payload. It always needs the appointment id (that is how a repeat, a cancel
 * and a no-show find the meeting); a booking also needs a start time that
 * reads as a real date and time, and someone to name.
 */
function parseAppointment(event: AppointmentEvent, bags: ReturnType<typeof bagsOf>): ParsedIntake {
  const { top, custom, contact, search } = bags;
  const calendar = bagOf(top.get("calendar"));
  const from = [custom, top, calendar];

  const appointmentId = pick(from, ALIASES.appointmentId, APPOINTMENT_ID_MAX);
  if (!appointmentId) return { kind: "rejected", error: "Send appointment_id with an appointment event." };

  const zone = resolveZone(pick([custom, top, calendar, contact], ALIASES.timeZone));
  // The first value that reads as a time: an unreadable one in Custom Data (a merge field HighLevel did not fill, say) must not hide a good one in the calendar block.
  const readTime = (aliases: readonly string[]) => {
    for (const text of pickAll(from, aliases, TIME_TEXT_MAX)) {
      const time = parseAppointmentTime(text, zone);
      if (time) return time;
    }
    return null;
  };
  const start = readTime(ALIASES.appointmentStart);
  if (event === "booked" && !start) {
    // Says what arrived: HighLevel's workflow history shows this answer, so it is the one place the real text can be seen.
    const sent = pick(from, ALIASES.appointmentStart, TIME_TEXT_MAX);
    return {
      kind: "rejected",
      error: `Send appointment_start as a date and time that can be read, for example 2026-11-30T14:00:00-05:00. Received ${sent ? JSON.stringify(sent) : "nothing"}.`,
    };
  }

  const person = readContact({ contact, search });
  if (event === "booked" && !person.personName && !person.practiceName) {
    return { kind: "rejected", error: "Send a name, an email, a phone number or a practice name with the booking." };
  }

  return {
    kind: "appointment",
    appointment: {
      event,
      appointmentId,
      start,
      end: readTime(ALIASES.appointmentEnd),
      title: pick(from, ALIASES.appointmentTitle, APPOINTMENT_TITLE_MAX),
      hostName: pick(from, ALIASES.hostName, NAME_MAX),
      hostEmail: validEmail(pick(from, ALIASES.hostEmail)),
      contact: person,
    },
  };
}

/**
 * What a HighLevel request is. A new lead needs someone to name: a person, an
 * email, a phone number or a practice. A text reply is acknowledged and left
 * alone. An appointment event is read by `parseAppointment`. Values are
 * trimmed and capped; an email that is not one and a phone number that is too
 * short are dropped rather than refusing the lead.
 */
export function parseLeadIntake(body: unknown): ParsedIntake {
  if (!isRecord(body)) return { kind: "invalid", error: "The request body must be a JSON object." };
  const bags = bagsOf(body);
  const { top, custom, contact, search } = bags;

  const rawEvent = pick([top, custom], ALIASES.event, 40);
  const event = rawEvent ? rawEvent.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") : "opt_in";
  if (event === "text_reply") return { kind: "ignored", reason: "A text reply does not make a lead." };
  const appointmentEvent = APPOINTMENT_EVENTS.get(event);
  if (appointmentEvent) return parseAppointment(appointmentEvent, bags);
  if (event !== "opt_in" && event !== "get_started") {
    return { kind: "invalid", error: `Unknown event. Send ${EVENT_LIST}.` };
  }

  const intake = readContact({ contact, search });
  if (!intake.personName && !intake.practiceName) {
    return { kind: "invalid", error: "Send a name, an email, a phone number or a practice name." };
  }
  return { kind: "lead", intake };
}

/** The Source a lead gets: a referral or direct-inquiry form says so; every other form is the Check Availability form. */
export function leadSourceFor(formType: string | null): (typeof DEAL_SOURCES)[number] {
  const text = (formType ?? "").toLowerCase();
  if (text.includes("referral")) return "Referral";
  if (text.includes("direct")) return "Direct inquiry";
  return "Check Availability form";
}

/** The day after `dateString` that is not a Saturday or Sunday, both "YYYY-MM-DD". */
export function nextBusinessDay(dateString: string): string {
  let day = addDaysToDateString(dateString, 1);
  for (;;) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (weekday !== 0 && weekday !== 6) return day;
    day = addDaysToDateString(day, 1);
  }
}
