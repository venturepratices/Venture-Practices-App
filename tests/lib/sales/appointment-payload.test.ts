import { describe, expect, it } from "vitest";

import { parseLeadIntake, type AppointmentIntake } from "@/lib/sales/lead-intake-payload";

// Reading the appointment events a HighLevel workflow posts to the lead link:
// appointment_booked, appointment_cancelled, appointment_no_show and
// appointment_completed. The contact is read the way an opt-in's is; the new
// keys sit in Custom Data (or at the top level, or in HighLevel's own calendar
// block as a backup) and are matched by their letters and digits only. Pure,
// no database.

const BOOKED = {
  event: "appointment_booked",
  contact_id: "c1",
  first_name: "Jane",
  last_name: "Doe",
  email: "jane@example.com",
  phone: "(980) 203-4777",
  customData: {
    appointment_id: "appt-1",
    appointment_start: "2026-11-30T14:00:00-05:00",
    appointment_end: "2026-11-30T14:30:00-05:00",
    appointment_title: "New Mover Mail Demo",
    host_name: "Ben Smith",
    host_email: "Ben@Venture.test",
  },
};

function appointment(body: unknown): AppointmentIntake {
  const result = parseLeadIntake(body);
  if (result.kind !== "appointment") throw new Error(`expected an appointment, got ${JSON.stringify(result)}`);
  return result.appointment;
}

function rejected(body: unknown): string {
  const result = parseLeadIntake(body);
  if (result.kind !== "rejected") throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  return result.error;
}

