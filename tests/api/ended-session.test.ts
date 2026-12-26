import { beforeEach, describe, expect, it, vi } from "vitest";

// A session ended by a password reset, or one whose staff record is gone,
// still has a valid cookie, so auth() alone lets it through. These are the
// routes and pages that used to check nothing else, reading and sending the
// person's Gmail included. The real permission helpers run over a database
// that holds only the staff record: anything that got past the check would
// fail on a missing table instead of answering 401.

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: <T,>(fn: T) => fn };
});

const h = vi.hoisted(() => {
  process.env.AUTH_SECRET = "auth-secret-for-tests-0123456789abcdef";
  const google = () => ({
    exchangeCodeForTokens: vi.fn(),
    getAuthUrl: () => "https://accounts.google.com/consent",
  });
  return {
    auth: vi.fn(),
    member: vi.fn(),
    log: vi.fn(),
    gmail: {
      ...google(),
      isGmailConfigured: () => true,
      saveConnection: vi.fn(),
      revokeAndDeleteConnection: vi.fn(),
      listThreadsForEmail: vi.fn(),
      getThread: vi.fn(),
      sendReply: vi.fn(),
    },
    calendar: { ...google(), isGoogleCalendarConfigured: () => true, syncTeamMemberCalendar: vi.fn() },
  };
});

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: () => h.auth(), signOut: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { teamMember: { findUnique: h.member } } }));
vi.mock("@/lib/gmail/client", () => h.gmail);
vi.mock("@/lib/gmail/audit", () => ({ logGmailView: h.log, logGmailAction: h.log }));
vi.mock("@/lib/google-calendar", () => h.calendar);
vi.mock("@/lib/activity-log", () => ({ logActivity: h.log }));

const { passwordStamp } = await import("@/lib/password-stamp");
const { CAPABILITIES } = await import("@/lib/permission-catalog");

const gmailConnect = await import("@/app/api/gmail/google/connect/route");
const gmailCallback = await import("@/app/api/gmail/google/callback/route");
const gmailDisconnect = await import("@/app/api/gmail/google/disconnect/route");
const gmailMe = await import("@/app/api/gmail/me/route");
const gmailThreads = await import("@/app/api/gmail/threads/route");
const gmailThread = await import("@/app/api/gmail/threads/[threadId]/route");
const gmailReply = await import("@/app/api/gmail/threads/[threadId]/reply/route");
const calendarConnect = await import("@/app/api/calendar/google/connect/route");
const calendarCallback = await import("@/app/api/calendar/google/callback/route");
const calendarDisconnect = await import("@/app/api/calendar/google/disconnect/route");
const calendarSync = await import("@/app/api/calendar/google/sync/route");
const privateProjects = await import("@/app/api/private-projects/route");
const privateProject = await import("@/app/api/private-projects/[projectId]/route");
const markAllRead = await import("@/app/api/notifications/mark-all-read/route");
const notification = await import("@/app/api/notifications/[notificationId]/route");
const preferences = await import("@/app/api/me/notification-preferences/route");
const testDm = await import("@/app/api/me/notification-preferences/test-dm/route");
const slackDestination = await import("@/app/api/me/slack-destination/route");

const { default: AppLayout } = await import("@/app/(app)/layout");
const { default: PrivatePage } = await import("@/app/(app)/my-tasks/private/page");
const { default: PrivateProjectPage } = await import("@/app/(app)/my-tasks/private/[projectId]/page");
const { default: NotificationsPage } = await import("@/app/(app)/notifications/page");
const { default: CalendarSettingsPage } = await import("@/app/(app)/settings/calendar/page");
const { default: GmailSettingsPage } = await import("@/app/(app)/settings/gmail/page");
const { default: TeamPage } = await import("@/app/(app)/team/page");

const HASH_NOW = "hash of the password in force";

function member(overrides: Record<string, unknown> = {}) {
  return {
    id: "member-1",
    passwordHash: HASH_NOW,
    mustChangePassword: false,
    isAdmin: false,
    allClientsAccess: false,
    clientAccess: [],
    ...Object.fromEntries(CAPABILITIES.map((cap) => [cap, false])),
    ...overrides,
  };
}

function signInWithPassword(hash: string) {
  h.auth.mockResolvedValue({ user: { id: "member-1", name: "Staff Person", passwordStamp: passwordStamp(hash) } });
}

