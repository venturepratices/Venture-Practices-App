import { describe, expect, it, vi } from "vitest";

import { PipedriveError } from "@/lib/sales/pipedrive/client";
import {
  countPipedriveHistory,
  htmlToTextKeepLinks,
  mapCall,
  mapEmail,
  parseResume,
  pullPipedriveCallLogs,
  pullPipedriveEmails,
  pullPipedriveHistory,
  type HistoryClient,
} from "@/lib/sales/pipedrive/history";

// The Pipedrive emails-and-calls pull, run against a fake Pipedrive client and a fake
// in-memory database. Nothing here reaches Pipedrive or a real database.

type Row = Record<string, unknown>;

// --- A fake database ---

type Person = { id: string; pipedriveId: number | null; emailKey: string | null; phoneKey: string | null; organizationId: string | null; createdAt: Date };
type Deal = { id: string; pipedriveId: number | null; personId: string | null; organizationId: string | null; status: string; updatedAt: Date };
type Lead = { id: string; pipedriveId: string | null; personId: string | null; organizationId: string | null };

function fakeDb(seed: { people?: Person[]; deals?: Deal[]; leads?: Lead[] } = {}) {
  const history: Row[] = [];
  const people = seed.people ?? [];
  const deals = seed.deals ?? [];
  const leads = seed.leads ?? [];
  const db = {
    salesHistoryEntry: {
      findMany: vi.fn(async (args: { where: { pipedriveId: { in: string[] } } }) =>
        history.filter((h) => args.where.pipedriveId.in.includes(h.pipedriveId as string)).map((h) => ({ pipedriveId: h.pipedriveId })),
      ),
      createMany: vi.fn(async (args: { data: Row[]; skipDuplicates?: boolean }) => {
        let count = 0;
        for (const row of args.data) {
          if (history.some((h) => h.pipedriveId === row.pipedriveId)) continue;
          history.push({ ...row, source: "pipedrive" });
          count++;
        }
        return { count };
      }),
    },
    salesPerson: {
      findFirst: vi.fn(async (args: { where: Row }) => {
        const w = args.where;
        const hit = people.find(
          (p) =>
            (w.pipedriveId === undefined || p.pipedriveId === w.pipedriveId) &&
            (w.emailKey === undefined || p.emailKey === w.emailKey) &&
            (w.phoneKey === undefined || p.phoneKey === w.phoneKey),
        );
        return hit ? { id: hit.id, organizationId: hit.organizationId } : null;
      }),
    },
    salesDeal: {
      findFirst: vi.fn(async (args: { where: Row }) => {
        const w = args.where;
        const hits = deals
          .filter(
            (d) =>
              (w.pipedriveId === undefined || d.pipedriveId === w.pipedriveId) &&
              (w.personId === undefined || d.personId === w.personId) &&
              (w.status === undefined || d.status === w.status),
          )
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
        return hits[0] ?? null;
      }),
    },
    salesLead: {
      findFirst: vi.fn(async (args: { where: Row }) => leads.find((l) => l.pipedriveId === args.where.pipedriveId) ?? null),
    },
  };
  return { db: db as never, history };
}

const ann: Person = { id: "p-ann", pipedriveId: 11, emailKey: "ann@oakdental.com", phoneKey: "5551234567", organizationId: "o1", createdAt: new Date(0) };
const openDeal: Deal = { id: "d-open", pipedriveId: 501, personId: "p-ann", organizationId: "o1", status: "OPEN", updatedAt: new Date("2026-11-01") };
const wonDeal: Deal = { id: "d-won", pipedriveId: 502, personId: "p-ann", organizationId: "o1", status: "WON", updatedAt: new Date("2026-12-01") };

// --- A fake Pipedrive client ---

type Script = Record<string, Record<string, unknown>[][] | Error>;