describe("parseLeadIntake: a booking", () => {
  it("reads the appointment, the host and the contact", () => {
    expect(appointment(BOOKED)).toEqual({
      event: "booked",
      appointmentId: "appt-1",
      start: new Date("2026-11-30T19:00:00Z"),
      end: new Date("2026-11-30T19:30:00Z"),
      title: "New Mover Mail Demo",
      hostName: "Ben Smith",
      hostEmail: "Ben@Venture.test",
      contact: {
        ghlContactId: "c1",
        personName: "Jane Doe",
        email: "jane@example.com",
        phone: "(980) 203-4777",
        practiceName: null,
        practiceZip: null,
        formType: null,
      },
    });
  });

  it("matches the keys by letters and digits, so the usual spellings all work", () => {
    const a = appointment({
      ...BOOKED,
      customData: { "Appointment ID": "x9", "Appointment Start": "2026-11-30T14:00:00-05:00", "Host Name": "Ben Smith", "Host Email": "ben@venture.test" },
    });
    expect(a).toMatchObject({ appointmentId: "x9", hostName: "Ben Smith", hostEmail: "ben@venture.test" });
  });

  it("reads the keys at the top level too", () => {
    const { customData, ...rest } = BOOKED;
    expect(appointment({ ...rest, ...customData })).toMatchObject({ appointmentId: "appt-1", title: "New Mover Mail Demo" });
  });

  it.each(["appointment_booked", "Appointment Booked", "appointment-booked", "APPOINTMENT_BOOKED", " appointment_booked "])(
    "knows the event spelled %j",
    (event) => {
      expect(appointment({ ...BOOKED, event }).event).toBe("booked");
    },
  );

  it.each([
    ["appointment_cancelled", "cancelled"],
    ["appointment_canceled", "cancelled"],
    ["Appointment Cancelled", "cancelled"],
    ["appointment_no_show", "no_show"],
    ["appointment_noshow", "no_show"],
    ["Appointment No-Show", "no_show"],
    ["appointment_completed", "completed"],
  ])("knows the event %j as %s", (event, expected) => {
    expect(appointment({ ...BOOKED, event }).event).toBe(expected);
  });

  it("reads the event from Custom Data as well as the top level", () => {
    const withoutTopLevelEvent = { ...BOOKED, event: undefined };
    expect(appointment({ ...withoutTopLevelEvent, customData: { ...BOOKED.customData, event: "appointment_booked" } }).event).toBe("booked");
  });

  it("makes the end, the title, the host and the email optional", () => {
    const a = appointment({
      ...BOOKED,
      customData: { appointment_id: "appt-1", appointment_start: "2026-11-30T14:00:00-05:00" },
    });
    expect(a).toMatchObject({ end: null, title: null, hostName: null, hostEmail: null });
  });

  it("drops a host email that is not one, and keeps the host name", () => {
    const a = appointment({ ...BOOKED, customData: { ...BOOKED.customData, host_email: "not an email" } });
    expect(a.hostEmail).toBeNull();
    expect(a.hostName).toBe("Ben Smith");
  });

  it("ignores an end time that cannot be read", () => {
    expect(appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_end: "later" } }).end).toBeNull();
  });

  it("reads a number as the appointment id and trims and caps text", () => {
    expect(appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_id: 12345 } }).appointmentId).toBe("12345");
    expect(appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_id: `  ${"a".repeat(300)}  ` } }).appointmentId).toHaveLength(100);
    expect(appointment({ ...BOOKED, customData: { ...BOOKED.customData, host_name: "h".repeat(500) } }).hostName).toHaveLength(200);
    expect(appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_title: "t".repeat(500) } }).title).toHaveLength(200);
  });

  it("reads the practice and ZIP the way an opt-in does, so a new contact can be made", () => {
    const a = appointment({ ...BOOKED, practice_name: "Oak Creek Dental", practice_zip: "28210", form_type: "Referral" });
    expect(a.contact).toMatchObject({ practiceName: "Oak Creek Dental", practiceZip: "28210", formType: "Referral" });
  });

  it("falls back on HighLevel's own calendar block when Custom Data has no appointment keys", () => {
    const a = appointment({
      event: "appointment_booked",
      contact_id: "c1",
      full_name: "Jane Doe",
      calendar: {
        id: "calendar-id-not-the-appointment",
        appointmentId: "appt-7",
        startTime: "2026-11-30 14:00:00",
        endTime: "2026-11-30 14:30:00",
        title: "Demo call",
        selectedTimezone: "America/Chicago",
      },
    });
    expect(a).toMatchObject({
      appointmentId: "appt-7",
      start: new Date("2026-11-30T20:00:00Z"),
      end: new Date("2026-11-30T20:30:00Z"),
      title: "Demo call",
    });
  });

  it.each(["soon", "{{appointment.start_time}}", "Invalid Date"])(
    "takes the calendar block's start when Custom Data's start (%j) cannot be read",
    (unreadable) => {
      const a = appointment({
        ...BOOKED,
        customData: { ...BOOKED.customData, appointment_start: unreadable },
        calendar: { startTime: "2026-12-01 10:00:00" },
      });
      expect(a.start).toEqual(new Date("2026-12-01T15:00:00Z"));
    },
  );

  it("takes the calendar block's end when Custom Data's end cannot be read", () => {
    const a = appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_end: "later" }, calendar: { endTime: "2026-11-30 15:00:00" } });
    expect(a.end).toEqual(new Date("2026-11-30T20:00:00Z"));
  });

  it("prefers Custom Data over the calendar block", () => {
    const a = appointment({ ...BOOKED, calendar: { appointmentId: "other", startTime: "2026-01-01 10:00:00", title: "Other" } });
    expect(a).toMatchObject({ appointmentId: "appt-1", title: "New Mover Mail Demo", start: new Date("2026-11-30T19:00:00Z") });
  });
});

describe("parseLeadIntake: the start time's zone", () => {
  const zoneless = { ...BOOKED, customData: { ...BOOKED.customData, appointment_start: "2026-11-30 14:00:00" } };

  it("reads a time with no zone in Eastern", () => {
    expect(appointment(zoneless).start).toEqual(new Date("2026-11-30T19:00:00Z"));
  });

  it("reads it in the contact's zone when HighLevel sends one", () => {
    expect(appointment({ ...zoneless, timezone: "America/Los_Angeles" }).start).toEqual(new Date("2026-11-30T22:00:00Z"));
    expect(appointment({ ...zoneless, customData: { ...zoneless.customData, appointment_timezone: "America/Chicago" } }).start).toEqual(
      new Date("2026-11-30T20:00:00Z"),
    );
  });

  it("falls back on Eastern for a zone name it does not know", () => {
    expect(appointment({ ...zoneless, timezone: "Mars/Olympus" }).start).toEqual(new Date("2026-11-30T19:00:00Z"));
  });

  it("reads HighLevel's date text", () => {
    const a = appointment({ ...BOOKED, customData: { ...BOOKED.customData, appointment_start: "Monday, November 30, 2026 2:00 PM" } });
    expect(a.start).toEqual(new Date("2026-11-30T19:00:00Z"));
  });
});

