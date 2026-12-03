import { describe, expect, it } from "vitest";

import { dateKey } from "@/lib/drive/format";
import { assessHealth } from "@/lib/drive/health";
import type { EncryptionInfo, Manifest, RunSummary } from "@/lib/drive/types";

import { makeManifest } from "./fixtures";

const NOW = new Date("2026-12-03T15:30:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;

const ENCRYPTED: EncryptionInfo = {
  alg: "aes-256-gcm",
  keyId: "abcd1234",
  wrappedDataKey: "d3JhcHBlZA==",
  wrapNonce: "bm9uY2U=",
  wrapTag: "dGFn",
};

function dayId(n: number): string {
  return dateKey(new Date(NOW.getTime() - n * DAY_MS));
}

/** A complete daily run `ageDays` old, locked (encrypted) unless the manifest says otherwise. */
function run(ageDays: number, manifest: Partial<Manifest> = {}, overrides: Partial<RunSummary> = {}): RunSummary {
  const runId = dayId(ageDays);
  return {
    runId,
    folderId: `folder-${runId}`,
    kind: "daily",
    complete: true,
    manifest: makeManifest({ runId, encryption: ENCRYPTED, ...manifest }),
    ageDays,
    ...overrides,
  };
}

function unfinished(ageDays: number): RunSummary {
  const runId = dayId(ageDays);
  return { runId, folderId: `folder-${runId}`, kind: "daily", complete: false, manifest: null, ageDays };
}

/** An en dash or an em dash, built from char codes so this file holds neither. */
const DASHES = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);

const checkedYesterday = { lastVerifiedAt: new Date(NOW.getTime() - DAY_MS).toISOString() };