/** `lists` maps "path" or "path?folder" to pages. A page index is `start / 100`. */
function fakeClient(lists: Script, details: Record<string, Row> = {}) {
  const getOne = vi.fn(async (path: string) => details[path.split("/").pop() as string] ?? null);
  const listCalls: { path: string; folder?: string; start: number; limit?: number }[] = [];
  const client: HistoryClient = {
    getOne,
    async *pageBatches<T>(path: string, o: { limit?: number; params?: Record<string, string | number>; resumeAt?: { start: number } | { cursor: string } } = {}) {
      const folder = o.params?.folder as string | undefined;
      const start = o.resumeAt && "start" in o.resumeAt ? o.resumeAt.start : 0;
      listCalls.push({ path, folder, start, limit: o.limit });
      const served = lists[folder ? `${path}?${folder}` : path] ?? [[]];
      if (served instanceof Error) throw served;
      for (let i = start / 100; i < served.length; i++) {
        yield { items: served[i] as T[], resumeAt: i + 1 < served.length ? { start: (i + 1) * 100 } : null };
      }
    },
  };
  return { client, getOne, listCalls };
}

const always = () => true;

const THREADS = "/v1/mailbox/mailThreads";

const inboundMsg = {
  id: 9001,
  message_time: "2026-10-05 14:30:00",
  subject: "Quote question",
  sent_flag: false,
  draft_flag: false,
  from: [{ name: "Ann Oak", email_address: "Ann@OakDental.com", linked_person_id: 11 }],
  to: [{ name: "Rep", email_address: "rep@us.example" }],
};
const outboundMsg = {
  id: 9002,
  message_time: "2026-10-06 09:00:00",
  subject: "Re: Quote question",
  sent_flag: true,
  draft_flag: false,
  from: [{ name: "Rep", email_address: "rep@us.example" }],
  to: [{ name: "Ann Oak", email_address: "ann@oakdental.com" }],
};

const mailLists = (): Script => ({
  [`${THREADS}?inbox`]: [[{ id: 77, deal_id: null }]],
  [`${THREADS}/77/mailMessages`]: [[inboundMsg, outboundMsg]],
});
const mailDetails = {
  "9001": { body: '<p>Please see <a href="https://oak.example/q?a=1&amp;b=2">our quote</a>.</p>' },
  "9002": { body: "<div>Thanks!<br>Rep</div>" },
};

// --- Tests ---

describe("htmlToTextKeepLinks (Robert's bug: links must keep their address)", () => {
  it("turns a link with a label into 'label (address)'", () => {
    expect(htmlToTextKeepLinks('<a href="https://x.example/p">Y</a>')).toBe("Y (https://x.example/p)");
  });

  it("shows just the address when the label already is the address", () => {
    expect(htmlToTextKeepLinks('<a href="https://x.example/p">https://x.example/p</a>')).toBe("https://x.example/p");
    expect(htmlToTextKeepLinks('<a href="https://x.example">x.example</a>')).toBe("https://x.example");
  });

  it("shows the address when the link has no label (an image link)", () => {
    expect(htmlToTextKeepLinks('<a href="https://x.example/p"><img src="a.png"></a>')).toBe("https://x.example/p");
  });

  it("handles single quotes, unquoted addresses, other attributes and encoded ampersands", () => {
    expect(htmlToTextKeepLinks("<a href='https://x.example/1'>One</a>")).toBe("One (https://x.example/1)");
    expect(htmlToTextKeepLinks("<a href=https://x.example/2>Two</a>")).toBe("Two (https://x.example/2)");
    expect(htmlToTextKeepLinks('<a class="b" target="_blank" href="https://x.example/?a=1&amp;b=2" rel="x">Three</a>')).toBe(
      "Three (https://x.example/?a=1&b=2)",
    );
  });

  it("keeps mailto links and drops page anchors and scripts", () => {
    expect(htmlToTextKeepLinks('<a href="mailto:a@b.example">a@b.example</a>')).toBe("a@b.example");
    expect(htmlToTextKeepLinks('<a href="mailto:a@b.example">Email me</a>')).toBe("Email me (mailto:a@b.example)");
    expect(htmlToTextKeepLinks('<a href="#top">Back</a>')).toBe("Back");
    expect(htmlToTextKeepLinks('<a href="javascript:alert(1)">Click</a>')).toBe("Click");
  });

  it("is plain text: tags go, line breaks stay, an encoded tag stays as typed", () => {
    expect(htmlToTextKeepLinks("<p>Hi</p><p>there<br>friend</p>")).toBe("Hi\nthere\nfriend");
    expect(htmlToTextKeepLinks("&lt;script&gt;x&lt;/script&gt; <a href=\"https://a.example\">&lt;b&gt;</a>")).toBe(
      "<script>x</script> <b> (https://a.example)",
    );
  });

  it("answers empty for nothing", () => {
    expect(htmlToTextKeepLinks(null)).toBe("");
    expect(htmlToTextKeepLinks("")).toBe("");
  });
});

