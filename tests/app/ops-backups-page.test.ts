import { readdirSync, readFileSync } from "node:fs";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BackupDashboard } from "@/lib/drive/dashboard-types";

import { DRIVE, FAKE_EMAIL, LAYERS, makeData, makeMonth, makeRow, makeRows } from "../components/ops-backups-fixtures";

// The Backups page (src/app/(app)/ops/backups/page.tsx) and the view it draws (src/components/ops/backups). The
// loader, the permission check and the three actions are replaced; the view is drawn with fake BackupDashboard data.

const m = vi.hoisted(() => ({ isAdmin: vi.fn(), load: vi.fn(), notFound: vi.fn() }));
vi.mock("next/navigation", () => ({
  notFound: (...args: unknown[]) => m.notFound(...args),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/permissions", () => ({ isAdmin: (...args: unknown[]) => m.isAdmin(...args) }));
vi.mock("@/lib/drive/dashboard", () => ({ loadBackupDashboard: (...args: unknown[]) => m.load(...args) }));
vi.mock("@/app/(app)/ops/backups/actions", () => ({ runBackupNowAction: vi.fn(), verifyBackupAction: vi.fn(), scratchRestoreAction: vi.fn() }));

const pageModule = await import("@/app/(app)/ops/backups/page");
const { BackupsView } = await import("@/components/ops/backups/backups-view");
const format = await import("@/components/ops/backups/format");

const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const view = (dashboard: BackupDashboard) => renderToStaticMarkup(createElement(BackupsView, { dashboard }));
/** The table part of the runs list and the phone cards part (they are both in the page; CSS shows one). */
function parts(html: string): { table: string; cards: string } {
  const end = html.indexOf("</table>");
  return { table: html.slice(html.indexOf("<table"), end), cards: html.slice(end) };
}
const driveAnchors = (html: string) => html.match(/<a\b[^>]*href="https:\/\/drive\.google\.com[^"]*"[^>]*>/g) ?? [];

beforeEach(() => vi.clearAllMocks());

describe("the page", () => {
  it("is for admins only: anyone else gets the not-found page and nothing is loaded", async () => {
    m.isAdmin.mockResolvedValue(false);
    m.notFound.mockImplementation(() => {
      throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
    });
    await expect(pageModule.default()).rejects.toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    expect(m.notFound).toHaveBeenCalledTimes(1);
    expect(m.load).not.toHaveBeenCalled();
  });

  it("allows 60 seconds, which is also what the three actions get", () => {
    expect(pageModule.maxDuration).toBe(60);
  });

  it("loads the dashboard once for an admin and draws it", async () => {
    m.isAdmin.mockResolvedValue(true);
    m.load.mockResolvedValue(makeData());
    const element = await pageModule.default();
    expect(m.load).toHaveBeenCalledTimes(1);
    expect(text(renderToStaticMarkup(element))).toContain("A daily copy of everything in the app, kept in Google Drive.");
  });

  it("shows a calm fixed sentence, never the error, when loading throws", async () => {
    m.isAdmin.mockResolvedValue(true);
    m.load.mockRejectedValue(new Error("boom postgres://user:pw@host/db GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON=abc"));
    const html = renderToStaticMarkup(await pageModule.default());
    expect(text(html)).toContain("The backup page could not load just now");
    expect(html).not.toContain("boom");
    expect(html).not.toContain("postgres");
    expect(html).not.toContain("pw@host");
  });
});

describe("a healthy vault", () => {
  const html = view(makeData());

  it("puts the Safe banner first, then the page's other parts in the approved order", () => {
    const t = text(html);
    expect(t).toContain("Safe");
    expect(t).toContain("Last backup 4 hours ago");
    expect(t).toContain("Everything was copied and double-checked.");
    const order = ["Back up now", "Safe", "Records saved", "How your data is protected", "Last 30 backups", "Where it lives", "Monthly copies"].map((s) => t.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("shows the four tiles from the newest complete backup", () => {
    const t = text(html);
    expect(t).toContain("Records saved");
    expect(t).toContain("128,402");
    expect(t).toContain("Files saved");
    expect(t).toContain("214");
    expect(t).toContain("Size");
    expect(t).toContain("48 MB");
    expect(t).toContain("Copies kept");
    expect(t).toContain("10 daily, 2 monthly");
  });

  it("shows the newest 8 of the backups with a way to show all of them", () => {
    const many = view(makeData({ rows: makeRows(30), copiesKept: { daily: 30, monthly: 2 } }));
    const { table } = parts(many);
    expect(table.match(/<tr\b/g)).toHaveLength(1 + 8); // header row + 8
    expect(text(many)).toContain("Showing 8 of 30");
    expect(text(many)).toContain("Show all 30");
    expect(many).toContain('aria-expanded="false"');
  });

  it("does not offer to show more when there are 8 or fewer", () => {
    const few = view(makeData({ rows: makeRows(5) }));
    expect(text(few)).toContain("Showing 5 of 5");
    expect(text(few)).not.toContain("Show all");
  });

  it("names a monthly copy by its month, with its size", () => {
    const t = text(html);
    expect(t).toContain("Nov 2026");
    expect(t).toContain("Oct 2026");
    expect(t).toContain("The first backup of each month, kept for a year. Pick one to check or restore it.");
  });

  it("shows where it lives with the vault link, the second vault link and the account's e-mail", () => {
    const t = text(html);
    expect(t).toContain("Where it lives");
    expect(t).toContain(FAKE_EMAIL);
    expect(t).toContain("Keeps the last 30 days plus 12 monthly copies");
    expect(t).toContain("Every night, on its own");
    expect(html).toContain(`href="${DRIVE}folder-main-123"`);
    expect(html).toContain(`href="${DRIVE}folder-mirror-456"`);
  });

  it("has no en dash or em dash, no 'undefined' and no 'null' in what it draws", () => {
    expect(html).not.toMatch(DASHES);
    expect(html).not.toContain("undefined");
    expect(text(html)).not.toMatch(/\bnull\b|NaN|\[object/);
  });
});

describe("the Drive links", () => {
  it("gives every row an Open in Drive link in both the table and the phone cards, that opens a new tab safely", () => {
    const html = view(makeData({ rows: makeRows(3) }));
    const { table, cards } = parts(html);
    for (const part of [table, cards]) {
      const rowLinks = driveAnchors(part).filter((a) => a.includes("folder-day-"));
      expect(rowLinks).toHaveLength(3);
      for (const a of rowLinks) {
        expect(a).toContain('target="_blank"');
        expect(a).toMatch(/rel="noopener noreferrer"/);
        expect(a).toMatch(/aria-label="Open the 2026-12-0\d backup folder in Google Drive \(opens in a new tab\)"/);
        expect(a).toContain("Opens this backup&#x27;s folder in Google Drive, in a new tab");
      }
    }
    expect(text(html)).toContain("Open in Drive");
  });

  it("links monthly copies, in the approved words", () => {
    const html = view(makeData());
    const links = driveAnchors(html).filter((a) => a.includes("folder-month-"));
    expect(links).toHaveLength(2);
    expect(links[0]).toContain("Open the 2026-11 monthly copy folder in Google Drive (opens in a new tab)");
  });

  it("links every status, unfinished and unreadable ones too", () => {
    const rows = [
      makeRow({ runId: "2026-12-03", status: "partial", skippedFiles: 2 }),
      makeRow({ runId: "2026-12-02", status: "unfinished", totalBytes: 0, tables: 0, records: 0, files: 0, locked: false, completedAt: null, checkedAt: null, checkOk: null, onSecondCopy: false }),
      makeRow({ runId: "2026-12-01", status: "unreadable", totalBytes: 0, tables: 0, records: 0, files: 0, locked: false, completedAt: null, checkedAt: null, checkOk: null, onSecondCopy: false }),
    ];
    const { table } = parts(view(makeData({ rows })));
    expect(driveAnchors(table).filter((a) => a.includes("folder-day-"))).toHaveLength(3);
  });

  it("draws no link, and no empty address, for a backup whose folder link is null", () => {
    const rows = [makeRow({ runId: "2026-12-03", driveUrl: null }), makeRow({ runId: "2026-12-02" })];
    const html = view(makeData({ rows, monthly: [makeMonth("2026-11", { driveUrl: null })], where: { ...makeData().where, driveUrl: null, mirrorDriveUrl: null } }));
    expect(html).not.toContain('href=""');
    expect(html).not.toContain('href="null"');
    expect(html).not.toContain("javascript:");
    const { table } = parts(html);
    expect(driveAnchors(table).filter((a) => a.includes("folder-day-"))).toHaveLength(1);
    expect(driveAnchors(html).filter((a) => a.includes("folder-month-"))).toHaveLength(0);
    expect(driveAnchors(html).filter((a) => a.includes("folder-main") || a.includes("folder-mirror"))).toHaveLength(0);
  });

  it("only ever draws Google Drive folder links as external addresses", () => {
    const html = view(makeData({ rows: makeRows(8) }));
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((x) => x[1]);
    for (const href of hrefs) expect(href.startsWith("https://drive.google.com/drive/folders/") || href.startsWith("#")).toBe(true);
  });

  it("shows the second vault link only when there is a second vault", () => {
    const html = view(makeData({ where: { ...makeData().where, mirrorFolderId: null, mirrorDriveUrl: null } }));
    expect(html).not.toContain("folder-mirror-456");
    expect(text(html)).not.toContain("Second vault");
  });
});

describe("how each check mark is decided", () => {
  const rows = [
    makeRow({ runId: "2026-12-03", checkOk: true, locked: true, onSecondCopy: true }),
    makeRow({ runId: "2026-12-02", checkOk: false, locked: false, onSecondCopy: false }),
    makeRow({ runId: "2026-12-01", checkOk: null, locked: false, onSecondCopy: false }),
  ];
  const { table, cards } = parts(view(makeData({ rows })));
  const count = (part: string, mark: string) => part.match(new RegExp(`data-mark="${mark}"`, "g"))?.length ?? 0;

  it("ticks Checked only when the check found nothing wrong", () => {
    expect(count(table, "checked")).toBe(1);
    expect(count(cards, "checked")).toBe(1);
  });

  it("does not hide a failed check behind a dash", () => {
    expect(count(table, "check-problem")).toBe(1);
    expect(text(table)).toContain("The last check found a problem");
  });

  it("shows the lock only for a locked backup, and the second copy only when it is there", () => {
    expect(count(table, "locked")).toBe(1);
    expect(count(table, "second")).toBe(1);
    expect(count(cards, "locked")).toBe(1);
    expect(count(cards, "second")).toBe(1);
  });
});

describe("run statuses", () => {
  const rows = [
    makeRow({ runId: "2026-12-04", status: "partial", skippedFiles: 3 }),
    makeRow({ runId: "2026-12-03", status: "unfinished", totalBytes: 0, tables: 0, records: 0, files: 0, locked: false, completedAt: null, checkedAt: null, checkOk: null, onSecondCopy: false }),
    makeRow({ runId: "2026-12-02", status: "unreadable", totalBytes: 0, tables: 0, records: 0, files: 0, locked: false, completedAt: null, checkedAt: null, checkOk: null, onSecondCopy: false }),
    makeRow({ runId: "2026-12-01", status: "complete" }),
  ];
  const html = view(makeData({ rows, keptUnreadable: ["2026-12-02", "2026-09"] }));
  const { table } = parts(html);

  it("shows partial, not finished and cannot be read, and complete", () => {
    const t = text(table);
    expect(t).toContain("Partial");
    expect(t).toContain("Not finished");
    expect(t).toContain("Cannot be read");
    expect(t).toContain("Complete");
  });

  it("counts the skipped files and never names one", () => {
    expect(text(table)).toContain("3 files left out");
    expect(text(html)).not.toMatch(/\.(mp4|pdf|zip)/);
  });

  it("offers Restore only for a backup that can be restored", () => {
    // partial and complete: a Restore button each. unfinished and unreadable: none, a plain sentence instead.
    expect(table.match(/>Restore from this backup</g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(table.match(/aria-label="Restore from this backup, /g)).toHaveLength(2);
    expect(text(table)).toContain("Nothing to restore");
  });

  it("says unreadable backups are kept and never cleaned up, and lists them", () => {
    const t = text(html);
    expect(t).toContain("2026-12-02");
    expect(t).toContain("2026-09");
    expect(t).toContain("kept and never cleaned up");
  });
});

describe("the health banner", () => {
  it("says Needs a look for a partial latest backup, with the count of left out files and the reasons", () => {
    const reasons = ["3 files in the newest backup (2026-12-03) could not be copied, so it is only partly complete. The Backups page shows how many were skipped, not which ones."];
    const rows = [makeRow({ status: "partial", skippedFiles: 3, checkOk: null }), ...makeRows(4).slice(1)];
    const t = text(view(makeData({ health: { status: "warning", lastCompleteRunId: "2026-12-03", reasons }, rows })));
    expect(t).toContain("Needs a look");
    expect(t).toContain("The latest backup is partial");
    expect(t).toContain("3 files could not be copied");
    expect(t).toContain("over 200 MB");
    expect(t).not.toContain("500 MB");
    expect(t).toContain(reasons[0]);
  });

  it("says Needs a look for any other warning and lists its reasons", () => {
    const reasons = ["The backup has not been checked (read back and tested) yet."];
    const t = text(view(makeData({ health: { status: "warning", lastCompleteRunId: "2026-12-03", reasons } })));
    expect(t).toContain("Needs a look");
    expect(t).toContain("Your backups need a look");
    expect(t).toContain(reasons[0]);
  });

  it("says Not safe, how many days, and the reasons, when there is no recent complete backup", () => {
    const reasons = ["No complete backup in the last 2 days. The newest complete backup is from 2026-11-30, 3 days ago."];
    const t = text(view(makeData({ health: { status: "failing", lastCompleteRunId: "2026-11-30", reasons }, lastCompleteAt: "2026-11-30T08:00:00.000Z" })));
    expect(t).toContain("Not safe");
    expect(t).toContain("No complete backup for 3 days");
    expect(t).toContain("The last complete backup was on Mon, Nov 30");
    expect(t).toContain(reasons[0]);
    expect(t).toContain(FAKE_EMAIL);
  });

  it("says Not safe and that nothing is saved yet when there is no complete backup at all", () => {
    const t = text(view(makeData({ health: { status: "failing", lastCompleteRunId: null, reasons: ["There is no complete backup yet."] }, lastCompleteAt: null, rows: [], monthly: [], copiesKept: { daily: 0, monthly: 0 } })));
    expect(t).toContain("Not safe");
    expect(t).toContain("There is no complete backup yet.");
    expect(t).toContain("No backups yet");
  });

  it("uses the amber warning for a missing lock key and names the setting", () => {
    const html = view(makeData({ encryptionKeyMissing: true }));
    expect(text(html)).toContain("Your backups are not locked");
    expect(text(html)).toContain("BACKUP_ENCRYPTION_KEY");
    expect(view(makeData())).not.toContain("Your backups are not locked");
  });

  it("announces the banner politely", () => {
    expect(view(makeData())).toMatch(/aria-live="polite"/);
  });
});

describe("not set up", () => {
  const data: BackupDashboard = { configured: false, missing: ["GOOGLE_DRIVE_BACKUP_FOLDER_ID"], serviceAccountEmail: FAKE_EMAIL };
  const html = view(data);

  it("says it cannot start, names exactly the missing setting, and shows the account to share the Drive with", () => {
    const t = text(html);
    expect(t).toContain("Not set up yet");
    expect(t).toContain("Backups cannot start yet");
    expect(t).toContain("GOOGLE_DRIVE_BACKUP_FOLDER_ID");
    expect(t).not.toContain("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON");
    expect(t).toContain(FAKE_EMAIL);
    expect(t).toContain("Set up in 3 steps");
  });

  it("names both settings when both are missing, and has no e-mail to show", () => {
    const t = text(view({ configured: false, missing: ["GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", "GOOGLE_DRIVE_BACKUP_FOLDER_ID"], serviceAccountEmail: null }));
    expect(t).toContain("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON");
    expect(t).toContain("GOOGLE_DRIVE_BACKUP_FOLDER_ID");
    expect(t).not.toContain("@");
  });

  it("switches Back up now off, shows no tiles, no list, and every protection as not set up", () => {
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[^]*?Back up now/);
    expect(text(html)).not.toContain("Records saved");
    expect(text(html)).toContain("No backups yet");
    expect(text(html)).toContain("0 of 6 in place");
    expect(text(html)).not.toContain("Monthly copies");
  });
});

describe("could not load", () => {
  const html = view({ configured: true, loadError: "The backup vault could not be read from Google Drive just now. Try again in a minute, and check that the Drive is still shared with the backup account." });

  it("shows the fixed sentence it was given and a Refresh button, and no backup data", () => {
    expect(text(html)).toContain("The backup vault could not be read from Google Drive just now.");
    expect(text(html)).toContain("Refresh");
    expect(text(html)).not.toContain("Records saved");
    expect(text(html)).not.toContain("Where it lives");
  });
});

describe("How your data is protected", () => {
  it("counts only the layers that are in place, and shows the watcher as not seen from the app, not as a failure", () => {
    const html = view(makeData());
    const t = text(html);
    expect(t).toContain("How your data is protected");
    expect(t).toContain("4 of 6 in place");
    expect(t).toContain("Cannot be seen from the app");
    expect(html).not.toMatch(/data-layer-state="off"/);
    expect(html.match(/data-layer-state="unknown"/g)).toHaveLength(2);
    expect(t).toContain("Six layers, each guarding against a different kind of problem.");
  });

  it("never reaches six of six, even when every line the app can see is in place", () => {
    const layers = LAYERS.map((l) => ({ ...l, state: "on" as const }));
    // Every layer on is not something the loader can produce (the watcher is always unknown); the page must not crash on it either.
    expect(text(view(makeData({ layers })))).toContain("6 of 6 in place");
    expect(text(view(makeData()))).not.toContain("6 of 6 in place");
  });

  it("marks a layer that is not in place as needing a look", () => {
    const layers = LAYERS.map((l) => (l.id === "locked" ? { ...l, state: "off" as const, detail: "Not locked yet, add the key. Until then, copies are saved as plain files." } : l));
    const html = view(makeData({ layers }));
    expect(html.match(/data-layer-state="off"/g)).toHaveLength(1);
    expect(text(html)).toContain("Needs a look");
    expect(text(html)).toContain("3 of 6 in place");
  });
});

describe("what the page never shows", () => {
  it("shows no key, no environment value and no raw error, only the data it was given", () => {
    const secret = "SENTINEL-SECRET-VALUE-9f3a";
    process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON = secret;
    process.env.BACKUP_ENCRYPTION_KEY = secret;
    process.env.DATABASE_URL = `postgres://u:${secret}@h/d`;
    try {
      const everything = [
        view(makeData()),
        view(makeData({ encryptionKeyMissing: true, scratchRestoreReady: true })),
        view({ configured: false, missing: ["GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON"], serviceAccountEmail: null }),
        view({ configured: true, loadError: "The backup vault could not be read from Google Drive just now." }),
      ];
      for (const html of everything) {
        expect(html).not.toContain(secret);
        expect(html).not.toMatch(/PRIVATE KEY|private_key|client_email/);
      }
    } finally {
      delete process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON;
      delete process.env.BACKUP_ENCRYPTION_KEY;
      delete process.env.DATABASE_URL;
    }
  });
});

describe("the sidebar link", () => {
  it("adds one Backups link for admins and names nothing else new", async () => {
    const source = readFileSync("src/components/layout/sidebar.tsx", "utf8");
    expect(source).toContain('href="/ops/backups"');
    expect(source.match(/\/ops\/backups/g)).toHaveLength(2); // the link and its active check
    const afterAdmin = source.slice(source.indexOf("{isAdmin ? ("));
    expect(afterAdmin.indexOf("/ops/backups")).toBeGreaterThan(-1);
    expect(afterAdmin.indexOf("/ops/backups")).toBeLessThan(afterAdmin.indexOf("navGroups.map"));
  });
});

describe("formatting", () => {
  it("writes a run date and time the same way on the server and in the browser", () => {
    expect(format.formatRunDate("2026-12-03")).toBe("Thu, Dec 3");
    expect(format.formatRunDate("2026-11-30")).toBe("Mon, Nov 30");
    expect(format.formatMonthShort("2026-11")).toBe("Nov 2026");
    expect(format.formatMonthLong("2026-11")).toBe("November 2026");
    expect(format.formatTimeUtc("2026-12-03T03:30:00.000Z")).toBe("3:30 AM");
    expect(format.formatTimeUtc("2026-12-03T15:05:00.000Z")).toBe("3:05 PM");
    expect(format.formatTimeUtc("2026-12-03T00:00:00.000Z")).toBe("12:00 AM");
    expect(format.formatTimeUtc(null)).toBeNull();
    expect(format.formatTimeUtc("not a date")).toBeNull();
  });

  it("writes sizes with one decimal only when needed", () => {
    expect(format.formatBytes(48 * 1024 * 1024)).toBe("48 MB");
    expect(format.formatBytes(Math.round(47.9 * 1024 * 1024))).toBe("47.9 MB");
    expect(format.formatBytes(0)).toBe("0 MB");
    expect(format.formatBytes(2048)).toBe("2 KB");
    expect(format.formatBytes(3 * 1024 * 1024 * 1024)).toBe("3 GB");
    expect(format.formatBytes(500)).toBe("500 B");
  });

  it("says how long ago in plain words, counted from when the page was read", () => {
    const now = "2026-12-03T12:00:00.000Z";
    expect(format.agoText("2026-12-03T11:59:40.000Z", now)).toBe("just now");
    expect(format.agoText("2026-12-03T11:30:00.000Z", now)).toBe("30 minutes ago");
    expect(format.agoText("2026-12-03T08:00:00.000Z", now)).toBe("4 hours ago");
    expect(format.agoText("2026-12-03T11:00:00.000Z", now)).toBe("1 hour ago");
    expect(format.agoText("2026-12-01T12:00:00.000Z", now)).toBe("2 days ago");
    expect(format.agoText("2026-12-02T10:00:00.000Z", now)).toBe("1 day ago");
  });

  it("counts whole days between a run date and the day the page was read", () => {
    expect(format.daysBetween("2026-11-30", "2026-12-03T12:00:00.000Z")).toBe(3);
    expect(format.daysBetween("2026-12-03", "2026-12-03T23:59:00.000Z")).toBe(0);
  });
});

describe("what the page's code may import", () => {
  const dir = "src/components/ops/backups";
  const files = readdirSync(dir).map((name) => ({ name, source: readFileSync(`${dir}/${name}`, "utf8") }));
  const imports = (source: string) => [...source.matchAll(/^import\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/gm)].map((m) => ({ typeOnly: Boolean(m[1]), from: m[2] }));

  it("calls the three server actions only through safe-actions, which catches whatever they throw", () => {
    const direct = files.filter((f) => f.name !== "safe-actions.ts" && imports(f.source).some((i) => i.from === "@/app/(app)/ops/backups/actions"));
    expect(direct.map((f) => f.name)).toEqual([]);
    expect(files.find((f) => f.name === "safe-actions.ts")?.source).toContain("try {");
  });

  it("keeps server-only Drive code out of everything that can reach the browser", () => {
    // The Drive helpers pull in node:crypto, node:zlib and the Google client: only the two server components may use them.
    const serverOnly = new Set(["backups-view.tsx", "where-card.tsx"]);
    const offenders = files.filter((f) => !serverOnly.has(f.name) && imports(f.source).some((i) => !i.typeOnly && i.from.startsWith("@/lib/drive/")));
    expect(offenders.map((f) => f.name)).toEqual([]);
  });

  it("holds no em dash or en dash anywhere, in code, comments or copy", () => {
    const withDash = files.filter((f) => DASHES.test(f.source)).map((f) => f.name);
    expect(withDash).toEqual([]);
  });

  it("never reads an environment variable or builds a Drive address itself", () => {
    for (const f of files) {
      expect(f.source, f.name).not.toMatch(/process\.env/);
      expect(f.source, f.name).not.toContain("drive.google.com");
    }
  });
});
