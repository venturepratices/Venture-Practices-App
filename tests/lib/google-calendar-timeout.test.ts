import { afterEach, expect, it, vi } from "vitest";

// The Team page waits on Google for every stale calendar. This runs the real
// Google client against a stand-in network that always times out, and checks
// that each request has a limit and is not repeated.

const h = vi.hoisted(() => ({ update: vi.fn(), findUnique: vi.fn(), signals: [] as unknown[] }));

vi.mock("@/lib/prisma", () => ({
  prisma: { teamMemberCalendarConnection: { findUnique: h.findUnique, update: h.update } },
}));
vi.mock("@/lib/credential-crypto", () => ({
  decryptSecret: (value: string) => value,
  encryptSecret: (value: string) => value,
}));
vi.mock("googleapis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("googleapis")>();
  type Options = ConstructorParameters<typeof actual.google.auth.OAuth2>[0];
  class OfflineOAuth2 extends actual.google.auth.OAuth2 {
    constructor(options: Options) {
      super(options);
      this.transporter.defaults.fetchImplementation = async (_input, init) => {
        h.signals.push(init?.signal);
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      };
    }
  }
  return { ...actual, google: Object.assign(Object.create(actual.google), { auth: { OAuth2: OfflineOAuth2 } }) };
});

const { syncTeamMemberCalendar } = await import("@/lib/google-calendar");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  h.signals = [];
});

it.each([
  ["token refresh", 0],
  ["free/busy read", 60 * 60 * 1000],
])("a stalled %s is cut off once and recorded", async (_name, expiresInMs) => {
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_ID", "id");
  vi.stubEnv("GOOGLE_CALENDAR_CLIENT_SECRET", "secret");
  h.findUnique.mockResolvedValue({
    teamMemberId: "m1",
    calendarId: "primary",
    encryptedAccessToken: "access",
    encryptedRefreshToken: "refresh",
    accessTokenExpiresAt: new Date(Date.now() + expiresInMs),
  });

  const result = await syncTeamMemberCalendar("m1");

  expect(result.ok).toBe(false);
  expect(h.signals).toHaveLength(1);
  expect(h.signals[0]).toBeInstanceOf(AbortSignal);
  expect(h.update).toHaveBeenCalledTimes(1);
});
