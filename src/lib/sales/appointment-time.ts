import { APP_TIME_ZONE, zonedDateTime } from "@/lib/utils";

// Reading an appointment's start time out of what a HighLevel workflow sends.
// The same moment arrives as an ISO stamp, as the plain "2026-11-30 14:00:00"
// HighLevel's own payloads use (no zone), or as the date text a merge field
// prints ("Monday, November 30, 2026 2:00 PM"). Read defensively: anything that
// is not clearly one real date and time answers null, never a guess. A time
// with no zone of its own is read in the contact's zone, else Eastern (the
// app's zone). Pure and client-safe: no database, no server-only imports.

const YEAR_MIN = 2000;
const YEAR_MAX = 2100;

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10,
  nov: 11, november: 11, dec: 12, december: 12,
};

/** Zones written as letters after the time: a fixed offset in minutes, or a zone name for the "ET" family. */
const ZONE_WORDS: Record<string, { offsetMinutes: number } | { zone: string }> = {
  utc: { offsetMinutes: 0 },
  gmt: { offsetMinutes: 0 },
  z: { offsetMinutes: 0 },
  est: { offsetMinutes: -300 },
  edt: { offsetMinutes: -240 },
  cst: { offsetMinutes: -360 },
  cdt: { offsetMinutes: -300 },
  mst: { offsetMinutes: -420 },
  mdt: { offsetMinutes: -360 },
  pst: { offsetMinutes: -480 },
  pdt: { offsetMinutes: -420 },
  et: { zone: "America/New_York" },
  ct: { zone: "America/Chicago" },
  mt: { zone: "America/Denver" },
  pt: { zone: "America/Los_Angeles" },
};

/** The zone to read a zoneless time in: the one named if it is a real zone, else Eastern. */
export function resolveZone(zone: string | null | undefined): string {
  const name = zone?.trim();
  if (!name) return APP_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name;
  } catch {
    return APP_TIME_ZONE;
  }
}

type Parts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

const pad = (value: number) => String(value).padStart(2, "0");

/** True when the parts are a real calendar day and clock time (no 30 February, no 25:00). */
function realParts(p: Parts): boolean {
  if (p.year < YEAR_MIN || p.year > YEAR_MAX) return false;
  if (p.hour > 23 || p.minute > 59 || p.second > 59) return false;
  const check = new Date(Date.UTC(p.year, p.month - 1, p.day));
  return check.getUTCFullYear() === p.year && check.getUTCMonth() === p.month - 1 && check.getUTCDate() === p.day;
}

/** The moment the parts name: at a fixed offset, or as a wall clock in `zone`. */
function instantOf(p: Parts, how: { offsetMinutes: number } | { zone: string }): Date | null {
  if (!realParts(p)) return null;
  if ("offsetMinutes" in how) {
    return new Date(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - how.offsetMinutes * 60_000);
  }
  const instant = zonedDateTime(`${p.year}-${pad(p.month)}-${pad(p.day)}`, `${pad(p.hour)}:${pad(p.minute)}`, how.zone);
  return Number.isNaN(instant.getTime()) ? null : new Date(instant.getTime() + p.second * 1000);
}

/** 12-hour clock to 24-hour; null for a clock that cannot exist (13 PM, 0 AM). */
function hour24(hour: number, meridiem: string | undefined): number | null {
  if (!meridiem) return hour;
  if (hour < 1 || hour > 12) return null;
  const pm = meridiem.toLowerCase() === "pm";
  return hour === 12 ? (pm ? 12 : 0) : pm ? hour + 12 : hour;
}

const ISO_SHAPE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;
// The zone after the time is one word ("EST", "(PT)") or GMT/UTC with an offset ("GMT-5", "UTC+05:30").
const TIME = String.raw`(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(?\s*([a-z]{1,4}(?:[+-]\d{1,2}(?::?\d{2})?)?)\s*\)?)?`;
const GMT_OFFSET = /^(?:gmt|utc)([+-])(\d{1,2})(?::?(\d{2}))?$/i;
const US_NUMERIC = new RegExp(String.raw`^(\d{1,2})/(\d{1,2})/(\d{4})\s+${TIME}$`, "i");
const MONTH_FIRST = new RegExp(String.raw`^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\d{4})\s+${TIME}$`, "i");
const DAY_FIRST = new RegExp(String.raw`^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?\s+(\d{4})\s+${TIME}$`, "i");
const WEEKDAY = /^(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/i;

function offsetOf(text: string): { offsetMinutes: number } | null {
  if (text.toUpperCase() === "Z") return { offsetMinutes: 0 };
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(text);
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return { offsetMinutes: match[1] === "-" ? -minutes : minutes };
}

/** A zone after the time ("PST", "ET", "GMT-5"); undefined when there is none, null when it is not one we know. */
function zoneWord(word: string | undefined): { offsetMinutes: number } | { zone: string } | undefined | null {
  if (!word) return undefined;
  const offset = GMT_OFFSET.exec(word);
  if (offset) {
    const hours = Number(offset[2]);
    const minutes = hours * 60 + (offset[3] ? Number(offset[3]) : 0);
    if (hours > 14 || (offset[3] && Number(offset[3]) > 59)) return null;
    return { offsetMinutes: offset[1] === "-" ? -minutes : minutes };
  }
  return ZONE_WORDS[word.toLowerCase()] ?? null;
}

/**
 * The moment `text` names, or null when it is not clearly one. `zone` is where a
 * time with no zone of its own is read (a valid zone name; see `resolveZone`).
 * A date with no time of day is not a start time.
 */
export function parseAppointmentTime(text: string, zone: string): Date | null {
  const raw = text.trim();
  if (raw === "") return null;

  // Epoch milliseconds or seconds, the way a script or an API prints them.
  if (/^\d{13}$/.test(raw) || /^\d{10}$/.test(raw)) {
    const date = new Date(raw.length === 13 ? Number(raw) : Number(raw) * 1000);
    const year = date.getUTCFullYear();
    return year >= YEAR_MIN && year <= YEAR_MAX ? date : null;
  }

  const iso = ISO_SHAPE.exec(raw);
  if (iso) {
    const parts: Parts = { year: +iso[1], month: +iso[2], day: +iso[3], hour: +iso[4], minute: +iso[5], second: iso[6] ? +iso[6] : 0 };
    return instantOf(parts, iso[7] ? (offsetOf(iso[7]) ?? { zone }) : { zone });
  }

  // Date text: drop a leading weekday, commas and "at", and squeeze the spaces.
  const plain = raw
    .replace(WEEKDAY, "")
    .replace(/,|@|\bat\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  let match: RegExpExecArray | null;
  let date: { year: number; month: number; day: number } | null = null;
  let time: RegExpExecArray | null = null;
  if ((match = US_NUMERIC.exec(plain))) {
    date = { year: +match[3], month: +match[1], day: +match[2] };
    time = match;
  } else if ((match = MONTH_FIRST.exec(plain))) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month) date = { year: +match[3], month, day: +match[2] };
    time = match;
  } else if ((match = DAY_FIRST.exec(plain))) {
    const month = MONTHS[match[2].toLowerCase()];
    if (month) date = { year: +match[3], month, day: +match[1] };
    time = match;
  }
  if (!date || !time) return null;

  // The time's groups follow the date's three, in the same place in every shape.
  const hour = hour24(+time[4], time[7]);
  const how = zoneWord(time[8]);
  if (hour === null || how === null) return null;
  return instantOf({ ...date, hour, minute: +time[5], second: time[6] ? +time[6] : 0 }, how ?? { zone });
}
