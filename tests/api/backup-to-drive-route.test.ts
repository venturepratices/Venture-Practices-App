import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AdvanceResult } from "@/lib/drive/advance";
import { DatabaseHalfTooSlowError, DuplicateVaultKeyError, StaleTablePartError } from "@/lib/drive/backup-run";
import { WrongKeyError } from "@/lib/drive/crypto";
import { MemoryDriveStore } from "@/lib/drive/memory-store";

// The Drive backup cron. The route owns the HTTP side: the secret, the query,
// the JSON answers and the self-trigger that chains the next slice. The backup
// itself is advanceBackup (tests/lib/drive/advance.test.ts), replaced here by a
// fake for most tests; the last block runs the real one with fakes underneath.

const m = vi.hoisted(() => ({
  advance: null as null | ((...args: unknown[]) => unknown),
  after: vi.fn(),
  alertAdmins: vi.fn(),
  runBackupTick: vi.fn(),
  createGoogleDriveStore: vi.fn(),
  createBlobSource: vi.fn(),
  createDatabaseSnapshot: vi.fn(),
  report: vi.fn(),
}));

vi.mock("next/server", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/server")>()), after: m.after }));
vi.mock("@/lib/drive/advance", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/drive/advance")>();
  return { ...real, advanceBackup: (...args: Parameters<typeof real.advanceBackup>) => (m.advance ?? real.advanceBackup)(...args) };
});
vi.mock("@/lib/drive/backup-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/drive/backup-run")>()),
  runBackupTick: m.runBackupTick,
}));
// The real backup step runs under the route here: its lease must not really wait out the settle delay.
vi.mock("@/lib/drive/tick-lease", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/drive/tick-lease")>();
  return { ...real, takeLease: (...args: Parameters<typeof real.takeLease>) => real.takeLease(args[0], args[1], args[2], args[3], { ...args[4], settleMs: 0 }) };
});
vi.mock("@/lib/drive/alerts", () => ({ alertAdmins: m.alertAdmins }));
// The Sentry report of a failed cron (src/lib/cron-failure.ts): replaced, so what the route hands it can be looked at.
vi.mock("@/lib/cron-failure", () => ({ reportCronFailure: m.report }));
vi.mock("@/lib/drive/google-store", () => ({ createGoogleDriveStore: m.createGoogleDriveStore }));
vi.mock("@/lib/drive/blob-source", () => ({ createBlobSource: m.createBlobSource }));
vi.mock("@/lib/backup", () => ({ createDatabaseSnapshot: m.createDatabaseSnapshot }));

const route = await import("@/app/api/cron/backup-to-drive/route");

const SECRET = "test-cron-secret-value-12345";
const ORIGIN = "https://app.example.com";

/** `authorization` null sends no header at all. */
function request(query = "", authorization: string | null = `Bearer ${SECRET}`): Request {
  return new Request(`${ORIGIN}/api/cron/backup-to-drive${query}`, { headers: authorization ? { authorization } : {} });
}

const result = (over: Partial<AdvanceResult> = {}): AdvanceResult => ({
  runId: "2026-12-03",
  status: "complete",
  encrypted: true,
  uploaded: 4,
  remaining: 0,
  skippedFiles: 0,
  retention: null,
  mirror: null,
  health: { status: "ok", reasons: [] },
  tidyDeferred: false,
  ...over,
});

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const advance = vi.fn();

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.setSystemTime(new Date("2026-12-03T03:30:00Z"));
  m.after.mockReset();
  m.alertAdmins.mockReset();
  m.runBackupTick.mockReset();
  m.createGoogleDriveStore.mockReset();
  m.createBlobSource.mockReset();
  m.createDatabaseSnapshot.mockReset();
  m.report.mockReset();
  m.report.mockResolvedValue(undefined);
  advance.mockReset();
  advance.mockResolvedValue(result());
  m.advance = advance;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  error = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Every line the route wrote to the console, as one string. */
function consoleText(): string {
  return [warn, log, error].flatMap((spy) => spy.mock.calls.flat().map(String)).join("\n");
}

