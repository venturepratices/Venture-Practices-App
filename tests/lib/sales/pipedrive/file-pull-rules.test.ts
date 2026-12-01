import { describe, expect, it, vi } from "vitest";

import type { PageToken, PipedriveClient } from "@/lib/sales/pipedrive/client";
import {
  countAllFiles,
  decideRow,
  listAllFiles,
  readPullRow,
  storedType,
  type DecideContext,
  type PullRow,
} from "@/lib/sales/pipedrive/file-pull-rules";
import { progressFraction, progressLabel, reasonLines } from "@/lib/sales/pipedrive/file-pull-view";

// The pure parts of the Pipedrive file pull: the pager (against a mocked Pipedrive list), the
// deduper and the other per-file decisions, and the stored type.

/** A fake Pipedrive client whose /v1/files list is `rows`, served `pageSize` at a time by offset. */
function listClient(rows: Record<string, unknown>[], pageSize = 100) {
  const requested: (PageToken | undefined)[] = [];
  const client: PipedriveClient = {
    pages: () => {
      throw new Error("not used");
    },
    async *pageBatches<T>(_path: string, opts: { resumeAt?: PageToken; limit?: number } = {}) {
      requested.push(opts.resumeAt);
      expect(opts.limit).toBe(100);
      let start = opts.resumeAt && "start" in opts.resumeAt ? opts.resumeAt.start : 0;
      for (;;) {
        const items = rows.slice(start, start + pageSize) as T[];
        const next = start + pageSize < rows.length ? start + pageSize : null;
        yield { items, resumeAt: next === null ? null : { start: next } };
        if (next === null) return;
        start = next;
      }
    },
    download: vi.fn(),
  };
  return { client, requested };
}

const raw = (id: number, extra: Record<string, unknown> = {}) => ({ id, name: `f${id}.pdf`, person_id: 5, active_flag: true, ...extra });

const row = (extra: Partial<PullRow> = {}): PullRow => ({
  id: 10,
  name: "a.pdf",
  size: 100,
  addedAt: null,
  active: true,
  remote: false,
  dealId: null,
  leadId: null,
  personId: 5,
  orgId: null,
  emailId: null,
  activityId: null,
  noteId: null,
  ...extra,
});

const ctx = (over: Partial<DecideContext> = {}): DecideContext => ({
  fallbackOwnerId: "admin",
  history: new Map([["email:77", { personId: null, organizationId: null, dealId: "d1", leadId: null }]]),
  activities: new Map([[55, { personId: "p5", organizationId: null, dealId: null, leadId: null }]]),
  notes: new Map(),
  pulled: new Set(),
  persons: new Map([[5, { id: "p5", ownerId: "m1" }]]),
  orgs: new Map([[8, { id: "o8", ownerId: "m2" }]]),
  ...over,
});

describe("readPullRow", () => {
  it("reads ids, links, size and flags defensively", () => {
    const parsed = readPullRow({
      id: 9,
      name: "  Contract‮.pdf ",
      file_size: 2048,
      add_time: "2025-03-01 10:00:00",
      person_id: { value: 5 },
      org_id: 8,
      deal_id: null,
      remote_location: "googledocs",
      active_flag: true,
    });
    expect(parsed).toMatchObject({ id: 9, name: "Contract .pdf", size: 2048, personId: 5, orgId: 8, dealId: null, leadId: null, remote: true, active: true });
    expect(parsed.addedAt?.toISOString()).toBe("2025-03-01T10:00:00.000Z");
  });

  it("survives junk", () => {
    expect(readPullRow({ id: "x", file_size: -4, person_id: "a" })).toMatchObject({ id: null, size: 0, personId: null, remote: false, active: true });
  });
});