describe("mapEmail and mapCall", () => {
  it("maps an inbound and an outbound message, with the counterpart's key as the match hint", () => {
    const inbound = mapEmail(inboundMsg);
    expect(inbound).toMatchObject({
      row: { kind: "EMAIL", direction: "INBOUND", title: "Quote question", pipedriveId: "email:9001", fromEmail: "Ann@OakDental.com", toNames: ["Rep"] },
      hints: { emailKeys: ["ann@oakdental.com"], personIds: [11] },
    });
    const outbound = mapEmail(outboundMsg);
    expect(outbound).toMatchObject({ row: { direction: "OUTBOUND", toNames: ["Ann Oak"] }, hints: { emailKeys: ["ann@oakdental.com"] } });
  });

  it("reads the time as UTC and skips drafts and messages with no id or time", () => {
    expect((mapEmail(inboundMsg) as { row: { occurredAt: Date } }).row.occurredAt.toISOString()).toBe("2026-10-05T14:30:00.000Z");
    expect(mapEmail({ ...inboundMsg, draft_flag: true })).toEqual({ skip: true });
    expect(mapEmail({ ...inboundMsg, id: null })).toEqual({ skip: true });
    expect(mapEmail({ ...inboundMsg, message_time: "nope" })).toEqual({ skip: true });
  });

  it("falls back to the snippet when there is no body, and to '(no subject)'", () => {
    const mapped = mapEmail({ ...inboundMsg, subject: "", snippet: "Just a snippet" }) as { row: { title: string; body: string } };
    expect(mapped.row).toMatchObject({ title: "(no subject)", body: "Just a snippet" });
  });

  it("maps a call with its note intact and a phone hint", () => {
    const mapped = mapCall({
      id: "abc-1",
      start_time: "2026-10-07 10:00:00",
      duration: "125",
      outcome: "no_answer",
      from_phone_number: "+1 555 000 0000",
      to_phone_number: "(555) 123-4567",
      note: "<p>Left VM. See <a href=\"https://oak.example/q\">quote</a></p>",
      person_id: 11,
      deal_id: 501,
    }) as { row: Record<string, unknown>; hints: Record<string, unknown> };
    expect(mapped.row).toMatchObject({ kind: "CALL", pipedriveId: "call:abc-1", title: "Call: no answer", direction: "OUTBOUND" });
    expect(mapped.row.body).toBe("Outcome: no answer\nDuration: 2m 5s\nFrom: +1 555 000 0000\nTo: (555) 123-4567\n\nLeft VM. See quote (https://oak.example/q)");
    expect(mapped.hints).toMatchObject({ phoneKeys: ["5551234567", "5550000000"], personIds: [11], dealId: 501 });
  });

  it("skips a call with no id or time", () => {
    expect(mapCall({ id: "x" })).toEqual({ skip: true });
    expect(mapCall({ start_time: "2026-10-07 10:00:00" })).toEqual({ skip: true });
  });
});

