import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The HighLevel lead webhook route, for the appointment events (booked,
// cancelled, no-show, completed): who may call, what each answers, the
// separate appointment limit, and that the old events are untouched. The
// applying itself is covered in appointments.test.ts, so it is mocked here.
// Nothing reaches a real database.

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  limitHit: vi.fn(),
  alertAdmins: vi.fn(),
  apply: vi.fn(),
  appointmentLimitHit: vi.fn(),
  alertAdminsOfAppointmentLimit: vi.fn(),
}));

vi.mock("@/lib/sales/lead-intake", () => ({
  createLeadFromIntake: mocks.create,
  intakeLimitHit: mocks.limitHit,
  alertAdminsOfIntakeLimit: mocks.alertAdmins,
}));
vi.mock("@/lib/sales/appointments", () => ({
  applyAppointment: mocks.apply,
  appointmentLimitHit: mocks.appointmentLimitHit,
  alertAdminsOfAppointmentLimit: mocks.alertAdminsOfAppointmentLimit,
}));

import * as route from "@/app/api/webhooks/leads/intake/route";

const SECRET = "test-secret-value-0123456789abcdef";
const HEADER = { "x-shared-secret": SECRET };
const OPT_IN = {
  event: "opt_in",
  ghl_contact_id: "c1",
  first_name: "Jane",
  last_name: "Doe",
  email: "jane@example.com",
  practice_name: "Oak Creek Dental",
};
const BOOKING = {
  event: "appointment_booked",
  contact_id: "c1",
  first_name: "Jane",
  last_name: "Doe",
  email: "jane@example.com",
  phone: "(980) 203-4777",
  customData: {
    appointment_id: "appt-1",
    appointment_start: "2026-12-02T14:00:00-05:00",
    appointment_end: "2026-12-02T14:30:00-05:00",
    appointment_title: "New Mover Mail Demo",
    host_name: "Ben Smith",
    host_email: "ben@venture.test",
  },
};

function post(body: unknown, headers: Record<string, string> = {}, raw?: string): Request {
  return new Request("https://app.example/api/webhooks/leads/intake", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw ?? JSON.stringify(body),
  });
}

async function answer(response: Response) {
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const original = { main: process.env.WEBHOOK_INBOUND_SECRET, next: process.env.WEBHOOK_INBOUND_SECRET_NEXT };

function restore(name: string, value: string | undefined) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.WEBHOOK_INBOUND_SECRET = SECRET;
  delete process.env.WEBHOOK_INBOUND_SECRET_NEXT;
  mocks.limitHit.mockResolvedValue(null);
  mocks.alertAdmins.mockResolvedValue(undefined);
  mocks.create.mockResolvedValue({ created: true, leadId: "lead-1", ownerId: "owner-1", title: "Oak Creek Dental" });
  mocks.appointmentLimitHit.mockResolvedValue(null);
  mocks.alertAdminsOfAppointmentLimit.mockResolvedValue(undefined);
  mocks.apply.mockResolvedValue({ outcome: "booked", activityId: "meeting-1", dealId: "deal-1" });
});

afterEach(() => {
  restore("WEBHOOK_INBOUND_SECRET", original.main);
  restore("WEBHOOK_INBOUND_SECRET_NEXT", original.next);
});