describe("GET /api/cron/backup-to-drive: who may call", () => {
  it("refuses a request with no secret, and does nothing", async () => {
    const res = await route.GET(request("", null));
    expect(res.status).toBe(401);
    expect(advance).not.toHaveBeenCalled();
  });

  it("refuses a wrong secret", async () => {
    const res = await route.GET(request("", "Bearer not-the-secret"));
    expect(res.status).toBe(401);
    expect(advance).not.toHaveBeenCalled();
  });

  it("refuses everything when CRON_SECRET is not set", async () => {
    vi.stubEnv("CRON_SECRET", "");
    const res = await route.GET(request("", "Bearer "));
    expect(res.status).toBe(401);
    expect(advance).not.toHaveBeenCalled();
  });

  it("exports the segment settings: Node runtime, always dynamic, 60 seconds", () => {
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
    expect(route.maxDuration).toBe(60);
  });
});

describe("GET /api/cron/backup-to-drive: answers", () => {
  it("says so, with a warning in the log, when Drive is not configured", async () => {
    advance.mockResolvedValue({ skipped: "drive-not-configured" });
    const res = await route.GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, skipped: "drive-not-configured" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(m.after).not.toHaveBeenCalled();
  });

  it("says so, and chains nothing, when another tick holds the lease", async () => {
    advance.mockResolvedValue({ skipped: "tick-in-progress" });
    const res = await route.GET(request("?chain=3&run=2026-12-03"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, skipped: "tick-in-progress" });
    expect(m.after).not.toHaveBeenCalled();
  });

  it("answers 200 with the result of a finished backup and chains nothing", async () => {
    const res = await route.GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, ...result() });
    expect(m.after).not.toHaveBeenCalled();
  });

  it("starts a fresh run: chain 0, no pinned run, no read-back outside the 09:30 hour", async () => {
    await route.GET(request());
    expect(advance).toHaveBeenCalledWith({ chain: 0, verify: false, runId: undefined, tidy: false, lastLink: false });
  });
});

