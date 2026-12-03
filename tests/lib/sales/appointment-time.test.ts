import { describe, expect, it } from "vitest";

import { parseAppointmentTime, resolveZone } from "@/lib/sales/appointment-time";

// Reading the appointment's start time from what HighLevel sends: an ISO
// stamp, the plain "2026-11-30 14:00:00" its payloads use, or the date text a
// merge field prints. A time with no zone of its own is read in the contact's
// zone, else Eastern. Pure, no database.

const iso = (text: string | null) => (text === null ? null : new Date(text).toISOString());
const read = (text: string, zone = "America/New_York") => parseAppointmentTime(text, zone)?.toISOString() ?? null;

describe("resolveZone", () => {
  it("keeps a real zone name and trims it", () => {
    expect(resolveZone(" America/Chicago ")).toBe("America/Chicago");
  });

  it.each([[null], [undefined], [""], ["   "], ["Not/AZone"], ["eastern"]])("falls back to Eastern for %j", (value) => {
    expect(resolveZone(value)).toBe("America/New_York");
  });
});

describe("parseAppointmentTime: stamps that carry their own zone", () => {
  it.each([
    ["2026-11-30T14:00:00Z", "2026-11-30T14:00:00Z"],
    ["2026-11-30T14:00:00.000Z", "2026-11-30T14:00:00Z"],
    ["2026-11-30T14:00:00-05:00", "2026-11-30T19:00:00Z"],
    ["2026-11-30T14:00:00+0100", "2026-11-30T13:00:00Z"],
    ["2026-11-30 14:00:00 +00:00", "2026-11-30T14:00:00Z"],
    ["2026-11-30T14:00-08:00", "2026-11-30T22:00:00Z"],
  ])("%s", (text, expected) => {
    expect(read(text)).toBe(iso(expected));
  });

  it("ignores the contact's zone when the stamp has its own", () => {
    expect(read("2026-11-30T14:00:00Z", "America/Los_Angeles")).toBe(iso("2026-11-30T14:00:00Z"));
  });
});

describe("parseAppointmentTime: a time with no zone", () => {
  it("reads it in Eastern by default, in winter", () => {
    expect(read("2026-11-30 14:00:00")).toBe(iso("2026-11-30T19:00:00Z"));
  });

  it("reads it in Eastern by default, in summer time", () => {
    expect(read("2026-07-15 14:00")).toBe(iso("2026-07-15T18:00:00Z"));
  });

  it("reads it in the contact's zone when there is one", () => {
    expect(read("2026-11-30T14:00:00", "America/Los_Angeles")).toBe(iso("2026-11-30T22:00:00Z"));
  });

  it("gets the clock change right on the day it happens", () => {
    // US clocks went back on 2026-11-01: 9:30 AM that morning is Eastern Standard Time.
    expect(read("2026-11-01 09:30")).toBe(iso("2026-11-01T14:30:00Z"));
    // And they went forward on 2026-03-08: 9:30 AM that morning is Eastern Daylight Time.
    expect(read("2026-03-08 09:30")).toBe(iso("2026-03-08T13:30:00Z"));
  });
});

describe("parseAppointmentTime: date text", () => {
  it.each([
    ["November 30, 2026 2:00 PM"],
    ["Monday, November 30, 2026 2:00 PM"],
    ["Mon, Nov 30, 2026 at 2:00 PM"],
    ["Nov 30 2026 2:00pm"],
    ["30 Nov 2026 14:00"],
    ["30 November 2026, 2:00 PM"],
    ["11/30/2026 2:00 PM"],
    ["11/30/2026, 14:00"],
    ["11/30/2026 2:00:00 PM"],
    ["  November 30th, 2026   2:00 PM  "],
  ])("reads %j as 2 PM Eastern", (text) => {
    expect(read(text)).toBe(iso("2026-11-30T19:00:00Z"));
  });

  it("reads 12 AM as midnight and 12 PM as noon", () => {
    expect(read("November 30, 2026 12:00 AM")).toBe(iso("2026-11-30T05:00:00Z"));
    expect(read("November 30, 2026 12:00 PM")).toBe(iso("2026-11-30T17:00:00Z"));
  });

  it("uses a zone named at the end of the text", () => {
    expect(read("Nov 30, 2026 2:00 PM PST")).toBe(iso("2026-11-30T22:00:00Z"));
    expect(read("Jul 15, 2026 2:00 PM EDT")).toBe(iso("2026-07-15T18:00:00Z"));
    expect(read("Nov 30, 2026 2:00 PM UTC")).toBe(iso("2026-11-30T14:00:00Z"));
    expect(read("Nov 30, 2026 2:00 PM CT")).toBe(iso("2026-11-30T20:00:00Z"));
  });

  it("refuses a zone word it does not know", () => {
    expect(read("Nov 30, 2026 2:00 PM BANANA")).toBeNull();
  });

  it.each([
    ["Nov 30, 2026 2:00 PM (EST)", "2026-11-30T19:00:00Z"],
    ["Mon, Nov 30, 2026 2:00 PM (PT)", "2026-11-30T22:00:00Z"],
    ["Nov 30, 2026 2:00 PM GMT-5", "2026-11-30T19:00:00Z"],
    ["Nov 30, 2026 2:00 PM GMT-05:00", "2026-11-30T19:00:00Z"],
    ["Nov 30, 2026 2:00 PM UTC+1", "2026-11-30T13:00:00Z"],
    ["11/30/2026 2:00 PM (UTC)", "2026-11-30T14:00:00Z"],
  ])("reads a zone written in brackets or as an offset: %s", (text, expected) => {
    expect(read(text)).toBe(iso(expected));
  });

  it("refuses an offset that cannot exist", () => {
    expect(read("Nov 30, 2026 2:00 PM GMT-25")).toBeNull();
    expect(read("Nov 30, 2026 2:00 PM GMT-5:75")).toBeNull();
  });
});

describe("parseAppointmentTime: epoch numbers", () => {
  it("reads milliseconds and seconds", () => {
    const ms = Date.UTC(2026, 10, 30, 19, 0, 0);
    expect(read(String(ms))).toBe(iso("2026-11-30T19:00:00Z"));
    expect(read(String(ms / 1000))).toBe(iso("2026-11-30T19:00:00Z"));
  });
});

describe("parseAppointmentTime: things that are not a start time", () => {
  it.each([
    [""],
    ["   "],
    ["soon"],
    ["tomorrow at 2"],
    ["2026-11-30"],
    ["November 30, 2026"],
    ["2026-13-01 10:00"],
    ["2026-02-30 10:00"],
    ["2026-11-30 25:00"],
    ["2026-11-30 10:75"],
    ["13/45/2026 10:00 AM"],
    ["Nov 31, 2026 2:00 PM"],
    ["Nov 30, 2026 13:00 PM"],
    ["Nov 30, 2026 0:30 AM"],
    ["1999-01-01 10:00"],
    ["2101-01-01 10:00"],
    ["12345"],
  ])("%j is null", (text) => {
    expect(read(text)).toBeNull();
  });
});