describe("listAllFiles (the pager)", () => {
  it("walks every page in order, 100 at a time, with each page's start", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => raw(i + 1));
    const { client } = listClient(rows);
    const pages: { start: number; ids: (number | null)[]; next: PageToken | null }[] = [];
    for await (const { page, pageStart, nextPage } of listAllFiles(client)) {
      pages.push({ start: pageStart, ids: page.map((r) => r.id), next: nextPage });
    }
    expect(pages.map((p) => [p.start, p.ids.length, p.next])).toEqual([
      [0, 100, { start: 100 }],
      [100, 100, { start: 200 }],
      [200, 50, null],
    ]);
    expect(pages[2].ids[0]).toBe(201);
  });

  it("resumes partway down the list", async () => {
    const rows = Array.from({ length: 250 }, (_, i) => raw(i + 1));
    const { client, requested } = listClient(rows);
    const starts: number[] = [];
    for await (const { pageStart, page } of listAllFiles(client, { start: 140 })) starts.push(pageStart + page.length);
    expect(requested[0]).toEqual({ start: 140 });
    expect(starts).toEqual([240, 250]);
  });

  it("gives one empty page for an empty list", async () => {
    const { client } = listClient([]);
    const seen: number[] = [];
    for await (const { page } of listAllFiles(client)) seen.push(page.length);
    expect(seen).toEqual([0]);
  });

  it("counts the whole list", async () => {
    const { client } = listClient(Array.from({ length: 946 }, (_, i) => raw(i + 1)));
    expect(await countAllFiles(client)).toBe(946);
  });

  it("lets a Pipedrive error from the list reach the caller", async () => {
    const client: PipedriveClient = {
      pages: () => {
        throw new Error("not used");
      },
      async *pageBatches() {
        throw new Error("boom");
      },
      download: vi.fn(),
    };
    await expect(listAllFiles(client).next()).rejects.toThrow("boom");
  });
});

describe("decideRow (the deduper and the other decisions)", () => {
  it("pulls a person file and names the person and the owner", () => {
    expect(decideRow(row(), ctx())).toEqual({ kind: "pull", target: { personId: "p5", organizationId: null, dealId: null, leadId: null, ownerId: "m1", orphan: false, sourceRef: null } });
  });

  it("links both a person and an organization when both are known, owned by the person's owner", () => {
    expect(decideRow(row({ orgId: 8 }), ctx())).toEqual({ kind: "pull", target: { personId: "p5", organizationId: "o8", dealId: null, leadId: null, ownerId: "m1", orphan: false, sourceRef: null } });
  });

  it("links an organization-only file to the organization", () => {
    expect(decideRow(row({ personId: null, orgId: 8 }), ctx())).toEqual({ kind: "pull", target: { personId: null, organizationId: "o8", dealId: null, leadId: null, ownerId: "m2", orphan: false, sourceRef: null } });
  });

  it("skips a file that was already pulled (dedupe by Pipedrive id)", () => {
    expect(decideRow(row({ id: 10 }), ctx({ pulled: new Set([10]) }))).toEqual({ kind: "skip", reason: "already-pulled" });
    expect(decideRow(row({ id: 11 }), ctx({ pulled: new Set([10]) })).kind).toBe("pull");
  });

  it("checks the deduper before anything that needs the app's rows, so a second run never re-fetches", () => {
    expect(decideRow(row({ personId: 999 }), ctx({ pulled: new Set([10]) }))).toEqual({ kind: "skip", reason: "already-pulled" });
  });

  it("skips deal and lead files: the main copy has them", () => {
    expect(decideRow(row({ dealId: 3 }), ctx())).toEqual({ kind: "skip", reason: "on-deal-or-lead" });
    expect(decideRow(row({ leadId: "uuid" }), ctx())).toEqual({ kind: "skip", reason: "on-deal-or-lead" });
  });

  it("skips Google Drive links, deleted files and files with no id", () => {
    expect(decideRow(row({ remote: true }), ctx())).toEqual({ kind: "skip", reason: "linked-drive" });
    expect(decideRow(row({ active: false }), ctx())).toEqual({ kind: "skip", reason: "deleted" });
    expect(decideRow(row({ id: null }), ctx())).toEqual({ kind: "skip", reason: "no-id" });
  });

  it("alerts (skips with a reason) on a file over 25 MB, and takes one at exactly 25 MB", () => {
    expect(decideRow(row({ size: 25 * 1024 * 1024 + 1 }), ctx())).toEqual({ kind: "skip", reason: "too-big" });
    expect(decideRow(row({ size: 25 * 1024 * 1024 }), ctx()).kind).toBe("pull");
  });

  it("takes a 5 MB file (the old 4 MB limit does not apply)", () => {
    expect(decideRow(row({ size: 5 * 1024 * 1024 }), ctx()).kind).toBe("pull");
  });

  const orphan = (sourceRef: string | null) => ({
    kind: "pull",
    target: { personId: null, organizationId: null, dealId: null, leadId: null, ownerId: "admin", orphan: true, sourceRef },
  });

  it("saves a file whose person is not in the app, and one attached to nothing, as orphans (never skipped)", () => {
    expect(decideRow(row({ personId: 999 }), ctx())).toEqual(orphan(null));
    expect(decideRow(row({ personId: null, orgId: null }), ctx())).toEqual(orphan(null));
  });

  it("puts a file on an email's deal when the email is in the app, else keeps it as an orphan with the email noted", () => {
    expect(decideRow(row({ personId: null, emailId: "77" }), ctx())).toEqual({
      kind: "pull",
      target: { personId: null, organizationId: null, dealId: "d1", leadId: null, ownerId: "admin", orphan: false, sourceRef: "email:77" },
    });
    expect(decideRow(row({ personId: null, emailId: "88" }), ctx())).toEqual(orphan("email:88"));
  });

  it("puts a file on its activity's person when the activity is in the app, else orphan", () => {
    expect(decideRow(row({ personId: null, activityId: 55 }), ctx())).toEqual({
      kind: "pull",
      target: { personId: "p5", organizationId: null, dealId: null, leadId: null, ownerId: "admin", orphan: false, sourceRef: "activity:55" },
    });
    expect(decideRow(row({ personId: null, activityId: 56 }), ctx())).toEqual(orphan("activity:56"));
  });

  it("reads the email, activity and note ids a file lists", () => {
    expect(readPullRow({ id: 1, email_message_id: 77, activity_id: 55, note_id: 3 })).toMatchObject({ emailId: "77", activityId: 55, noteId: 3 });
    expect(readPullRow({ id: 1, mail_message_id: "abc" })).toMatchObject({ emailId: "abc" });
  });
});