describe("GET /api/cron/backup-to-drive: the query", () => {
  it("asks for the read-back check in UTC hour 9 on a fresh start", async () => {
    for (const time of ["2026-12-03T09:30:00Z", "2026-12-03T09:00:00Z", "2026-12-03T09:59:59Z"]) {
      advance.mockClear();
      vi.setSystemTime(new Date(time));
      await route.GET(request());
      expect(advance.mock.calls[0][0].verify).toBe(true);
    }
    for (const time of ["2026-12-03T03:30:00Z", "2026-12-03T08:59:59Z", "2026-12-03T10:00:00Z", "2026-12-03T21:30:00Z"]) {
      advance.mockClear();
      vi.setSystemTime(new Date(time));
      await route.GET(request());
      expect(advance.mock.calls[0][0].verify).toBe(false);
    }
  });

  it("never asks for the read-back check on a chained link, even in hour 9", async () => {
    vi.setSystemTime(new Date("2026-12-03T09:30:00Z"));
    await route.GET(request("?chain=2&run=2026-12-03"));
    expect(advance.mock.calls[0][0].verify).toBe(false);
  });

  it("asks for the read-back check on a tidy link in the 09:00 hour (the deferred tidy-up of the 09:30 pass), and not at other hours", async () => {
    vi.setSystemTime(new Date("2026-12-03T09:31:00Z"));
    await route.GET(request("?chain=1&run=2026-12-03&tidy=1"));
    expect(advance).toHaveBeenLastCalledWith({ chain: 1, verify: true, runId: "2026-12-03", tidy: true, lastLink: false });

    vi.setSystemTime(new Date("2026-12-03T03:31:00Z"));
    await route.GET(request("?chain=1&run=2026-12-03&tidy=1"));
    expect(advance).toHaveBeenLastCalledWith({ chain: 1, verify: false, runId: "2026-12-03", tidy: true, lastLink: false });
  });

  it("refuses a tidy value other than 1, without running anything", async () => {
    for (const tidy of ["0", "2", "true", "", "yes"]) {
      const res = await route.GET(request(`?chain=1&run=2026-12-03&tidy=${tidy}`));
      expect(res.status).toBe(400);
    }
    expect(advance).not.toHaveBeenCalled();
  });

  it("passes the chain number and a valid run id on to the backup", async () => {
    await route.GET(request("?chain=4&run=2026-12-02"));
    expect(advance).toHaveBeenCalledWith({ chain: 4, verify: false, runId: "2026-12-02", tidy: false, lastLink: false });
  });

  it("refuses a run id that is not a real date, without running anything", async () => {
    for (const run of ["2026-13-45", "yesterday", "", "../../etc", "2026-12-03%0A", "2026-02-30"]) {
      const res = await route.GET(request(`?run=${run}`));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "Bad request" });
    }
    expect(advance).not.toHaveBeenCalled();
  });

  it("refuses a chain number that is not a whole number from 0 to 20 (21 is only the tidy-only link, see below)", async () => {
    for (const chain of ["abc", "-1", "1.5", "21", "", "999", "1e1"]) {
      const res = await route.GET(request(`?chain=${chain}`));
      expect(res.status).toBe(400);
    }
    expect(advance).not.toHaveBeenCalled();
  });

  it("accepts chain 20, the last link", async () => {
    await route.GET(request("?chain=20&run=2026-12-03"));
    expect(advance).toHaveBeenCalledTimes(1);
  });

  it("accepts link 21 only as a tidy link with a run id, and nothing beyond it", async () => {
    for (const query of ["?chain=21&run=2026-12-03", "?chain=21&tidy=1", "?chain=21", "?chain=22&run=2026-12-03&tidy=1", "?chain=22&run=2026-12-03", "?chain=99&run=2026-12-03&tidy=1"]) {
      const res = await route.GET(request(query));
      expect(res.status, query).toBe(400);
      expect(await res.json()).toEqual({ ok: false, error: "Bad request" });
    }
    expect(advance).not.toHaveBeenCalled();

    const res = await route.GET(request("?chain=21&run=2026-12-03&tidy=1"));
    expect(res.status).toBe(200);
    expect(advance).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ chain: 21, runId: "2026-12-03", tidy: true, lastLink: true }));
  });

  it("tells the backup it is the last link only at the end of the chain (chain 20 and the tidy-only link 21), tidy link or not", async () => {
    for (const [query, lastLink] of [["", false], ["?chain=1&run=2026-12-03", false], ["?chain=19&run=2026-12-03", false], ["?chain=19&run=2026-12-03&tidy=1", false], ["?chain=20&run=2026-12-03", true], ["?chain=20&run=2026-12-03&tidy=1", true], ["?chain=21&run=2026-12-03&tidy=1", true]] as const) {
      advance.mockClear();
      await route.GET(request(query));
      expect(advance.mock.calls[0][0].lastLink, query).toBe(lastLink);
    }
  });
});