describe("assessHealth", () => {
  it("is ok for a fresh, complete, locked, recently checked backup", () => {
    const health = assessHealth([run(0)], NOW, checkedYesterday);
    expect(health).toEqual({ status: "ok", lastCompleteRunId: dayId(0), reasons: [] });
  });

  it("is ok with no extra information at all (nothing to check against)", () => {
    expect(assessHealth([run(1)], NOW).status).toBe("ok");
  });

  it("is failing when there is no run at all", () => {
    expect(assessHealth([], NOW, checkedYesterday)).toEqual({
      status: "failing",
      lastCompleteRunId: null,
      reasons: ["There is no complete backup yet."],
    });
  });

  it("is failing when there are runs but none is complete, or only monthly copies exist", () => {
    expect(assessHealth([unfinished(0), unfinished(1)], NOW).reasons).toEqual(["There is no complete backup yet."]);
    const monthly = run(40, {}, { kind: "monthly", runId: "2026-10" });
    expect(assessHealth([monthly], NOW)).toMatchObject({ status: "failing", lastCompleteRunId: null });
  });

  it("ignores an unfinished run when picking the newest complete one", () => {
    const health = assessHealth([unfinished(0), run(1), run(2)], NOW, checkedYesterday);
    expect(health).toEqual({ status: "ok", lastCompleteRunId: dayId(1), reasons: [] });
  });

  it("picks the newest complete run however the list is ordered", () => {
    expect(assessHealth([run(2), run(0), run(1)], NOW, checkedYesterday).lastCompleteRunId).toBe(dayId(0));
  });

  it("is failing, and says 2 days, when the newest complete run is 3 days old", () => {
    const health = assessHealth([run(3), run(4)], NOW, checkedYesterday);
    expect(health.status).toBe("failing");
    expect(health.lastCompleteRunId).toBe(dayId(3));
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toContain("No complete backup in the last 2 days");
    expect(health.reasons[0]).toContain(dayId(3));
  });

  it("is still ok when the newest complete run is 2 days old", () => {
    expect(assessHealth([run(2)], NOW, checkedYesterday).status).toBe("ok");
  });

  it("is a warning when the newest complete run is partial", () => {
    const health = assessHealth([run(0, { status: "partial" })], NOW, checkedYesterday);
    expect(health.status).toBe("warning");
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toContain("could not be copied");
  });

  it("says how many files were skipped, and that the page shows the count, never a list of names", () => {
    const skipped = (n: number) => Array.from({ length: n }, (_, i) => ({ pathname: `hidden:${i}`, reason: "too big" }));
    const blobs = (n: number) => ({ index: null, count: 5, totalBytes: 100, skipped: skipped(n) });

    const three = assessHealth([run(0, { status: "partial", blobs: blobs(3) })], NOW, checkedYesterday).reasons[0];
    expect(three).toBe(
      `3 files in the newest backup (${dayId(0)}) could not be copied, so it is only partly complete. The Backups page shows how many were skipped, not which ones.`
    );
    expect(assessHealth([run(0, { status: "partial", blobs: blobs(1) })], NOW, checkedYesterday).reasons[0]).toMatch(/^1 file in the newest backup/);

    // A partial manifest that lists no skipped file still gets a sentence that makes sense.
    const none = assessHealth([run(0, { status: "partial", blobs: blobs(0) })], NOW, checkedYesterday).reasons[0];
    expect(none).toMatch(/^Some files in the newest backup/);
    for (const text of [three, none]) expect(text).not.toContain("lists which ones");
  });

  it("is a warning, saying not locked, when the newest manifest is not encrypted", () => {
    const health = assessHealth([run(0, { encryption: "none" })], NOW, checkedYesterday);
    expect(health.status).toBe("warning");
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toContain("not locked");
  });

  it("looks only at the newest complete run for partial and not-locked", () => {
    const older = [run(1, { status: "partial", encryption: "none" })];
    expect(assessHealth([run(0), ...older], NOW, checkedYesterday)).toMatchObject({ status: "ok", reasons: [] });
  });

  it("is a warning when the backup has never been checked, or not within 8 days", () => {
    for (const lastVerifiedAt of [null, new Date(NOW.getTime() - 9 * DAY_MS).toISOString(), "not a date"]) {
      const health = assessHealth([run(0)], NOW, { lastVerifiedAt });
      expect(health.status, String(lastVerifiedAt)).toBe("warning");
      expect(health.reasons[0], String(lastVerifiedAt)).toContain("not been checked");
    }
  });

  it("accepts a check that is 8 days old or newer, and a clock that runs slightly ahead", () => {
    for (const ageMs of [0, 7 * DAY_MS, 8 * DAY_MS, -60 * 1000]) {
      const lastVerifiedAt = new Date(NOW.getTime() - ageMs).toISOString();
      expect(assessHealth([run(0)], NOW, { lastVerifiedAt }).status, String(ageMs)).toBe("ok");
    }
  });

  it("does not ask for a check when there is no complete run (that is already failing)", () => {
    const health = assessHealth([], NOW, { lastVerifiedAt: null });
    expect(health.reasons).toEqual(["There is no complete backup yet."]);
  });

  it("is a warning when the second copy is configured but has no complete run", () => {
    const health = assessHealth([run(0)], NOW, { ...checkedYesterday, mirror: { configured: true, latestCompleteRunId: null } });
    expect(health.status).toBe("warning");
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toContain("second copy");
  });

  it("is a warning when the second copy is 2 or more days behind, and fine at 1 day or level", () => {
    const behind = (days: number) =>
      assessHealth([run(0)], NOW, { ...checkedYesterday, mirror: { configured: true, latestCompleteRunId: dayId(days) } });

    expect(behind(2).status).toBe("warning");
    expect(behind(2).reasons[0]).toContain("second copy");
    expect(behind(9).status).toBe("warning");
    expect(behind(1).status).toBe("ok");
    expect(behind(0).status).toBe("ok");
  });

  it("measures the second copy against the newest complete run, not against today", () => {
    // The main copy is itself 2 days old; the second copy matching it is not behind.
    const health = assessHealth([run(2)], NOW, { ...checkedYesterday, mirror: { configured: true, latestCompleteRunId: dayId(2) } });
    expect(health.status).toBe("ok");
  });

  it("calls a second copy whose newest run id is not a date behind", () => {
    const health = assessHealth([run(0)], NOW, { ...checkedYesterday, mirror: { configured: true, latestCompleteRunId: "garbage" } });
    expect(health.status).toBe("warning");
  });

  it("ignores the second copy when none is configured", () => {
    const health = assessHealth([run(0)], NOW, { ...checkedYesterday, mirror: { configured: false, latestCompleteRunId: null } });
    expect(health).toMatchObject({ status: "ok", reasons: [] });
  });

  it("warns that old backups are not being tidied when more than 40 complete daily runs exist", () => {
    const many = (count: number) => Array.from({ length: count }, (_, i) => run(i));

    const health = assessHealth(many(41), NOW, checkedYesterday);

    expect(health.status).toBe("warning");
    expect(health.reasons).toHaveLength(1);
    expect(health.reasons[0]).toContain("not being tidied");
    expect(health.reasons[0]).toContain("guardian script is not cleaning up");
    expect(assessHealth(many(40), NOW, checkedYesterday)).toMatchObject({ status: "ok", reasons: [] });
  });

  it("does not count unfinished runs or monthly copies toward the 40", () => {
    const runs = [...Array.from({ length: 40 }, (_, i) => run(i)), unfinished(41), run(60, {}, { kind: "monthly", runId: "2026-10" })];
    expect(assessHealth(runs, NOW, checkedYesterday).status).toBe("ok");
  });

  it("reports failing over warning, and lists every reason", () => {
    const health = assessHealth([run(5, { status: "partial", encryption: "none" })], NOW, {
      lastVerifiedAt: null,
      mirror: { configured: true, latestCompleteRunId: null },
    });

    expect(health.status).toBe("failing");
    expect(health.lastCompleteRunId).toBe(dayId(5));
    expect(health.reasons).toHaveLength(5);
    const text = health.reasons.join("\n");
    for (const part of ["No complete backup in the last 2 days", "could not be copied", "not locked", "not been checked", "second copy"]) {
      expect(text).toContain(part);
    }
  });

  it("writes every reason as a plain sentence with no dashes", () => {
    const worst = assessHealth([...Array.from({ length: 45 }, (_, i) => run(i + 3, { status: "partial", encryption: "none" }))], NOW, {
      lastVerifiedAt: null,
      mirror: { configured: true, latestCompleteRunId: null },
    });
    const clean = assessHealth([], NOW);

    for (const reason of [...worst.reasons, ...clean.reasons]) {
      expect(reason).not.toMatch(DASHES);
      expect(reason).toMatch(/^[A-Z]/);
      expect(reason).toMatch(/[.]$/);
    }
    expect(worst.reasons).toHaveLength(6);
  });
});