describe("storedType (any file type is taken)", () => {
  it("trusts a useful type from the download", () => {
    expect(storedType("deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation; charset=binary")).toEqual({
      contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ext: "pptx",
    });
  });

  it("falls back to the name's ending when the download says octet-stream or nothing", () => {
    expect(storedType("Quote.PDF", "application/octet-stream")).toEqual({ contentType: "application/pdf", ext: "pdf" });
    expect(storedType("notes.csv", null)).toEqual({ contentType: "text/csv", ext: "csv" });
  });

  it("takes odd types and extensionless names", () => {
    expect(storedType("weird.xyz", "application/octet-stream")).toEqual({ contentType: "application/octet-stream", ext: "xyz" });
    expect(storedType("README", "text/plain")).toEqual({ contentType: "text/plain", ext: "txt" });
    expect(storedType("blob", null)).toEqual({ contentType: "application/octet-stream", ext: "bin" });
  });

  it("ignores a header that is not a type", () => {
    expect(storedType("a.png", "<script>")).toEqual({ contentType: "image/png", ext: "png" });
  });
});

describe("file-pull-view helpers", () => {
  it("words progress with and without a total", () => {
    expect(progressLabel({ seen: 312, total: 946 })).toBe("312 of 946 files checked");
    expect(progressLabel({ seen: 12, total: null })).toBe("12 files checked");
    expect(progressFraction({ seen: 473, total: 946 })).toBe(0.5);
    expect(progressFraction({ seen: 5, total: null })).toBe(0);
  });

  it("turns skip counts into plain lines, biggest first", () => {
    expect(reasonLines({ "files.seen": 9, "skip.linked-drive": 2, "skip.too-big": 5, "skip.deleted": 0 })).toEqual([
      { label: "Over 25 MB", count: 5 },
      { label: "Google Drive links (no file to pull)", count: 2 },
    ]);
  });
});
