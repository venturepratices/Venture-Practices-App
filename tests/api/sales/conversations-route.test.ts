import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Access gate + source wiring for the Conversations endpoint. Fakes Prisma,
// auth, the Gmail client and the audit log so no real network or DB is used.

const authMock = vi.fn();
const requireSalesUserMock = vi.fn();
const listThreadsMock = vi.fn();
const allowGmailReadMock = vi.fn();
const logGmailViewMock = vi.fn();

type DealRow = {
  id: string;
  ghlContactId: string | null;
  ownerId: string;
  owner: { id: string; name: string };
  person: {
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    phoneKey: string | null;
    ghlContactId: string | null;
  } | null;
  convertedFromLead?: { ghlContactId: string | null } | null;
};

type MsgRow = {
  ghlMessageId: string;
  ghlConversationId: string | null;
  ghlContactId: string;
  contactName: string | null;
  channel: "SMS" | "Email" | "Call" | "Voicemail";
  direction: "inbound" | "outbound";
  subject: string | null;
  body: string;
  ghlTimestamp: Date;
};

const state: { deal: DealRow | null; messages: MsgRow[] } = { deal: null, messages: [] };

vi.mock("@/lib/auth", () => ({ auth: () => authMock() }));
vi.mock("@/lib/sales/access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sales/access")>();
  return { ...actual, requireSalesUser: () => requireSalesUserMock() };
});
vi.mock("@/lib/gmail/client", () => ({
  listThreadsForEmail: (...args: unknown[]) => listThreadsMock(...args),
}));
vi.mock("@/lib/gmail/rate-limit", () => ({
  allowGmailRead: (...args: unknown[]) => allowGmailReadMock(...args),
  humanizeRetry: () => "a moment",
}));
vi.mock("@/lib/gmail/audit", () => ({
  logGmailView: (...args: unknown[]) => logGmailViewMock(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    salesDeal: {
      findFirst: vi.fn(async () => state.deal),
    },
    conversationMessage: {
      findMany: vi.fn(async () => state.messages),
    },
  },
}));

const { prisma } = await import("@/lib/prisma");
const { GET } = await import("@/app/api/deals/[dealId]/conversations/route");

const ctx = (dealId: string) => ({ params: Promise.resolve({ dealId }) });
const req = (url = "http://localhost/api/deals/deal1/conversations") => new Request(url);

beforeEach(() => {
  authMock.mockReset();
  requireSalesUserMock.mockReset();
  listThreadsMock.mockReset();
  allowGmailReadMock.mockReset().mockReturnValue({ allowed: true });
  logGmailViewMock.mockReset().mockResolvedValue(undefined);
  state.deal = null;
  state.messages = [];
});
afterEach(() => vi.clearAllMocks());

const DEAL_READY: DealRow = {
  id: "deal1",
  ghlContactId: "ghlc1",
  ownerId: "ownerA",
  owner: { id: "ownerA", name: "Robert O." },
  person: {
    id: "p1",
    name: "Dr. Giovanni Gonzalez",
    email: "gg@example.com",
    phone: "+1 772-555-0134",
    phoneKey: "7725550134",
    ghlContactId: "ghlc1",
  },
};

