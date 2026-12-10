import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeMonth, makeRow } from "./ops-backups-fixtures";

// The Backups page's restore dialog (src/components/ops/backups). The dialog's body is a plain view that gets its
// state as props, so every state can be drawn here without a browser. The three server actions are replaced.

const m = vi.hoisted(() => ({ run: vi.fn(), verify: vi.fn(), scratch: vi.fn() }));
vi.mock("@/app/(app)/ops/backups/actions", () => ({
  runBackupNowAction: (...args: unknown[]) => m.run(...args),
  verifyBackupAction: (...args: unknown[]) => m.verify(...args),
  scratchRestoreAction: (...args: unknown[]) => m.scratch(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const { RestoreDialogBody } = await import("@/components/ops/backups/restore-dialog-body");
const { startBackupSafely, checkBackupSafely, practiceRestoreSafely, FAILED } = await import("@/components/ops/backups/safe-actions");
type BodyProps = Parameters<typeof RestoreDialogBody>[0];

const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
const noop = () => undefined;
/** The disabled attribute itself, not a class like disabled:opacity-50. */
const DISABLED = /\sdisabled=""/;

function body(over: Partial<BodyProps> = {}): string {
  const props: BodyProps = {
    run: makeRow(),
    scratchReady: false,
    choice: "check",
    phase: "idle",
    outcome: null,
    busyElsewhere: false,
    onChoice: noop,
    onConfirm: noop,
    onClose: noop,
    ...over,
  };
  return renderToStaticMarkup(createElement(RestoreDialogBody, props));
}

/** The text of the page without tags, so a sentence can be looked for without its markup. */
const text = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
const buttons = (html: string) => html.match(/<button\b/g)?.length ?? 0;

/** The opening tag and the inner HTML of the dialog's results live region (the one element with aria-live), or null. */
function liveRegion(html: string): { tag: string; inner: string } | null {
  const open = html.match(/<div\b[^>]*aria-live="polite"[^>]*>/);
  if (!open || open.index === undefined) return null;
  let depth = 1;
  let at = open.index + open[0].length;
  while (depth > 0) {
    const next = /<(\/?)div\b/g;
    next.lastIndex = at;
    const m = next.exec(html);
    if (!m) return null;
    depth += m[1] ? -1 : 1;
    at = m.index + 1;
    if (depth === 0) return { tag: open[0], inner: html.slice(open.index + open[0].length, m.index) };
  }
  return null;
}
/** Anything that takes an element out of what a screen reader can see. */
const HIDING = /(^|[\s:"])(hidden|invisible|sr-only)([\s=">]|$)|display:\s*none|aria-hidden="true"/;

beforeEach(() => vi.clearAllMocks());

describe("the restore dialog header", () => {
  it("names the backup, its size and counts, and says Locked only for a locked one", () => {
    const html = body();
    expect(text(html)).toContain("Restore from this backup");
    expect(text(html)).toContain("Backup from Thu, Dec 3 at 3:30 AM UTC.");
    expect(text(html)).toContain("48 MB");
    expect(text(html)).toContain("128,402 records");
    expect(text(html)).toContain("214 files");
    expect(text(html)).toContain("Locked");
    expect(text(body({ run: makeRow({ locked: false }) }))).not.toContain("Locked");
  });

  it("says a monthly copy is the first backup of that month", () => {
    const html = body({ run: makeMonth("2026-11") });
    expect(text(html)).toContain("Monthly copy for November 2026. The first backup of that month.");
  });

  it("shows how many files a partial backup left out, as a count and nothing else", () => {
    const html = body({ run: makeRow({ status: "partial", skippedFiles: 3 }) });
    expect(text(html)).toContain("3 files left out");
  });

  it("offers Open in Drive for the backup being restored, in a new tab, safely", () => {
    const html = body({ run: makeRow({ driveUrl: "https://drive.google.com/drive/folders/folder-day-2026-12-03" }) });
    const anchor = html.match(/<a\b[^>]*>/)?.[0] ?? "";
    expect(anchor).toContain('href="https://drive.google.com/drive/folders/folder-day-2026-12-03"');
    expect(anchor).toContain('target="_blank"');
    expect(anchor).toMatch(/rel="noopener noreferrer"/);
    expect(anchor).toContain("opens in a new tab");
    expect(text(html)).toContain("Open in Drive");
  });

  it("renders no link at all, not an empty one, when the backup has no folder link", () => {
    const html = body({ run: makeRow({ driveUrl: null }) });
    expect(html).not.toContain("<a ");
    expect(html).not.toContain('href=""');
    expect(text(html)).not.toContain("Open in Drive");
  });
});

describe("the three choices", () => {
  it("lists them in the approved words, with the first one picked", () => {
    const html = body();
    expect(text(html)).toContain("Check that this backup is intact");
    expect(text(html)).toContain("Safe. Changes nothing.");
    expect(text(html)).toContain("Test a restore into the practice database");
    expect(text(html)).toContain("Safe. Never touches live data.");
    expect(text(html)).toContain("Replace live data");
    expect(text(html)).toContain("Dangerous. Not done in the browser.");
    expect(html.match(/<input[^>]*type="radio"[^>]*>/g)).toHaveLength(3);
    expect(html.match(/checked=""/g)).toHaveLength(1);
  });

  it("switches the practice restore off, and says how to turn it on, until a practice database is set up", () => {
    const html = body({ scratchReady: false });
    const practice = html.match(/<input[^>]*value="practice"[^>]*>/)?.[0] ?? "";
    expect(practice).toMatch(DISABLED);
    expect(text(html)).toContain("Not available yet.");
    expect(text(html)).toContain("BACKUP_SCRATCH_DATABASE_URL");
  });

  it("offers the practice restore when a practice database is ready, and says to reset it from its parent in Neon first", () => {
    const html = body({ scratchReady: true });
    const practice = html.match(/<input[^>]*value="practice"[^>]*>/)?.[0] ?? "";
    expect(practice).not.toMatch(DISABLED);
    expect(text(html)).not.toContain("Not available yet.");
    expect(text(html)).toContain("Reset the scratch branch from its parent in Neon first");
  });

  it("never says 500 MB anywhere", () => {
    for (const choice of ["check", "practice", "replace"] as const) expect(text(body({ choice, scratchReady: true }))).not.toContain("500 MB");
  });
});

describe("Replace live data", () => {
  it("shows the command as text to copy and has no button that does anything to the live app", () => {
    const html = body({ choice: "replace" });
    expect(text(html)).toContain("This can't be done from the browser on purpose.");
    expect(text(html)).toContain(
      'npx tsx scripts/restore-from-drive-backup.ts --run 2026-12-03 --blobs --confirm-host "<the host of the new database, read from Neon\'s page>"'
    );
    // Buttons left: the dialog's close (X), Copy, Close. None of them calls an action.
    expect(html).not.toContain("Check this backup");
    expect(html).not.toContain("Run practice restore");
    expect(html).not.toContain("<form");
    expect(buttons(html)).toBe(3);
    expect(html).not.toContain('id="confirmBtn"');
  });

  it("names the two secrets only as placeholders, never a value", () => {
    const html = body({ choice: "replace" });
    expect(text(html)).toContain("RESTORE_DATABASE_URL");
    expect(text(html)).toContain("BACKUP_ENCRYPTION_KEY");
    expect(html).not.toMatch(/postgres(ql)?:\/\//i);
    expect(html).not.toMatch(/[A-Za-z0-9+/]{43}=/);
  });

  it("asks for the key only when the backup is locked", () => {
    expect(text(body({ choice: "replace", run: makeRow({ locked: false }) }))).not.toContain("BACKUP_ENCRYPTION_KEY");
  });

  it("uses the month for a monthly copy", () => {
    expect(text(body({ choice: "replace", run: makeMonth("2026-11") }))).toContain("--run 2026-11 --blobs --confirm-host");
  });

  it("tells you to add --allow-wipe only for a database you made yourself that already has data", () => {
    const t = text(body({ choice: "replace" }));
    expect(t).toContain("--allow-wipe");
    expect(t).toContain("already has data");
  });

  it("stays the same, with only a Close button, whatever the phase", () => {
    for (const phase of ["idle", "running", "done"] as const) {
      const html = body({ choice: "replace", phase });
      expect(html).not.toContain('id="confirmBtn"');
      expect(text(html)).toContain("Close");
    }
  });
});

describe("Check this backup", () => {
  it("offers Cancel and Check this backup, and never Run practice restore", () => {
    const html = body({ choice: "check" });
    expect(text(html)).toContain("Check this backup");
    expect(html).toContain('id="confirmBtn"');
    expect(text(html)).toContain("Cancel");
    expect(text(html)).not.toContain("Run practice restore");
  });

  it("disables both buttons and says it is working while it runs", () => {
    const html = body({ choice: "check", phase: "running" });
    expect(html).toContain('aria-busy="true"');
    expect(text(html)).toContain("Checking every record and file");
    const confirm = html.match(/<button[^>]*id="confirmBtn"[^>]*>/)?.[0] ?? "";
    expect(confirm).toMatch(DISABLED);
  });

  it("says the backup is intact and that the key opened it, when both are true", () => {
    const html = body({ phase: "done", outcome: { kind: "check", ok: true, keyChecked: true, problems: [] } });
    expect(text(html)).toContain("Backup is intact");
    expect(text(html)).toContain("79 tables");
    expect(text(html)).toContain("128,402 records");
    expect(text(html)).toContain("opened with your key");
    expect(text(html)).toContain("Nothing was changed");
    expect(liveRegion(html)?.inner).toContain("Backup is intact");
  });

  it("does not call it fully checked when the key was not used", () => {
    const t = text(body({ phase: "done", outcome: { kind: "check", ok: true, keyChecked: false, problems: [] } }));
    expect(t).toContain("only partly checked");
    expect(t).not.toContain("opened with your key");
  });

  it("lists the problems it found and does not say intact", () => {
    const t = text(body({ phase: "done", outcome: { kind: "check", ok: false, keyChecked: false, problems: ["A stored file is missing from the pool folder.", "A stored file has the wrong size: it was cut short or changed."] } }));
    expect(t).toContain("The check found problems");
    expect(t).toContain("A stored file is missing from the pool folder.");
    expect(t).toContain("A stored file has the wrong size");
    expect(t).not.toContain("Backup is intact");
  });

  it("says a partial backup is usable with files missing, and how many", () => {
    const t = text(
      body({ run: makeRow({ status: "partial", skippedFiles: 2 }), phase: "done", outcome: { kind: "check", ok: true, keyChecked: true, problems: [] } })
    );
    expect(t).toContain("2 files were never copied, so they cannot be restored");
  });

  it("escapes a problem line instead of letting it add markup", () => {
    const html = body({ phase: "done", outcome: { kind: "check", ok: false, keyChecked: true, problems: ["<img src=x onerror=alert(1)>"] } });
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("Run practice restore", () => {
  it("offers Cancel and Run practice restore", () => {
    const html = body({ choice: "practice", scratchReady: true });
    expect(text(html)).toContain("Run practice restore");
    expect(html).toContain('id="confirmBtn"');
  });

  it("says it takes about a minute while it runs", () => {
    const t = text(body({ choice: "practice", scratchReady: true, phase: "running" }));
    expect(t).toContain("Restoring into the practice database");
    expect(t).toContain("about a minute");
  });

  it("says it passed and that the live app was not touched", () => {
    const t = text(body({ choice: "practice", scratchReady: true, phase: "done", outcome: { kind: "practice", ok: true, mismatches: [], message: "The practice database was refilled from this backup and every table has the same number of rows." } }));
    expect(t).toContain("Practice restore passed");
    expect(t).toContain("79 tables and 128,402 records match the backup");
    expect(t).toContain("The live app was not touched");
  });

  it("names each table whose row count differs, with both numbers", () => {
    const t = text(
      body({
        choice: "practice",
        scratchReady: true,
        phase: "done",
        outcome: { kind: "practice", ok: false, mismatches: [["clients", 120, 118], ["tasks", 5000, 4990]], message: "The practice database was refilled, but some tables do not have the same number of rows as the backup." },
      })
    );
    expect(t).toContain("some tables do not have the same number of rows");
    expect(t).toContain("clients");
    expect(t).toContain("backup has 120");
    expect(t).toContain("practice database has 118");
    expect(t).toContain("tasks");
    expect(t).not.toContain("Practice restore passed");
  });

  it("shows the action's own fixed refusal when it said no", () => {
    const t = text(
      body({ choice: "practice", scratchReady: true, phase: "done", outcome: { kind: "practice", ok: false, mismatches: [], message: "This backup was written before the lock key was set, so it is not locked. Pick a newer night for the practice restore." } })
    );
    expect(t).toContain("Pick a newer night for the practice restore.");
  });

  it("will not start while another check is still running", () => {
    const html = body({ choice: "practice", scratchReady: true, busyElsewhere: true });
    const confirm = html.match(/<button[^>]*id="confirmBtn"[^>]*>/)?.[0] ?? "";
    expect(confirm).toMatch(DISABLED);
    expect(text(html)).toContain("still running");
  });
});

describe("what the dialog may show", () => {
  it("has the results live region in the very first markup, before any result, and nothing hides it", () => {
    const first = liveRegion(body());
    expect(first, "the live region must be rendered while there is no result yet").not.toBeNull();
    expect(first?.tag).toContain('aria-live="polite"');
    expect(first?.tag).not.toMatch(HIDING);
    // Nothing in it yet: a screen reader announces what is ADDED to a region it already knows.
    expect(first?.inner.trim()).toBe("");
  });

  it("keeps the same region, still not hidden, and puts the result inside it", () => {
    const before = liveRegion(body());
    const intact = liveRegion(body({ phase: "done", outcome: { kind: "check", ok: true, keyChecked: true, problems: [] } }));
    expect(intact?.tag).toBe(before?.tag);
    expect(intact?.tag).not.toMatch(HIDING);
    expect(text(intact?.inner ?? "")).toContain("Backup is intact");
    const practice = liveRegion(body({ choice: "practice", scratchReady: true, phase: "done", outcome: { kind: "practice", ok: true, mismatches: [], message: "x" } }));
    expect(text(practice?.inner ?? "")).toContain("Practice restore passed");
    const failed = liveRegion(body({ phase: "done", outcome: { kind: "failed", what: "check" } }));
    expect(text(failed?.inner ?? "")).toContain(FAILED.check);
    const running = liveRegion(body({ phase: "running" }));
    expect(text(running?.inner ?? "")).toContain("Checking every record and file");
  });

  it("holds the live region while nothing has happened without making it a hidden or collapsed box", () => {
    // empty:hidden (display: none while empty) made the region and its first result appear in one go,
    // which NVDA and JAWS with Chrome often do not announce.
    for (const choice of ["check", "practice", "replace"] as const) {
      const region = liveRegion(body({ choice, scratchReady: true }));
      expect(region?.tag, choice).not.toMatch(HIDING);
    }
  });

  it("announces through that one region only: no panel inside it is a second live region", () => {
    const states: Partial<BodyProps>[] = [
      { phase: "running" },
      { phase: "done", outcome: { kind: "check", ok: true, keyChecked: true, problems: [] } },
      { phase: "done", outcome: { kind: "check", ok: false, keyChecked: false, problems: ["A stored file failed its check."] } },
      { phase: "done", outcome: { kind: "failed", what: "check" } },
      { choice: "practice", scratchReady: true, phase: "done", outcome: { kind: "practice", ok: false, mismatches: [["a", 1, 2]], message: "x" } },
      { choice: "replace" },
      { busyElsewhere: true },
    ];
    for (const state of states) {
      const region = liveRegion(body(state));
      expect(region, JSON.stringify(state)).not.toBeNull();
      expect(region?.inner, JSON.stringify(state)).not.toMatch(/aria-live=|role="(status|alert|log)"/);
    }
  });

  it("calls the Replace live data steps the main steps, not the exact ones, and points to section B of the runbook for the rest", () => {
    // The steps leave out the two Blob store tokens the --blobs flag needs, prisma migrate deploy and the Google
    // settings, so "exact" was not true. The runbook has all of it.
    const t = text(body({ choice: "replace" }));
    expect(t).toContain("Here are the main steps:");
    expect(t).not.toMatch(/exact steps/i);
    expect(t).toContain("The full steps, with the exact lines to paste, are in the backup runbook (docs/backup-restore-runbook.md, section B).");
  });

  it("keeps the Replace live data steps out of the live region, so choosing it does not read a page of steps aloud", () => {
    const html = body({ choice: "replace" });
    expect(liveRegion(html)?.inner.trim()).toBe("");
    expect(html).toContain("This can&#x27;t be done from the browser on purpose.");
  });

  it("shows a calm fixed sentence, never raw text, when an action could not be run", () => {
    const check = text(body({ phase: "done", outcome: { kind: "failed", what: "check" } }));
    const practice = text(body({ choice: "practice", scratchReady: true, phase: "done", outcome: { kind: "failed", what: "practice" } }));
    expect(check).toContain(FAILED.check);
    expect(practice).toContain(FAILED.practice);
    expect(practice).toContain("Nothing in the live app was changed");
  });

  it("uses no en dash or em dash in any state it can draw", () => {
    const outcomes: BodyProps["outcome"][] = [
      null,
      { kind: "check", ok: true, keyChecked: true, problems: [] },
      { kind: "check", ok: false, keyChecked: false, problems: ["A stored file failed its check."] },
      { kind: "practice", ok: true, mismatches: [], message: "x" },
      { kind: "practice", ok: false, mismatches: [["a", 1, 2]], message: "x" },
      { kind: "failed", what: "check" },
      { kind: "failed", what: "practice" },
    ];
    for (const choice of ["check", "practice", "replace"] as const) {
      for (const outcome of outcomes) {
        for (const phase of ["idle", "running", "done"] as const) {
          for (const run of [makeRow(), makeMonth("2026-11"), makeRow({ status: "partial", skippedFiles: 1 })]) {
            const html = body({ choice, outcome, phase, run, scratchReady: true });
            expect(html).not.toMatch(DASHES);
            expect(html).not.toContain("undefined");
            expect(html).not.toContain("[object");
          }
        }
      }
    }
  });
});

describe("calling the actions safely", () => {
  it("starts a backup and passes on the action's own fixed message when it answers", async () => {
    m.run.mockResolvedValue({ ok: true, message: "The backup has started. It runs in the background and can take a minute or two. Refresh this page to see how it went." });
    expect(await startBackupSafely()).toEqual({ ok: true, message: expect.stringContaining("The backup has started") });
  });

  it("passes on the action's fixed refusal when it says no", async () => {
    m.run.mockResolvedValue({ ok: false, message: "Google Drive backup is not set up. Set GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID in Vercel first." });
    expect(await startBackupSafely()).toEqual({ ok: false, message: expect.stringContaining("is not set up") });
  });

  it("answers with a calm fixed sentence when the action rejects, and never the error's own text", async () => {
    m.run.mockRejectedValue(new Error("This action is for admins only. postgres://user:secret@host/db"));
    const result = await startBackupSafely();
    expect(result).toEqual({ ok: false, message: FAILED.start });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("admins only");
  });

  it("ignores a message that is not a short string", async () => {
    m.run.mockResolvedValue({ ok: false, message: "x".repeat(5000) });
    expect((await startBackupSafely()).message).toBe(FAILED.start);
    m.run.mockResolvedValue({ ok: true, message: 42 });
    expect((await startBackupSafely()).message).not.toBe(42);
  });

  it("checks a backup by its id and returns what the action found", async () => {
    m.verify.mockResolvedValue({ ok: true, keyChecked: true, problems: [] });
    expect(await checkBackupSafely("2026-12-03")).toEqual({ kind: "check", ok: true, keyChecked: true, problems: [] });
    expect(m.verify).toHaveBeenCalledWith("2026-12-03");
  });

  it("accepts a month id for a monthly copy", async () => {
    m.verify.mockResolvedValue({ ok: true, keyChecked: false, problems: [] });
    await checkBackupSafely("2026-11");
    expect(m.verify).toHaveBeenCalledWith("2026-11");
  });

  it("turns a rejected check into the calm failure, with no raw text", async () => {
    m.verify.mockRejectedValue(new Error("secret-token-123 leaked"));
    const result = await checkBackupSafely("2026-12-03");
    expect(result).toEqual({ kind: "failed", what: "check" });
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  it("returns the practice restore's result, and a calm failure when it times out", async () => {
    m.scratch.mockResolvedValue({ ok: false, mismatches: [["clients", 2, 1]], message: "The practice database was refilled, but some tables do not have the same number of rows as the backup." });
    expect(await practiceRestoreSafely("2026-12-03")).toEqual({
      kind: "practice",
      ok: false,
      mismatches: [["clients", 2, 1]],
      message: expect.stringContaining("refilled"),
    });
    m.scratch.mockRejectedValue(new Error("Task timed out after 60 seconds at postgres://u:p@h/d"));
    const failed = await practiceRestoreSafely("2026-12-03");
    expect(failed).toEqual({ kind: "failed", what: "practice" });
    expect(JSON.stringify(failed)).not.toContain("postgres");
  });

  it("treats an answer of the wrong shape as a failure rather than showing it", async () => {
    m.verify.mockResolvedValue({ nonsense: true });
    expect(await checkBackupSafely("2026-12-03")).toEqual({ kind: "failed", what: "check" });
    m.scratch.mockResolvedValue(null);
    expect(await practiceRestoreSafely("2026-12-03")).toEqual({ kind: "failed", what: "practice" });
  });
});