const request = (body?: unknown) =>
  new Request("https://app.example.com/api/x?email=lead@example.com", {
    method: body === undefined ? "GET" : "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ctx = <T,>(params: T) => ({ params: Promise.resolve(params) });
const REPLY = { to: "lead@example.com", subject: "Re: Hi", bodyText: "Hello" };
const reply = () => gmailReply.POST(request(REPLY), ctx({ threadId: "t1" }));

const ROUTES: [string, () => Promise<Response>][] = [
  ["Gmail reply", reply],
  ["Gmail thread list", () => gmailThreads.GET(request())],
  ["Gmail thread", () => gmailThread.GET(request(), ctx({ threadId: "t1" }))],
  ["Gmail identity", () => gmailMe.GET()],
  ["Gmail connect", () => gmailConnect.GET()],
  ["Gmail disconnect", () => gmailDisconnect.POST()],
  ["calendar connect", () => calendarConnect.GET()],
  ["calendar disconnect", () => calendarDisconnect.POST()],
  ["calendar sync", () => calendarSync.POST()],
  ["private project list", () => privateProjects.GET()],
  ["private project create", () => privateProjects.POST(request({ label: "Mine" }))],
  ["private project read", () => privateProject.GET(request(), ctx({ projectId: "p1" }))],
  ["private project rename", () => privateProject.PATCH(request({ label: "Mine" }), ctx({ projectId: "p1" }))],
  ["private project delete", () => privateProject.DELETE(request(), ctx({ projectId: "p1" }))],
  ["mark all read", () => markAllRead.POST()],
  ["mark one read", () => notification.PATCH(request(), ctx({ notificationId: "n1" }))],
  ["notification preferences", () => preferences.PATCH(request({}))],
  ["Slack test message", () => testDm.POST()],
  ["Slack destination", () => slackDestination.PATCH(request({ slackUserId: "" }))],
];

const search = Promise.resolve({});
const PAGES: [string, () => Promise<unknown>][] = [
  ["Private", () => PrivatePage({ searchParams: search })],
  ["a private project", () => PrivateProjectPage({ params: Promise.resolve({ projectId: "p1" }), searchParams: search })],
  ["Notifications", () => NotificationsPage({ searchParams: search })],
  ["Calendar settings", () => CalendarSettingsPage({ searchParams: search })],
  ["Gmail settings", () => GmailSettingsPage({ searchParams: search })],
  ["Team availability", () => TeamPage({ searchParams: search })],
];

beforeEach(() => {
  vi.clearAllMocks();
  h.member.mockResolvedValue(member());
});

describe.each([
  ["whose password has since been reset", () => signInWithPassword("hash of the old password")],
  [
    "whose staff record is gone",
    () => {
      signInWithPassword(HASH_NOW);
      h.member.mockResolvedValue(null);
    },
  ],
])("a session %s", (_name, signIn) => {
  beforeEach(signIn);

  it.each(ROUTES)("gets 401 from %s", async (_route, call) => {
    expect((await call()).status).toBe(401);
    expect(h.gmail.sendReply).not.toHaveBeenCalled();
    expect(h.log).not.toHaveBeenCalled();
  });

  it.each([
    ["Gmail", gmailCallback.GET, h.gmail.exchangeCodeForTokens],
    ["calendar", calendarCallback.GET, h.calendar.exchangeCodeForTokens],
  ])("can't finish connecting %s", async (_app, callback, exchange) => {
    const response = await callback(
      new Request("https://app.example.com/cb?code=c&state=s", { headers: { cookie: "gmail_oauth_state=s; gcal_oauth_state=s" } })
    );
    expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each(PAGES)("gets not found from the %s page", async (_page, open) => {
    await expect(open()).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });
});

describe("a session that is still good", () => {
  it("can send a Gmail reply", async () => {
    signInWithPassword(HASH_NOW);
    h.gmail.sendReply.mockResolvedValue({ messageId: "m1", threadId: "t1" });
    expect((await reply()).status).toBe(200);
    expect(h.gmail.sendReply).toHaveBeenCalledWith(expect.objectContaining({ teamMemberId: "member-1", to: REPLY.to }));
  });

  it("is sent from the app to the change-password page while a temporary password is in force", async () => {
    // A cookie from before the release: no stamp, and nothing in it that says so.
    h.auth.mockResolvedValue({ user: { id: "member-1", name: "Staff Person", mustChangePassword: false } });
    h.member.mockResolvedValue(member({ mustChangePassword: true }));
    await expect(AppLayout({ children: "PAGE" })).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;.*;\/change-password;/),
    });
  });
});