describe("GET /api/cron/backup-to-drive: chaining the next slice", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response("{}"));
    vi.stubGlobal("fetch", fetchMock);
  });

  async function runScheduled(): Promise<void> {
    expect(m.after).toHaveBeenCalledTimes(1);
    await (m.after.mock.calls[0][0] as () => Promise<void>)();
  }

  it("schedules exactly one call after an unfinished slice, to this route, with the next chain number and the run id", async () => {
    advance.mockResolvedValue(result({ status: "in-progress", remaining: 30 }));
    const res = await route.GET(request("?chain=2&run=2026-12-02"));
    expect(res.status).toBe(200);

    await runScheduled();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=3&run=2026-12-03`);
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("starts the chain at link 1 from a fresh start", async () => {
    advance.mockResolvedValue(result({ status: "in-progress" }));
    await route.GET(request());
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=1&run=2026-12-03`);
  });

  it("uses the run id the backup reports, so a chain that crossed midnight stays in its run", async () => {
    advance.mockResolvedValue(result({ status: "in-progress", runId: "2026-12-02" }));
    vi.setSystemTime(new Date("2026-12-03T00:00:30Z"));
    await route.GET(request("?chain=5&run=2026-12-02"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=6&run=2026-12-02`);
  });

  it("asks for a tidy link (tidy=1) when the backup deferred its tidy-up, and for a plain link otherwise", async () => {
    advance.mockResolvedValue(result({ status: "complete", tidyDeferred: true }));
    await route.GET(request("?chain=2&run=2026-12-03"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=3&run=2026-12-03&tidy=1`);
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal).toBeInstanceOf(AbortSignal);

    m.after.mockClear();
    fetchMock.mockClear();
    advance.mockResolvedValue(result({ status: "in-progress" }));
    await route.GET(request("?chain=2&run=2026-12-03"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).not.toContain("tidy");
  });

  it("keeps the chain cap for a deferred tidy-up: a tidy link at chain 19 and one tidy-only link past the last copying link", async () => {
    advance.mockResolvedValue(result({ status: "complete", tidyDeferred: true }));
    await route.GET(request("?chain=19&run=2026-12-03"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=20&run=2026-12-03&tidy=1`);
  });

  it("schedules ONE tidy-only link after the last link when that link had to put its tidy-up off (finished run, tidy-up left)", async () => {
    for (const status of ["partial", "complete"] as const) {
      m.after.mockClear();
      fetchMock.mockClear();
      advance.mockResolvedValue(result({ status, tidyDeferred: true }));
      await route.GET(request("?chain=20&run=2026-12-03"));
      await runScheduled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(`${ORIGIN}/api/cron/backup-to-drive?chain=21&run=2026-12-03&tidy=1`);
    }
  });

  it("schedules nothing after the last link when the run is unfinished, or when nothing was put off", async () => {
    for (const over of [{ status: "in-progress" as const, tidyDeferred: true }, { status: "partial" as const }, { status: "complete" as const, mirror: { status: "in-progress" as const, copied: 2, remaining: 9 } }]) {
      advance.mockResolvedValue(result(over));
      const res = await route.GET(request("?chain=20&run=2026-12-03"));
      expect(res.status).toBe(200);
    }
    expect(m.after).not.toHaveBeenCalled();
  });

  it("never schedules past the tidy-only link, even when it defers again, is unfinished or leaves the second vault half done", async () => {
    for (const over of [
      { status: "complete" as const, tidyDeferred: true },
      { status: "partial" as const, tidyDeferred: true },
      { status: "in-progress" as const, tidyDeferred: true },
      { status: "in-progress" as const },
      { status: "complete" as const, mirror: { status: "in-progress" as const, copied: 2, remaining: 9 }, tidyDeferred: true },
    ]) {
      advance.mockResolvedValue(result(over));
      const res = await route.GET(request("?chain=21&run=2026-12-03&tidy=1"));
      expect(res.status).toBe(200);
    }
    expect(m.after).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("also carries on while the second vault is still being filled", async () => {
    advance.mockResolvedValue(result({ status: "complete", mirror: { status: "in-progress", copied: 3, remaining: 40 } }));
    await route.GET(request("?chain=1&run=2026-12-03"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toContain("chain=2");
  });

  it("does not chain when the second vault is done, failed or off", async () => {
    for (const mirror of [null, { status: "complete" as const, copied: 3, remaining: 0 }, { status: "failed" as const, copied: 0, remaining: 0 }, { status: "nothing-to-do" as const, copied: 0, remaining: 0 }]) {
      m.after.mockClear();
      advance.mockResolvedValue(result({ status: "complete", mirror }));
      await route.GET(request());
      expect(m.after).not.toHaveBeenCalled();
    }
  });

  it("schedules nothing at chain 20, the end of the chain (the 09:30 pass is the safety net)", async () => {
    advance.mockResolvedValue(result({ status: "in-progress" }));
    const res = await route.GET(request("?chain=20&run=2026-12-03"));
    expect(res.status).toBe(200);
    expect(m.after).not.toHaveBeenCalled();
  });

  it("schedules one more link at chain 19", async () => {
    advance.mockResolvedValue(result({ status: "in-progress" }));
    await route.GET(request("?chain=19&run=2026-12-03"));
    await runScheduled();
    expect(fetchMock.mock.calls[0][0]).toContain("chain=20");
  });

  it("swallows a failed or timed-out call and never writes the secret to the log", async () => {
    advance.mockResolvedValue(result({ status: "in-progress" }));
    for (const failure of [new Error(`connect refused for Bearer ${SECRET}`), new DOMException("The operation was aborted due to timeout", "TimeoutError")]) {
      m.after.mockClear();
      fetchMock.mockRejectedValue(failure);
      await route.GET(request());
      await expect(runScheduled()).resolves.toBeUndefined();
    }
    expect(consoleText()).not.toContain(SECRET);
  });

  it("gives up waiting for the next link after 5 seconds", async () => {
    advance.mockResolvedValue(result({ status: "in-progress" }));
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await route.GET(request());
    await runScheduled();
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it("schedules nothing when the backup throws", async () => {
    advance.mockRejectedValue(new Error("boom"));
    await route.GET(request());
    expect(m.after).not.toHaveBeenCalled();
  });
});

describe("GET /api/cron/backup-to-drive: failures", () => {
  it("answers 500 with a fixed message and never the error's text", async () => {
    advance.mockRejectedValue(new WrongKeyError("SECRET-KEY-DETAIL: key AAAA-BBBB-CCCC does not open the vault"));
    const res = await route.GET(request());
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(text).not.toContain("SECRET-KEY-DETAIL");
    expect(text).not.toContain("AAAA-BBBB-CCCC");
  });

  it("logs a fixed warning, not the error's text", async () => {
    advance.mockRejectedValue(new Error("SECRET-RAW-TEXT with a url https://user:pass@example.com/x"));
    await route.GET(request());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(consoleText()).not.toContain("SECRET-RAW-TEXT");
    expect(consoleText()).not.toContain("user:pass");
    expect(consoleText()).not.toContain(SECRET);
  });
});

describe("GET /api/cron/backup-to-drive: telling Sentry about a failure (and never what the error says)", () => {
  const FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWx";
  const LEAK = `Google Drive refused file ${FILE_ID} (tables/tasks.part-0001.json.gz) for Bearer ${SECRET} at https://www.googleapis.com/upload/drive/v3/files?upload_id=SECRET-SESSION`;
  const LEAKS = [SECRET, FILE_ID, "tasks.part", "googleapis", "SECRET-SESSION", "Bearer"];

  /** Everything Sentry could be handed from a reported error: its name, message, stack, cause and own fields. */
  function everythingIn(reported: unknown): string {
    const e = reported as Error & { cause?: unknown };
    return JSON.stringify([e.name, e.message, e.stack, e.cause, Object.getOwnPropertyNames(e), Object.entries(e)]);
  }

  it("answers the fixed 500 and reports ONE sanitized failure, tagged by the job, when the backup throws", async () => {
    class DriveHttpError extends Error {
      constructor(message: string) {
        super(message, { cause: new Error(`inner ${FILE_ID}`) });
        this.name = "DriveHttpError";
      }
    }
    advance.mockRejectedValue(new DriveHttpError(LEAK));

    const res = await route.GET(request());

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(m.report).toHaveBeenCalledTimes(1);
    const [job, reported] = m.report.mock.calls[0];
    expect(job).toBe("backup-to-drive");
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).name).toBe("DriveBackupFailure");
    expect((reported as Error).message).toBe("Drive backup failed (DriveHttpError)");
    expect((reported as Error & { cause?: unknown }).cause).toBeUndefined();
    for (const leak of LEAKS) {
      expect(everythingIn(reported)).not.toContain(leak);
      expect(text).not.toContain(leak);
      expect(consoleText()).not.toContain(leak);
    }
  });

  it("reports the kind of failure as 'unknown error' when what was thrown is not an Error, never its text", async () => {
    advance.mockRejectedValue(LEAK);
    const res = await route.GET(request());
    expect(res.status).toBe(500);
    expect(m.report).toHaveBeenCalledTimes(1);
    expect((m.report.mock.calls[0][1] as Error).message).toBe("Drive backup failed (unknown error)");
    for (const leak of LEAKS) expect(everythingIn(m.report.mock.calls[0][1])).not.toContain(leak);
  });

  it("does not pass on an error name that is not a plain identifier (a name could be set to anything)", async () => {
    for (const name of [`SECRET-NAME ${SECRET}`, "has spaces", "", "A".repeat(200), "tables/x.gz"]) {
      m.report.mockClear();
      const failure = new Error("x");
      failure.name = name;
      advance.mockRejectedValue(failure);
      await route.GET(request());
      expect((m.report.mock.calls[0][1] as Error).message, name).toBe("Drive backup failed (unknown error)");
    }
  });

  it("waits for the report before it answers (a function can be frozen the moment it answers)", async () => {
    let finished = false;
    m.report.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      finished = true;
    });
    advance.mockRejectedValue(new Error("boom"));
    const res = await route.GET(request());
    expect(res.status).toBe(500);
    expect(finished).toBe(true);
  });

  it("reports nothing when the backup does not throw: finished, unfinished (and chaining), put off, skipped, refused", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));
    for (const [answer, query] of [
      [result(), ""],
      [result({ status: "in-progress", remaining: 9 }), "?chain=2&run=2026-12-03"],
      [result({ tidyDeferred: true }), "?chain=2&run=2026-12-03"],
      [{ skipped: "drive-not-configured" }, ""],
      [{ skipped: "tick-in-progress" }, ""],
    ] as const) {
      advance.mockResolvedValue(answer);
      const res = await route.GET(request(query));
      expect(res.status).toBe(200);
    }
    for (const [query, authorization] of [["", null], ["", "Bearer wrong"], ["?chain=abc", `Bearer ${SECRET}`], ["?run=not-a-date", `Bearer ${SECRET}`], ["?chain=21", `Bearer ${SECRET}`]] as const) {
      await route.GET(request(query, authorization));
    }
    expect(m.report).not.toHaveBeenCalled();
  });
});