describe("GET /api/deals/[dealId]/conversations", () => {
  it("401s a signed-out viewer", async () => {
    authMock.mockResolvedValue(null);
    const res = await GET(req(), ctx("deal1"));
    expect(res.status).toBe(401);
  });

  it("403s when the user lacks Sales access", async () => {
    authMock.mockResolvedValue({ user: { id: "u1" } });
    requireSalesUserMock.mockRejectedValue(new Error("Forbidden"));
    const res = await GET(req(), ctx("deal1"));
    expect(res.status).toBe(403);
  });

  it("404s when the deal is hidden from this viewer", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: false, seesAllDeals: false, via: "user" });
    state.deal = null;
    const res = await GET(req(), ctx("deal1"));
    expect(res.status).toBe(404);
  });

  it("merges Gmail threads + SMS newest-first and tags each handler", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ", email: "dj@venture.com" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = DEAL_READY;
    state.messages = [
      {
        ghlMessageId: "m1",
        ghlConversationId: "c1",
        ghlContactId: "ghlc1",
        contactName: "Dr. Giovanni Gonzalez",
        channel: "SMS",
        direction: "inbound",
        subject: null,
        body: "Sounds good, I'll be ready at 10:30.",
        ghlTimestamp: new Date("2026-12-03T09:42:00.000Z"),
      },
    ];
    listThreadsMock.mockResolvedValue([
      {
        id: "t1",
        snippet: "Thanks for sending — the sample looks great.",
        messageCount: 5,
        lastMessageAt: new Date("2026-12-03T08:15:00.000Z"),
        lastFrom: '"Giovanni" <gg@example.com>',
        subject: "Re: Pricing options and sample mailer",
        unread: true,
      },
    ]);

    const res = await GET(req(), ctx("deal1"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<Record<string, unknown>> };

    expect(body.items).toHaveLength(2);
    expect(body.items[0]!.channel).toBe("sms"); // SMS at 09:42 wins over email at 08:15
    expect(body.items[0]!.direction).toBe("in");
    expect((body.items[0]!.handledBy as { firstName: string }).firstName).toBe("Robert"); // SMS → deal owner

    expect(body.items[1]!.channel).toBe("email");
    expect(body.items[1]!.direction).toBe("in"); // from matches lead's email
    expect(body.items[1]!.subject).toBe("Re: Pricing options and sample mailer");
    expect((body.items[1]!.handledBy as { firstName: string }).firstName).toBe("DJ"); // email → signed-in user
  });

  it("short-circuits when ?since is newer than latestAt", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = DEAL_READY;
    state.messages = [];
    listThreadsMock.mockResolvedValue([
      {
        id: "t1",
        snippet: "hi",
        messageCount: 1,
        lastMessageAt: new Date("2026-12-01T10:00:00.000Z"),
        lastFrom: '"Giovanni" <gg@example.com>',
        subject: "Hi",
        unread: false,
      },
    ]);

    const res = await GET(req("http://localhost/api/deals/deal1/conversations?since=2026-12-02T00:00:00.000Z"), ctx("deal1"));
    const body = (await res.json()) as { items: unknown[]; unchanged: boolean };
    expect(body.unchanged).toBe(true);
    expect(body.items).toEqual([]);
  });

  it("marks gmailNeedsConnect when the user hasn't connected Gmail yet", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = DEAL_READY;
    listThreadsMock.mockRejectedValue(new Error("Not connected."));
    const res = await GET(req(), ctx("deal1"));
    const body = (await res.json()) as { gmailNeedsConnect: boolean };
    expect(body.gmailNeedsConnect).toBe(true);
  });

  it("marks gmailNeedsConnect when Google ended the connection", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = DEAL_READY;
    listThreadsMock.mockRejectedValue(new Error("Your Gmail connection expired. Reconnect."));
    const res = await GET(req(), ctx("deal1"));
    expect(await res.json()).toMatchObject({ gmailNeedsConnect: true, gmailWarning: null });
  });

  it("shows SMS for a deal whose HighLevel contact is only on the lead it came from", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = {
      ...DEAL_READY,
      ghlContactId: null,
      person: { ...DEAL_READY.person!, email: null, ghlContactId: null },
      convertedFromLead: { ghlContactId: "ghl-lead" },
    };
    state.messages = [
      {
        ghlMessageId: "m1",
        ghlConversationId: "c1",
        ghlContactId: "ghl-lead",
        contactName: "Dr. Giovanni Gonzalez",
        channel: "SMS",
        direction: "inbound",
        subject: null,
        body: "See you then.",
        ghlTimestamp: new Date("2026-12-03T09:42:00.000Z"),
      },
    ];

    const res = await GET(req(), ctx("deal1"));
    const body = (await res.json()) as { items: Array<{ channel: string }> };

    expect(body.items.map((i) => i.channel)).toEqual(["sms"]);
    const [query] = vi.mocked(prisma.conversationMessage.findMany).mock.calls[0];
    expect(query?.where?.OR).toEqual([{ ghlContactId: "ghl-lead" }]);
  });

  it("works with no person email + no ghlContactId (empty list, 200)", async () => {
    authMock.mockResolvedValue({ user: { id: "u1", name: "DJ" } });
    requireSalesUserMock.mockResolvedValue({ userId: "u1", isAdmin: true, seesAllDeals: true, via: "user" });
    state.deal = {
      ...DEAL_READY,
      ghlContactId: null,
      person: { ...DEAL_READY.person!, email: null, phone: null, phoneKey: null, ghlContactId: null },
    };
    const res = await GET(req(), ctx("deal1"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toEqual([]);
  });
});