describe("appointment events: who may call", () => {
  it("answers 503 and does nothing when the link is not set up", async () => {
    delete process.env.WEBHOOK_INBOUND_SECRET;
    const { status } = await answer(await route.POST(post(BOOKING, HEADER)));
    expect(status).toBe(503);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it.each([
    ["no secret at all", {}, BOOKING],
    ["a wrong header secret", { "x-shared-secret": "nope" }, BOOKING],
    ["the right secret with something added", { "x-shared-secret": `${SECRET}x` }, BOOKING],
    ["a wrong secret in custom data", {}, { ...BOOKING, customData: { ...BOOKING.customData, secret: "nope" } }],
  ])("answers 401 and does nothing with %s", async (_label, headers, body) => {
    const { status, body: json } = await answer(await route.POST(post(body, headers)));
    expect(status).toBe(401);
    expect(JSON.stringify(json)).not.toContain(SECRET);
    expect(mocks.appointmentLimitHit).not.toHaveBeenCalled();
    expect(mocks.alertAdminsOfAppointmentLimit).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("answers 401, not 400, to a caller with no secret who sends a booking with no appointment id", async () => {
    const { status } = await answer(await route.POST(post({ event: "appointment_booked", first_name: "Jane" })));
    expect(status).toBe(401);
  });

  it("accepts the secret in custom data too, for a workflow that cannot set a header", async () => {
    const { status } = await answer(await route.POST(post({ ...BOOKING, customData: { ...BOOKING.customData, secret: SECRET } })));
    expect(status).toBe(200);
    expect(mocks.apply).toHaveBeenCalledTimes(1);
  });
});

describe("appointment events: what it answers", () => {
  it("applies a booking and answers with the meeting and the deal, passing along where the call came from", async () => {
    const { status, body } = await answer(
      await route.POST(post(BOOKING, { ...HEADER, "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "HighLevel-Test" })),
    );
    expect(status).toBe(200);
    expect(body).toEqual({ appointment: "booked", meeting_id: "meeting-1", deal_id: "deal-1" });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.apply).toHaveBeenCalledTimes(1);
    const [appointment, meta, now] = mocks.apply.mock.calls[0];
    expect(appointment).toMatchObject({
      event: "booked",
      appointmentId: "appt-1",
      start: new Date("2026-12-02T19:00:00Z"),
      hostEmail: "ben@venture.test",
      contact: { ghlContactId: "c1", personName: "Jane Doe" },
    });
    expect(meta).toEqual({ ipAddress: "203.0.113.9", userAgent: "HighLevel-Test" });
    expect(now).toBeInstanceOf(Date);
  });

  it.each([
    ["appointment_cancelled", "cancelled"],
    ["appointment_no_show", "no_show"],
    ["appointment_completed", "completed"],
  ])("applies %s with only the appointment id", async (event, outcome) => {
    mocks.apply.mockResolvedValue({ outcome, activityId: "meeting-1", dealId: "deal-1" });
    const { status, body } = await answer(await route.POST(post({ event, customData: { appointment_id: "appt-1" } }, HEADER)));
    expect(status).toBe(200);
    expect(body).toEqual({ appointment: outcome, meeting_id: "meeting-1", deal_id: "deal-1" });
    expect(mocks.apply.mock.calls[0][0]).toMatchObject({ event: outcome, appointmentId: "appt-1" });
  });

  it("says when a repeat changed nothing", async () => {
    mocks.apply.mockResolvedValue({ outcome: "unchanged", activityId: "meeting-1", dealId: "deal-1" });
    const { status, body } = await answer(await route.POST(post(BOOKING, HEADER)));
    expect(status).toBe(200);
    expect(body).toMatchObject({ appointment: "unchanged", meeting_id: "meeting-1" });
  });

  it("acknowledges an event for an appointment it has never seen", async () => {
    mocks.apply.mockResolvedValue({ outcome: "ignored", reason: "No meeting is saved for that appointment id." });
    const { status, body } = await answer(await route.POST(post({ event: "appointment_cancelled", customData: { appointment_id: "x" } }, HEADER)));
    expect(status).toBe(200);
    expect(body).toEqual({ ignored: true, reason: "No meeting is saved for that appointment id." });
  });

  it("answers 400 with a clear message to a booking with no appointment id, and applies nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { customData, ...rest } = BOOKING;
    const { appointment_id: _id, ...custom } = customData;
    const { status, body } = await answer(await route.POST(post({ ...rest, customData: custom }, HEADER)));
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/appointment_id/);
    expect(mocks.apply).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("answers 400 with a clear message to a booking with no usable start time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status, body } = await answer(
      await route.POST(post({ ...BOOKING, customData: { ...BOOKING.customData, appointment_start: "whenever" } }, HEADER)),
    );
    expect(status).toBe(400);
    expect(String(body.error)).toMatch(/appointment_start/);
    expect(mocks.apply).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("answers 400 to a booking with nobody to name", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status } = await answer(await route.POST(post({ event: "appointment_booked", customData: BOOKING.customData }, HEADER)));
    expect(status).toBe(400);
    expect(mocks.apply).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("answers 400 to a body that is not JSON and 413 to one that is too large, as it does for a lead", async () => {
    expect((await route.POST(post(null, HEADER, "not json"))).status).toBe(400);
    expect((await route.POST(post(null, HEADER, JSON.stringify({ ...BOOKING, notes: "x".repeat(40_000) })))).status).toBe(413);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("lets a database failure through, so the platform answers 500 and HighLevel retries", async () => {
    mocks.apply.mockRejectedValue(new Error("connection lost"));
    await expect(route.POST(post(BOOKING, HEADER))).rejects.toThrow("connection lost");
  });

  it("never sends the secret or the contact back", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const responses = [
      await route.POST(post({ ...BOOKING, customData: { ...BOOKING.customData, secret: SECRET } })),
      await route.POST(post({ event: "appointment_booked", customData: { secret: SECRET } })),
    ];
    for (const response of responses) {
      const text = await response.text();
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("jane@example.com");
    }
    warn.mockRestore();
  });

  it("never writes the secret or the contact to the log", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await route.POST(post({ event: "appointment_booked", email: "jane@example.com", customData: { secret: SECRET } }));
    const written = JSON.stringify([warn.mock.calls, error.mock.calls, log.mock.calls]);
    expect(written).not.toContain(SECRET);
    expect(written).not.toContain("jane@example.com");
    warn.mockRestore();
    error.mockRestore();
    log.mockRestore();
  });
});

describe("appointment events: the limit", () => {
  it.each(["burst", "daily"] as const)("answers 429, applies nothing and tells the admins when the %s appointment limit is reached", async (limit) => {
    mocks.appointmentLimitHit.mockResolvedValue(limit);
    const { status, body } = await answer(await route.POST(post(BOOKING, HEADER)));
    expect(status).toBe(429);
    expect(String(body.error)).toMatch(/Too many appointment events/);
    expect(mocks.alertAdminsOfAppointmentLimit).toHaveBeenCalledTimes(1);
    expect(mocks.alertAdminsOfAppointmentLimit.mock.calls[0][0]).toBe(limit);
    expect(mocks.alertAdmins).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("is checked apart from the lead limit: a reached lead limit does not stop an appointment", async () => {
    mocks.limitHit.mockResolvedValue("burst");
    const { status } = await answer(await route.POST(post(BOOKING, HEADER)));
    expect(status).toBe(200);
    expect(mocks.limitHit).not.toHaveBeenCalled();
    expect(mocks.apply).toHaveBeenCalledTimes(1);
  });

  it("is not checked for a lead: a reached appointment limit does not stop an opt-in", async () => {
    mocks.appointmentLimitHit.mockResolvedValue("burst");
    const { status, body } = await answer(await route.POST(post(OPT_IN, HEADER)));
    expect(status).toBe(200);
    expect(body).toEqual({ lead_id: "lead-1", created: true });
    expect(mocks.appointmentLimitHit).not.toHaveBeenCalled();
  });

  it("does not check the limit or alert anyone for a refused payload", async () => {
    mocks.appointmentLimitHit.mockResolvedValue("burst");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await route.POST(post({ event: "appointment_booked", first_name: "Jane" }, HEADER));
    expect(mocks.appointmentLimitHit).not.toHaveBeenCalled();
    expect(mocks.alertAdminsOfAppointmentLimit).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("the old events are untouched by the new ones", () => {
  it.each([["opt_in"], ["get_started"]])("%s still makes a lead and never applies an appointment", async (event) => {
    const { status, body } = await answer(await route.POST(post({ ...OPT_IN, event }, HEADER)));
    expect(status).toBe(200);
    expect(body).toEqual({ lead_id: "lead-1", created: true });
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("still checks the lead limit before it answers a text reply", async () => {
    mocks.limitHit.mockResolvedValue("burst");
    const { status } = await answer(await route.POST(post({ ...OPT_IN, event: "text_reply" }, HEADER)));
    expect(status).toBe(429);
  });

  it("still checks the lead limit before it answers a payload it cannot use", async () => {
    mocks.limitHit.mockResolvedValue("daily");
    const { status } = await answer(await route.POST(post({ ghl_contact_id: "c1" }, HEADER)));
    expect(status).toBe(429);
  });

  it("still answers 200 with an error, so HighLevel does not retry, to an event it does not know", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { status, body } = await answer(await route.POST(post({ ...OPT_IN, event: "bogus" }, HEADER)));
    expect(status).toBe(200);
    expect(String(body.error)).toMatch(/appointment_booked/);
    warn.mockRestore();
  });
});