describe("pullPipedriveEmails", () => {
  it("stores each message as an EMAIL, tied to the person by email and to their open deal", async () => {
    const { db, history } = fakeDb({ people: [ann], deals: [openDeal, wonDeal] });
    const { client } = fakeClient(mailLists(), mailDetails);

    const result = await pullPipedriveEmails({ client, hasTime: always, db });

    expect(result).toEqual({ counts: { stored: 2, alreadyHad: 0, unmatched: 0, skipped: 0 }, resume: null, paused: false });
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      kind: "EMAIL",
      pipedriveId: "email:9001",
      direction: "INBOUND",
      personId: "p-ann",
      dealId: "d-open", // the OPEN deal, not the newer won one
      organizationId: "o1",
      leadId: null,
      body: "Please see our quote (https://oak.example/q?a=1&b=2).",
    });
    expect(history[1]).toMatchObject({ pipedriveId: "email:9002", direction: "OUTBOUND", personId: "p-ann", dealId: "d-open", body: "Thanks!\nRep" });
  });

  it("falls back to the person alone when they have no open deal", async () => {
    const { db, history } = fakeDb({ people: [ann], deals: [wonDeal] });
    await pullPipedriveEmails({ client: fakeClient(mailLists(), mailDetails).client, hasTime: always, db });
    expect(history[0]).toMatchObject({ personId: "p-ann", dealId: null, organizationId: "o1" });
  });

  it("keeps the deal Pipedrive itself linked, even a closed one, and the lead", async () => {
    const lead: Lead = { id: "l1", pipedriveId: "lead-uuid", personId: null, organizationId: null };
    const { db, history } = fakeDb({ people: [ann], deals: [openDeal, wonDeal], leads: [lead] });
    const lists = mailLists();
    lists[`${THREADS}/77/mailMessages`] = [[{ ...inboundMsg, deal_id: 502, lead_id: "lead-uuid" }]];
    await pullPipedriveEmails({ client: fakeClient(lists, mailDetails).client, hasTime: always, db });
    expect(history[0]).toMatchObject({ dealId: "d-won", leadId: "l1", personId: "p-ann" });
  });

  it("stores an unmatched email with no links and counts it", async () => {
    const { db, history } = fakeDb();
    const result = await pullPipedriveEmails({ client: fakeClient(mailLists(), mailDetails).client, hasTime: always, db });
    expect(result.counts).toEqual({ stored: 2, alreadyHad: 0, unmatched: 2, skipped: 0 });
    expect(history[0]).toMatchObject({ personId: null, dealId: null, leadId: null, organizationId: null });
  });

  it("running twice never doubles a row and never fetches a stored message again", async () => {
    const { db, history } = fakeDb({ people: [ann], deals: [openDeal] });
    const first = fakeClient(mailLists(), mailDetails);
    await pullPipedriveEmails({ client: first.client, hasTime: always, db });
    expect(first.getOne).toHaveBeenCalledTimes(2);

    const second = fakeClient(mailLists(), mailDetails);
    const again = await pullPipedriveEmails({ client: second.client, hasTime: always, db });

    expect(history).toHaveLength(2);
    expect(again.counts).toEqual({ stored: 0, alreadyHad: 2, unmatched: 0, skipped: 0 });
    expect(second.getOne).not.toHaveBeenCalled();
  });

  it("asks for the body of a message with include_body and skips drafts", async () => {
    const { db, history } = fakeDb();
    const lists = mailLists();
    lists[`${THREADS}/77/mailMessages`] = [[inboundMsg, { ...outboundMsg, id: 9003, draft_flag: true }]];
    const { client, getOne } = fakeClient(lists, mailDetails);
    const result = await pullPipedriveEmails({ client, hasTime: always, db });
    expect(getOne).toHaveBeenCalledTimes(1);
    expect(getOne).toHaveBeenCalledWith("/v1/mailbox/mailMessages/9001", { include_body: 1 });
    expect(result.counts.skipped).toBe(1);
    expect(history).toHaveLength(1);
  });

  it("reads inbox, sent and archive, and only the thread messages of what the list holds", async () => {
    const { db } = fakeDb();
    const { client, listCalls } = fakeClient(mailLists(), mailDetails);
    await pullPipedriveEmails({ client, hasTime: always, db });
    expect(listCalls.filter((c) => c.path === THREADS).map((c) => c.folder)).toEqual(["inbox", "sent", "archive"]);
  });

  it("treats a mailbox that is not turned on (403 or 404) as no emails, not a failure", async () => {
    for (const status of [403, 404]) {
      const { db, history } = fakeDb();
      const { client } = fakeClient({ [`${THREADS}?inbox`]: new PipedriveError(status, "nope") });
      const result = await pullPipedriveEmails({ client, hasTime: always, db });
      expect(result).toEqual({ counts: { stored: 0, alreadyHad: 0, unmatched: 0, skipped: 0 }, resume: null, paused: false });
      expect(history).toHaveLength(0);
    }
  });

  it("lets any other Pipedrive failure through", async () => {
    const { db } = fakeDb();
    const { client } = fakeClient({ [`${THREADS}?inbox`]: new PipedriveError(401, "bad token") });
    await expect(pullPipedriveEmails({ client, hasTime: always, db })).rejects.toThrow("bad token");
  });

  it("stops between pages when time is short, and hands back where to carry on", async () => {
    const { db, history } = fakeDb();
    const lists: Script = {
      [`${THREADS}?inbox`]: [[{ id: 77 }], [{ id: 78 }]],
      [`${THREADS}/77/mailMessages`]: [[inboundMsg]],
      [`${THREADS}/78/mailMessages`]: [[{ ...outboundMsg, id: 9100 }]],
    };
    const { client } = fakeClient(lists, mailDetails);
    const result = await pullPipedriveEmails({ client, hasTime: () => false, db });
    expect(result.resume).toEqual({ phase: "emails", folder: 0, start: 100 });
    expect(history).toHaveLength(1);

    const rest = await pullPipedriveEmails({ client, hasTime: always, db, from: { phase: "emails", folder: 0, start: 100 } });
    expect(rest.resume).toBeNull();
    expect(history.map((h) => h.pipedriveId)).toEqual(["email:9001", "email:9100"]);
  });

  it("pauses on a rate limit and resumes at the start of the page it was on", async () => {
    const { db } = fakeDb();
    const lists: Script = {
      [`${THREADS}?inbox`]: [[{ id: 77 }]],
      [`${THREADS}/77/mailMessages`]: new PipedriveError(429, "slow down"),
    };
    const result = await pullPipedriveEmails({ client: fakeClient(lists).client, hasTime: always, db });
    expect(result).toMatchObject({ paused: true, resume: { phase: "emails", folder: 0, start: 0 } });
  });
});