describe("GET /api/cron/backup-to-drive: with the real backup step underneath", () => {
  const FAKE_DRIVE_ENV = {
    GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: JSON.stringify({ client_email: "bot@example.iam.gserviceaccount.com", private_key: "FAKE-KEY-NOT-REAL" }),
    GOOGLE_DRIVE_BACKUP_FOLDER_ID: "fake-folder",
  };

  beforeEach(() => {
    m.advance = null;
    // Nothing from the real environment leaks in: every variable the step reads is set here.
    for (const name of [
      "GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON",
      "GOOGLE_DRIVE_BACKUP_FOLDER_ID",
      "GOOGLE_DRIVE_IMPERSONATE_EMAIL",
      "GOOGLE_DRIVE_MIRROR_SERVICE_ACCOUNT_JSON",
      "GOOGLE_DRIVE_MIRROR_FOLDER_ID",
      "GOOGLE_DRIVE_MIRROR_IMPERSONATE_EMAIL",
      "BACKUP_ENCRYPTION_KEY",
      "VERCEL_GIT_COMMIT_SHA",
      "VERCEL_ENV",
    ]) {
      vi.stubEnv(name, "");
    }
    m.createBlobSource.mockReturnValue({ list: async () => [], open: async () => undefined });
  });

  it("answers 200 skipped when no Drive variable is set", async () => {
    const res = await route.GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, skipped: "drive-not-configured" });
    expect(m.runBackupTick).not.toHaveBeenCalled();
    expect(m.alertAdmins).not.toHaveBeenCalled();
  });

  it("still answers 200 skipped, and alerts once, when production has no Drive variable", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const res = await route.GET(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: false, skipped: "drive-not-configured" });
    expect(m.alertAdmins).toHaveBeenCalledTimes(1);
  });

  it("passes a valid ?run= to the backup tick as the run to continue", async () => {
    vi.stubEnv("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", FAKE_DRIVE_ENV.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", FAKE_DRIVE_ENV.GOOGLE_DRIVE_BACKUP_FOLDER_ID);
    m.createGoogleDriveStore.mockReturnValue(new MemoryDriveStore());
    m.runBackupTick.mockResolvedValue({ runId: "2026-12-02", status: "in-progress", uploaded: 5, remaining: 9, skipped: [], encrypted: false });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}")));

    const res = await route.GET(request("?chain=2&run=2026-12-02"));

    expect(res.status).toBe(200);
    expect(m.runBackupTick.mock.calls[0][1]).toEqual({ runId: "2026-12-02", startedAt: expect.any(Number), finish: false });
    expect(await res.json()).toMatchObject({ ok: true, runId: "2026-12-02", status: "in-progress", remaining: 9 });
    expect(m.after).toHaveBeenCalledTimes(1);
  });

  it("answers the fixed 500 for a stale unlocked table file, logs only the error's name, and alerts once with the remedy", async () => {
    vi.stubEnv("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", FAKE_DRIVE_ENV.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", FAKE_DRIVE_ENV.GOOGLE_DRIVE_BACKUP_FOLDER_ID);
    m.createGoogleDriveStore.mockReturnValue(new MemoryDriveStore());
    const stale = new StaleTablePartError();
    stale.message = "tables/tasks.part-0001.json.gz SECRET-STALE-DETAIL";
    m.runBackupTick.mockRejectedValue(stale);

    const res = await route.GET(request());

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(text).not.toContain("SECRET-STALE-DETAIL");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(consoleText()).toContain("StaleTablePartError");
    expect(consoleText()).not.toContain("SECRET-STALE-DETAIL");
    expect(consoleText()).not.toContain("tasks.part");
    expect(m.alertAdmins).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).toMatch(/Move or trash today's backup folder in the vault by hand/);
    expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).not.toMatch(/Content manager/);
    expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).not.toContain("SECRET-STALE-DETAIL");
  });

  it("answers the fixed 500 for two different vault key files, logs only the error's name, and alerts once with the remedy and no names", async () => {
    vi.stubEnv("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", FAKE_DRIVE_ENV.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", FAKE_DRIVE_ENV.GOOGLE_DRIVE_BACKUP_FOLDER_ID);
    m.createGoogleDriveStore.mockReturnValue(new MemoryDriveStore());
    const duplicate = new DuplicateVaultKeyError();
    duplicate.message = "SECRET-DUPLICATE-DETAIL id=1AbCdEf";
    m.runBackupTick.mockRejectedValue(duplicate);

    const res = await route.GET(request());

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(consoleText()).toContain("DuplicateVaultKeyError");
    expect(m.alertAdmins).toHaveBeenCalledTimes(1);
    const alert = JSON.stringify(m.alertAdmins.mock.calls[0][0]);
    expect(alert).toMatch(/more than one different key file/);
    expect(alert).toMatch(/Do not delete anything until you are sure/);
    for (const leak of ["SECRET-DUPLICATE-DETAIL", "1AbCdEf"]) {
      expect(text).not.toContain(leak);
      expect(consoleText()).not.toContain(leak);
      expect(alert).not.toContain(leak);
    }
  });

  it("answers the fixed 500 for a database copy that ran out of its time box, logs only the error's name, and alerts once in fixed words", async () => {
    vi.stubEnv("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", FAKE_DRIVE_ENV.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", FAKE_DRIVE_ENV.GOOGLE_DRIVE_BACKUP_FOLDER_ID);
    m.createGoogleDriveStore.mockReturnValue(new MemoryDriveStore());
    const slow = new DatabaseHalfTooSlowError();
    slow.message = "SECRET-SLOW-DETAIL tables/tasks.part-0002.json.gz id=1AbCdEf";
    m.runBackupTick.mockRejectedValue(slow);

    const res = await route.GET(request());

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(consoleText()).toContain("DatabaseHalfTooSlowError");
    expect(m.after).not.toHaveBeenCalled();
    expect(m.alertAdmins).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).toMatch(/did not finish inside its time limit/);
    for (const leak of ["SECRET-SLOW-DETAIL", "tasks.part", "1AbCdEf"]) {
      expect(text).not.toContain(leak);
      expect(consoleText()).not.toContain(leak);
      expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).not.toContain(leak);
    }
  });

  it("alerts the admins once and answers 500 without the error text when the backup throws", async () => {
    vi.stubEnv("GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON", FAKE_DRIVE_ENV.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);
    vi.stubEnv("GOOGLE_DRIVE_BACKUP_FOLDER_ID", FAKE_DRIVE_ENV.GOOGLE_DRIVE_BACKUP_FOLDER_ID);
    m.createGoogleDriveStore.mockReturnValue(new MemoryDriveStore());
    m.runBackupTick.mockRejectedValue(new WrongKeyError("SECRET-WRONG-KEY-DETAIL"));

    const res = await route.GET(request());

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: "Backup failed" });
    expect(text).not.toContain("SECRET-WRONG-KEY-DETAIL");
    expect(m.alertAdmins).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.alertAdmins.mock.calls[0][0])).not.toContain("SECRET-WRONG-KEY-DETAIL");
    expect(consoleText()).not.toContain("SECRET-WRONG-KEY-DETAIL");
  });
});