describe("parseLeadIntake: the other three events", () => {
  it.each(["appointment_cancelled", "appointment_no_show", "appointment_completed"])("%s needs only the appointment id", (event) => {
    const a = appointment({ event, customData: { appointment_id: "appt-1" } });
    expect(a).toMatchObject({ appointmentId: "appt-1", start: null, end: null });
    expect(a.contact.personName).toBeNull();
  });

  it("still reads the contact, the host and the start when they are sent", () => {
    expect(appointment({ ...BOOKED, event: "appointment_cancelled" })).toMatchObject({
      event: "cancelled",
      appointmentId: "appt-1",
      start: new Date("2026-11-30T19:00:00Z"),
      hostEmail: "Ben@Venture.test",
      contact: { ghlContactId: "c1", personName: "Jane Doe" },
    });
  });
});

describe("parseLeadIntake: appointment events that cannot work are refused", () => {
  it.each(["appointment_booked", "appointment_cancelled", "appointment_no_show", "appointment_completed"])(
    "%s with no appointment id",
    (event) => {
      expect(rejected({ ...BOOKED, event, customData: { ...BOOKED.customData, appointment_id: undefined } })).toMatch(/appointment_id/);
    },
  );

  it("treats a blank appointment id as none", () => {
    expect(rejected({ ...BOOKED, customData: { ...BOOKED.customData, appointment_id: "   " } })).toMatch(/appointment_id/);
  });

  it.each([
    ["none at all", undefined],
    ["a blank one", ""],
    ["a word", "soon"],
    ["a date with no time", "2026-11-30"],
    ["an impossible date", "2026-02-30 10:00"],
  ])("a booking with %s as the start", (_label, start) => {
    const customData = { ...BOOKED.customData, appointment_start: start };
    expect(rejected({ ...BOOKED, customData })).toMatch(/appointment_start/);
  });

  it("a booking whose start cannot be read says what it was sent, so a workflow's log shows what HighLevel wrote", () => {
    const sent = (start: unknown) => rejected({ ...BOOKED, customData: { ...BOOKED.customData, appointment_start: start } });
    expect(sent("Thursday the 3rd, ish")).toContain('Received "Thursday the 3rd, ish".');
    expect(sent("")).toContain("Received nothing.");
    expect(sent(`${"x".repeat(150)}`)).toContain(`Received "${"x".repeat(100)}".`);
    expect(sent('a"\nb')).toContain('Received "a\\"\\nb".');
  });

  it("a booking with nobody to name", () => {
    expect(rejected({ event: "appointment_booked", customData: BOOKED.customData })).toMatch(/name, an email, a phone number or a practice/);
  });

  it("is not read as an opt-in or ignored: the old events are unchanged", () => {
    expect(parseLeadIntake({ ...BOOKED, event: "opt_in" }).kind).toBe("lead");
    expect(parseLeadIntake({ ...BOOKED, event: "get_started" }).kind).toBe("lead");
    expect(parseLeadIntake({ ...BOOKED, event: "text_reply" }).kind).toBe("ignored");
  });

  it.each(["constructor", "toString", "__proto__", "appointment"])("does not take %j for an event", (event) => {
    expect(parseLeadIntake({ ...BOOKED, event }).kind).toBe("invalid");
  });

  it("names the appointment events in the answer to an event it does not know", () => {
    const result = parseLeadIntake({ ...BOOKED, event: "bogus" });
    expect(result).toMatchObject({ kind: "invalid" });
    const error = (result as { error: string }).error;
    expect(error).toMatch(/opt_in/);
    expect(error).toMatch(/appointment_booked/);
    expect(error).toMatch(/appointment_cancelled/);
    expect(error).toMatch(/appointment_no_show/);
    expect(error).toMatch(/appointment_completed/);
  });
});