describe("pullPipedriveCallLogs", () => {
  const call = (over: Row = {}) => ({
    id: "call-1",
    start_time: "2026-10-07 10:00:00",
    outcome: "connected",
    duration: 60,
    to_phone_number: "555-123-4567",
    note: "Talked pricing",
    ...over,
  });

  it("stores a call tied to the person by phone and to their open deal, with the note kept", async () => {
    const { db, history } = fakeDb({ people: [ann], deals: [openDeal] });
    const { client } = fakeClient({ "/v1/callLogs": [[call()]] });
    const result = await pullPipedriveCallLogs({ client, hasTime: always, db });
    expect(result.counts).toEqual({ stored: 1, alreadyHad: 0, unmatched: 0, skipped: 0 });
    expect(history[0]).toMatchObject({ kind: "CALL", pipedriveId: "call:call-1", personId: "p-ann", dealId: "d-open", organizationId: "o1" });
    expect(history[0].body).toContain("Talked pricing");
  });

  it("falls back to the person alone with no open deal", async () => {
    const { db, history } = fakeDb({ people: [ann] });
    await pullPipedriveCallLogs({ client: fakeClient({ "/v1/callLogs": [[call()]] }).client, hasTime: always, db });
    expect(history[0]).toMatchObject({ personId: "p-ann", dealId: null });
  });

  it("running twice never doubles a call", async () => {
    const { db, history } = fakeDb({ people: [ann] });
    const lists = { "/v1/callLogs": [[call(), call({ id: "call-2" })]] };
    await pullPipedriveCallLogs({ client: fakeClient(lists).client, hasTime: always, db });
    const again = await pullPipedriveCallLogs({ client: fakeClient(lists).client, hasTime: always, db });
    expect(history).toHaveLength(2);
    expect(again.counts).toEqual({ stored: 0, alreadyHad: 2, unmatched: 0, skipped: 0 });
  });

  it("answers cleanly when the account has no call logs", async () => {
    const { db, history } = fakeDb();
    const result = await pullPipedriveCallLogs({ client: fakeClient({ "/v1/callLogs": [[]] }).client, hasTime: always, db });
    expect(result).toEqual({ counts: { stored: 0, alreadyHad: 0, unmatched: 0, skipped: 0 }, resume: null, paused: false });
    expect(history).toHaveLength(0);
  });
});