describe("assessHealth: a folder dated in the future", () => {
  const FUTURE_REASON = "A backup folder is dated in the future. Someone may be tampering with the backup vault; look at it in Drive.";
  /** A planted fake: a complete looking daily run dated far ahead, so its age clamps to 0. */
  const fake = (runId = "2099-01-01", overrides: Partial<RunSummary> = {}): RunSummary => ({
    runId,
    folderId: `fake-${runId}`,
    kind: "daily",
    complete: true,
    manifest: makeManifest({ runId, encryption: ENCRYPTED }),
    ageDays: 0,
    ...overrides,
  });

  it("is failing, with a fixed sentence that names nothing, even when a fresh real backup exists", () => {
    const health = assessHealth([fake(), run(0)], NOW, checkedYesterday);
    expect(health.status).toBe("failing");
    expect(health.reasons).toEqual([FUTURE_REASON]);
    expect(health.lastCompleteRunId).toBe(dayId(0));
    expect(health.reasons.join(" ")).not.toContain("2099");
  });

  it("never lets a fake count as the newest backup: a dead real backup is still reported, with its own date", () => {
    const health = assessHealth([fake(), run(5)], NOW, checkedYesterday);
    expect(health.status).toBe("failing");
    expect(health.lastCompleteRunId).toBe(dayId(5));
    expect(health.reasons[0]).toBe(FUTURE_REASON);
    expect(health.reasons[1]).toContain(`from ${dayId(5)}, 5 days ago`);
  });

  it("says there is no complete backup when only fakes are complete", () => {
    const health = assessHealth([fake(), fake("2099-01-02")], NOW, checkedYesterday);
    expect(health).toEqual({ status: "failing", lastCompleteRunId: null, reasons: [FUTURE_REASON, "There is no complete backup yet."] });
  });

  it("notices a future monthly copy and an unfinished or unreadable future folder too", () => {
    const monthly = fake("2099-01", { kind: "monthly" });
    const unfinishedFuture = fake("2099-03-03", { complete: false, manifest: null });
    for (const planted of [monthly, unfinishedFuture]) {
      const health = assessHealth([planted, run(0)], NOW, checkedYesterday);
      expect(health.status).toBe("failing");
      expect(health.reasons).toEqual([FUTURE_REASON]);
    }
  });

  it("gives the sentence once, however many fakes there are", () => {
    const health = assessHealth([fake(), fake("2099-01-02"), fake("2099-02", { kind: "monthly" }), run(0)], NOW, checkedYesterday);
    expect(health.reasons.filter((r) => r === FUTURE_REASON)).toHaveLength(1);
  });

  it("tolerates a run dated tomorrow, and a month that is the current one", () => {
    const tomorrow = fake(dayId(-1), { ageDays: 0 });
    const thisMonth = fake("2026-12", { kind: "monthly" });
    expect(assessHealth([tomorrow, thisMonth, run(0)], NOW, checkedYesterday)).toEqual({ status: "ok", lastCompleteRunId: dayId(-1), reasons: [] });
  });

  it("counts a run dated two days ahead and next month as the future", () => {
    expect(assessHealth([fake(dayId(-2)), run(0)], NOW, checkedYesterday).reasons).toEqual([FUTURE_REASON]);
    expect(assessHealth([fake("2027-01", { kind: "monthly" }), run(0)], NOW, checkedYesterday).reasons).toEqual([FUTURE_REASON]);
  });

  it("does not count fakes toward the 40 complete daily runs that mean old ones are not tidied", () => {
    const real = Array.from({ length: 38 }, (_, i) => run(i));
    const health = assessHealth([...real, fake("2099-01-01"), fake("2099-01-02"), fake("2099-01-03"), fake("2099-01-04")], NOW, checkedYesterday);
    expect(health.reasons).toEqual([FUTURE_REASON]);
  });

  it("does not take a second copy that holds a future run as current", () => {
    const health = assessHealth([run(0)], NOW, { lastVerifiedAt: checkedYesterday.lastVerifiedAt, mirror: { configured: true, latestCompleteRunId: "2099-01-01" } });
    expect(health.status).toBe("warning");
    expect(health.reasons).toEqual(["The second copy of the backups has no complete backup yet."]);
  });

  it("writes the sentence with no dashes", () => {
    expect(FUTURE_REASON).not.toMatch(DASHES);
  });
});