describe("pullPipedriveHistory (emails then calls)", () => {
  it("runs both and stores one email and one call", async () => {
    const { db, history } = fakeDb({ people: [ann], deals: [openDeal] });
    const lists: Script = {
      [`${THREADS}?inbox`]: [[{ id: 77 }]],
      [`${THREADS}/77/mailMessages`]: [[inboundMsg]],
      "/v1/callLogs": [[{ id: "c1", start_time: "2026-10-07 10:00:00", to_phone_number: "5551234567", note: "Hello" }]],
    };
    const result = await pullPipedriveHistory({ client: fakeClient(lists, mailDetails).client, hasTime: always, db });
    expect(result.resume).toBeNull();
    expect(result.counts.stored).toBe(2);
    expect(history.map((h) => h.kind).sort()).toEqual(["CALL", "EMAIL"]);
    expect(history.every((h) => h.dealId === "d-open" && h.personId === "p-ann")).toBe(true);
  });

  it("hands back the next folder when time runs out after the first one", async () => {
    const { db } = fakeDb();
    const result = await pullPipedriveHistory({ client: fakeClient({}).client, hasTime: () => false, db });
    expect(result.resume).toEqual({ phase: "emails", folder: 1, start: 0 });
  });

  it("carries on from a calls resume without redoing the emails", async () => {
    const { db } = fakeDb();
    const { client, listCalls } = fakeClient({ "/v1/callLogs": [[], []] });
    await pullPipedriveHistory({ client, hasTime: always, db, resume: { phase: "calls", start: 100 } });
    expect(listCalls.map((c) => c.path)).toEqual(["/v1/callLogs"]);
    expect(listCalls[0].start).toBe(100);
  });
});

describe("countPipedriveHistory (the first press)", () => {
  it("reads one page per list and stores nothing", async () => {
    const { client, listCalls, getOne } = fakeClient({
      [`${THREADS}?inbox`]: [[{ id: 1 }, { id: 2 }]],
      [`${THREADS}?sent`]: [[{ id: 3 }]],
      "/v1/callLogs": [[{ id: "a" }, { id: "b" }, { id: "c" }]],
    });
    const found = await countPipedriveHistory(client);
    expect(found).toEqual({ emailThreads: 3, calls: 3, emailsMore: false, callsMore: false });
    expect(listCalls.map((c) => `${c.path}${c.folder ? `?${c.folder}` : ""}`)).toEqual([
      `${THREADS}?inbox`,
      `${THREADS}?sent`,
      `${THREADS}?archive`,
      "/v1/callLogs",
    ]);
    expect(getOne).not.toHaveBeenCalled();
  });

  it("says 'more' when a first page was full", async () => {
    const { client } = fakeClient({ "/v1/callLogs": [[{ id: "a" }], [{ id: "b" }]] });
    expect(await countPipedriveHistory(client)).toMatchObject({ calls: 1, callsMore: true });
  });

  it("counts zero for an account with no mailbox and no calls", async () => {
    const { client } = fakeClient({ [`${THREADS}?inbox`]: new PipedriveError(403, "no"), "/v1/callLogs": new PipedriveError(404, "no") });
    expect(await countPipedriveHistory(client)).toEqual({ emailThreads: 0, calls: 0, emailsMore: false, callsMore: false });
  });
});

describe("parseResume", () => {
  it("accepts our own tokens and refuses anything else", () => {
    expect(parseResume({ phase: "calls", start: 100 })).toEqual({ phase: "calls", start: 100 });
    expect(parseResume({ phase: "emails", folder: 2, start: 0 })).toEqual({ phase: "emails", folder: 2, start: 0 });
    for (const bad of [null, "x", {}, { phase: "calls", start: -1 }, { phase: "calls", start: 1.5 }, { phase: "emails", folder: 3, start: 0 }, { phase: "x", start: 0 }]) {
      expect(parseResume(bad)).toBeNull();
    }
  });
});
