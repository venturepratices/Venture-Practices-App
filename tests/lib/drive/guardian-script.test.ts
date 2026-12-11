import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BLOBS_FOLDER,
  DAILY_FOLDER,
  MANIFEST_FILE,
  MONTHLY_FOLDER,
  ManifestError,
  POOL_REFS_FILE,
  dateKey,
  parseManifest,
} from "@/lib/drive/format";
import { assessHealth } from "@/lib/drive/health";
import { MemoryDriveStore } from "@/lib/drive/memory-store";
import {
  KEEP_DAILY,
  KEEP_MONTHLY,
  MAX_TRASH_DAILY,
  MAX_TRASH_MONTHLY,
  MAX_TRASH_POOL,
  NEWEST_DAILY_FLOOR,
  POOL_GRACE_DAYS,
  UNFINISHED_GRACE_DAYS,
  applyRetention,
  planRetention as tsPlanRetention,
} from "@/lib/drive/retention";
import type { RetentionPlanInput, RetentionResult } from "@/lib/drive/retention";
import { isFutureRunId, manifestBelongsToRun } from "@/lib/drive/runs";
import type { RunSummary } from "@/lib/drive/types";

import { makeManifest } from "./fixtures";

/**
 * Tests for docs/backup-guardian.gs, the Google Apps Script that runs in the
 * vault owner's Google account, independent of the app. The script is loaded
 * into a node:vm context with stand-ins for the Apps Script services it uses
 * (Drive advanced service, UrlFetchApp, MailApp, PropertiesService, ScriptApp,
 * Session, Utilities, Logger). The stand-ins record every call, and they THROW
 * on anything the script is not meant to use, so a permanent delete, DriveApp,
 * or an unexpected Drive call fails a test instead of passing silently.
 *
 * Parity: the script's planRetention and its whole retention pass must give the
 * same answers as src/lib/drive/retention.ts on the same vault.
 */

const SCRIPT_FILE = fileURLToPath(new URL("../../../docs/backup-guardian.gs", import.meta.url));

const NOW = new Date("2026-12-03T15:30:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const FOLDER_MIME = "application/vnd.google-apps.folder";
const OAUTH_TOKEN = "test-oauth-token";
const OWNER_EMAIL = "dj@example.test";

/** The run id of the day `n` days before NOW. */
function dayId(n: number): string {
  return dateKey(new Date(NOW.getTime() - n * DAY_MS));
}

/** The month id `i` months before 2026-12. */
function monthId(i: number): string {
  return new Date(Date.UTC(2026, 11 - i, 1)).toISOString().slice(0, 7);
}

// ---------------------------------------------------------------------------
// Apps Script stand-ins
// ---------------------------------------------------------------------------

type Op = "list" | "get" | "update" | "fetch";
type FakeNode = { id: string; parentId: string | null; name: string; isFolder: boolean; text: string; modifiedMs: number; trashed: boolean };
type RunOpts = { complete?: boolean; refs?: string[] | "missing" | string; rawManifest?: string; commitSha?: string };

/** A tiny Google Drive: folders and files with text, trash, paging and failure injection. */
class FakeDrive {
  readonly rootId = "root";
  readonly nodes = new Map<string, FakeNode>();
  /** Ids passed to Drive.Files.update with { trashed: true }, in order. */
  readonly trashCalls: string[] = [];
  /** Every call the script made that it must never make (permanent delete, DriveApp, odd arguments). */
  readonly forbidden: string[] = [];
  canTrashChildren = true;
  pageLimit = 1000;
  /** The script's clock runs this many milliseconds ahead of the real one, plus msPerCall for every Drive call it makes. */
  clockOffsetMs = 0;
  /** When set, the script's clock starts here instead of at the real time, so a time budget test never mixes two clocks. */
  fixedClockMs: number | null = null;
  private perCallMs = 0;
  get msPerCall(): number {
    return this.perCallMs;
  }
  /** Setting a cost per call also freezes the clock at NOW, so the only time that passes is the cost of the calls. */
  set msPerCall(value: number) {
    this.perCallMs = value;
    if (value > 0 && this.fixedClockMs === null) this.fixedClockMs = NOW.getTime();
  }
  /** Drive leaves incompleteSearch out of the answer altogether (an absent flag means the listing is complete). */
  omitIncompleteSearch = false;
  /** The ids the script asked the parents of (its last look before a trash, or a dry run's check), in order. */
  readonly parentChecks: string[] = [];
  /** After a successful trash the script's clock jumps this far (to run out the time limit between two trashes). */
  afterTrashJumpMs = 0;
  /** How many Drive.Files.list calls the script made. */
  listCalls = 0;
  /** The ids of the folders the script listed, and of the files it read, in order. */
  readonly listed: string[] = [];
  readonly fetched: string[] = [];
  /** Files Drive refuses to hand over (a Google-native file answers 403 to alt=media). */
  readonly forbiddenFetch = new Set<string>();
  /** Called after each folder listing was answered (lets a test add a folder right after the script looked). */
  onList: ((folderId: string) => void) | null = null;
  private nextId = 1;
  private readonly failures: { op: Op; left: number; id?: string; message: string }[] = [];
  /** Folders whose listing Drive reports as incomplete (incompleteSearch: true). */
  readonly incompleteFor = new Set<string>();
  /** Called when the script asks Drive for the parents of a file (its last look before trashing it). Lets a test move the file first. */
  beforeParentCheck: ((id: string) => void) | null = null;
  private recheckedId: string | null = null;

  constructor() {
    this.nodes.set("root", { id: "root", parentId: null, name: "", isFolder: true, text: "", modifiedMs: NOW.getTime(), trashed: false });
  }

  /** Makes the next `times` calls of `op` (for `id` only, when given) throw a Drive service error with `message`. */
  failNext(op: Op, times = 1, id?: string, message = "Service error: Drive"): void {
    this.failures.push({ op, left: times, id, message });
  }

  private tick(): void {
    this.clockOffsetMs += this.perCallMs;
  }

  private maybeFail(op: Op, id: string): void {
    const hit = this.failures.find((f) => f.op === op && f.left > 0 && (f.id === undefined || f.id === id));
    if (!hit) return;
    hit.left -= 1;
    throw new Error(hit.message);
  }

  add(parentId: string, name: string, isFolder: boolean, text = "", modifiedMs = NOW.getTime(), id?: string): string {
    const nodeId = id ?? `n${this.nextId++}`;
    this.nodes.set(nodeId, { id: nodeId, parentId, name, isFolder, text, modifiedMs, trashed: false });
    return nodeId;
  }

  ensureFolder(parentId: string, name: string): string {
    const existing = this.live(parentId).find((n) => n.isFolder && n.name === name);
    return existing ? existing.id : this.add(parentId, name, true);
  }

  /** daily/<id> or monthly/<id> under `rootId`, like the app writes it. Returns the run folder id. */
  addRun(kind: "daily" | "monthly", id: string, opts: RunOpts = {}, rootId = this.rootId): string {
    const holder = this.ensureFolder(rootId, kind === "daily" ? DAILY_FOLDER : MONTHLY_FOLDER);
    const folder = this.add(holder, id, true);
    this.add(folder, "db-index.json", false, "{}");
    this.add(folder, "blobs-index.json.gz", false, "ENCRYPTED-JUNK-NOT-FOR-THE-GUARDIAN");
    const refs = opts.refs ?? [];
    if (refs !== "missing") this.add(folder, POOL_REFS_FILE, false, typeof refs === "string" ? refs : JSON.stringify(refs));
    if (opts.rawManifest !== undefined) {
      this.add(folder, MANIFEST_FILE, false, opts.rawManifest);
    } else if (opts.complete !== false) {
      const runId = kind === "daily" ? id : `${id}-01`;
      this.add(folder, MANIFEST_FILE, false, JSON.stringify(makeManifest({ runId, ...(opts.commitSha ? { commitSha: opts.commitSha } : {}) })));
    }
    return folder;
  }

  /** A pool file written `ageDays` days before NOW. */
  addPool(store: "main" | "assets", name: string, ageDays: number, rootId = this.rootId): string {
    const folder = this.ensureFolder(this.ensureFolder(rootId, BLOBS_FOLDER), store);
    return this.add(folder, name, false, `pool bytes of ${name}`, NOW.getTime() - ageDays * DAY_MS);
  }

  live(parentId: string): FakeNode[] {
    return [...this.nodes.values()].filter((n) => n.parentId === parentId && !n.trashed);
  }

  isTrashed(node: FakeNode): boolean {
    for (let cur: FakeNode | undefined = node; cur; cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined) if (cur.trashed) return true;
    return false;
  }

  private refuse(what: string): never {
    this.forbidden.push(what);
    throw new Error(`The script made a call it must not make: ${what}`);
  }

  // Drive.Files.list
  apiList(args: Record<string, unknown>): { files: Record<string, string>[]; nextPageToken?: string; incompleteSearch?: boolean } {
    this.tick();
    this.listCalls += 1;
    const match = /^'([A-Za-z0-9_-]+)' in parents and trashed = false$/.exec(String(args?.q));
    if (!match) this.refuse(`Drive.Files.list with query ${String(args?.q)}`);
    if (args.supportsAllDrives !== true || args.includeItemsFromAllDrives !== true) this.refuse("Drive.Files.list without the Shared Drive flags");
    if (typeof args.fields !== "string" || !args.fields.includes("files(") || !args.fields.includes("nextPageToken") || !args.fields.includes("incompleteSearch")) this.refuse("Drive.Files.list with odd fields (it must ask for incompleteSearch)");
    const folderId = match[1];
    this.listed.push(folderId);
    this.maybeFail("list", folderId);
    const folder = this.nodes.get(folderId);
    if (!folder || !folder.isFolder) throw new Error(`File not found: ${folderId}`);
    const kids = this.isTrashed(folder) ? [] : this.live(folderId);
    const start = typeof args.pageToken === "string" ? Number(args.pageToken) : 0;
    const size = Math.min(typeof args.pageSize === "number" ? args.pageSize : 100, this.pageLimit);
    const page = kids.slice(start, start + size).map((n) => ({
      id: n.id,
      name: n.name,
      mimeType: n.isFolder ? FOLDER_MIME : "application/octet-stream",
      modifiedTime: Number.isNaN(n.modifiedMs) ? "not a date" : new Date(n.modifiedMs).toISOString(),
    }));
    const flag = this.omitIncompleteSearch ? {} : { incompleteSearch: this.incompleteFor.has(folderId) };
    const answer = start + size < kids.length ? { files: page, nextPageToken: String(start + size), ...flag } : { files: page, ...flag };
    this.onList?.(folderId);
    return answer;
  }

  // Drive.Files.get: what the account may do in a folder, or the parents of a file (the last look before trashing it)
  apiGet(id: string, args: Record<string, unknown>): { id?: string; capabilities?: { canTrashChildren: boolean }; parents?: string[] } {
    this.tick();
    if (args?.supportsAllDrives !== true || typeof args.fields !== "string") this.refuse("Drive.Files.get without the Shared Drive flag or fields");
    this.maybeFail("get", id);
    const wantsParents = args.fields.includes("parents");
    if (wantsParents) {
      this.parentChecks.push(id);
      this.beforeParentCheck?.(id);
    }
    const node = this.nodes.get(id);
    if (!node || node.trashed) throw new Error(`File not found: ${id}`);
    if (wantsParents) this.recheckedId = id;
    return {
      ...(args.fields.includes("capabilities") ? { capabilities: { canTrashChildren: this.canTrashChildren } } : {}),
      ...(wantsParents && node.parentId ? { id, parents: [node.parentId] } : {}),
    };
  }

  // Drive.Files.update: the only write the script may make, and only { trashed: true }
  apiUpdate(resource: Record<string, unknown>, id: string, media: unknown, args: Record<string, unknown>): { id: string } {
    this.tick();
    if (!resource || Object.keys(resource).join(",") !== "trashed" || resource.trashed !== true) this.refuse("Drive.Files.update with anything but { trashed: true }");
    if (media !== null && media !== undefined) this.refuse("Drive.Files.update with file content");
    if (args?.supportsAllDrives !== true) this.refuse("Drive.Files.update without supportsAllDrives");
    if (this.recheckedId !== id) this.refuse("Drive.Files.update without looking at the parents of that file just before");
    this.maybeFail("update", id);
    const node = this.nodes.get(id);
    if (!node || node.trashed) throw new Error(`File not found: ${id}`);
    if (node.parentId === null) throw new Error("The root folder cannot be trashed");
    if (!this.canTrashChildren) throw new Error("The user does not have sufficient permissions for this file.");
    node.trashed = true;
    this.recheckedId = null;
    this.trashCalls.push(id);
    this.clockOffsetMs += this.afterTrashJumpMs;
    return { id };
  }

  // UrlFetchApp.fetch of https://www.googleapis.com/drive/v3/files/<id>?alt=media&supportsAllDrives=true
  apiFetch(url: string, opts: { headers?: Record<string, string> } | undefined): { getResponseCode(): number; getContentText(): string } {
    this.tick();
    const match = /^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/([A-Za-z0-9_-]+)\?alt=media&supportsAllDrives=true$/.exec(url);
    if (!match) this.refuse(`UrlFetchApp.fetch of ${url}`);
    if (opts?.headers?.Authorization !== `Bearer ${OAUTH_TOKEN}`) this.refuse("UrlFetchApp.fetch without the script's own OAuth token");
    this.fetched.push(match[1]);
    if (this.forbiddenFetch.has(match[1])) return { getResponseCode: () => 403, getContentText: () => "forbidden" };
    this.maybeFail("fetch", match[1]);
    const node = this.nodes.get(match[1]);
    if (!node || node.trashed || node.isFolder) return { getResponseCode: () => 404, getContentText: () => "not found" };
    return { getResponseCode: () => 200, getContentText: () => node.text };
  }
}

/** A stand-in that records, and throws (and records) when the script touches anything it should not. */
function strict<T extends object>(name: string, target: T, forbidden: string[]): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop === "symbol" || prop in obj) return Reflect.get(obj, prop, receiver);
      forbidden.push(`${name}.${prop}`);
      throw new Error(`The script used ${name}.${prop}, which it must not use`);
    },
  });
}

type Mail = { to: string; subject: string; body: string };
type TriggerBuilder = {
  timeBased(): TriggerBuilder;
  everyDays(n: number): TriggerBuilder;
  atHour(h: number): TriggerBuilder;
  create(): { getUniqueId(): string };
};
type FakeTrigger = { id: string; handler: string; kind: string; everyDays: number | null; atHour: number | null };

function makeEnv(drive: FakeDrive, initialProps: Record<string, string> = { VAULT_FOLDER_ID: "root" }) {
  const mails: Mail[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const props = new Map<string, string>(Object.entries(initialProps));
  const propWrites: string[] = [];
  const triggers: FakeTrigger[] = [];
  let nextTrigger = 1;
  const f = drive.forbidden;

  // The script's Date.now() is the real clock plus whatever the fake drive has added, so a test can run out the time budget.
  class ClockDate extends Date {
    static now(): number {
      return (drive.fixedClockMs ?? Date.now()) + drive.clockOffsetMs;
    }
  }

  const sandbox = {
    Date: ClockDate,
    Drive: strict(
      "Drive",
      {
        Files: strict(
          "Drive.Files",
          {
            list: (args: Record<string, unknown>) => drive.apiList(args),
            get: (id: string, args: Record<string, unknown>) => drive.apiGet(id, args),
            update: (resource: Record<string, unknown>, id: string, media: unknown, args: Record<string, unknown>) => drive.apiUpdate(resource, id, media, args),
          },
          f
        ),
      },
      f
    ),
    // The built-in DriveApp is not allowed at all: Google's reference says Shared Drive items need the advanced service.
    DriveApp: strict("DriveApp", {}, f),
    UrlFetchApp: strict("UrlFetchApp", { fetch: (url: string, opts?: { headers?: Record<string, string> }) => drive.apiFetch(url, opts) }, f),
    ScriptApp: strict(
      "ScriptApp",
      {
        getOAuthToken: () => OAUTH_TOKEN,
        getProjectTriggers: () =>
          triggers.map((t) => ({ getHandlerFunction: () => t.handler, getUniqueId: () => t.id })),
        deleteTrigger: (trigger: { getUniqueId(): string }) => {
          const index = triggers.findIndex((t) => t.id === trigger.getUniqueId());
          if (index >= 0) triggers.splice(index, 1);
        },
        newTrigger: (handler: string) => {
          const draft: FakeTrigger = { id: `t${nextTrigger++}`, handler, kind: "", everyDays: null, atHour: null };
          const builder: TriggerBuilder = {
            timeBased: () => {
              draft.kind = "time";
              return builder;
            },
            everyDays: (n: number) => {
              draft.everyDays = n;
              return builder;
            },
            atHour: (h: number) => {
              draft.atHour = h;
              return builder;
            },
            create: () => {
              triggers.push(draft);
              return { getUniqueId: () => draft.id };
            },
          };
          return builder;
        },
      },
      f
    ),
    MailApp: strict(
      "MailApp",
      {
        sendEmail: (...args: unknown[]) => {
          if (args.length !== 3 || args.some((a) => typeof a !== "string")) throw new Error("MailApp.sendEmail must be called with (to, subject, body) strings");
          mails.push({ to: args[0] as string, subject: args[1] as string, body: args[2] as string });
        },
      },
      f
    ),
    Session: strict("Session", { getEffectiveUser: () => ({ getEmail: () => OWNER_EMAIL }) }, f),
    PropertiesService: strict(
      "PropertiesService",
      {
        getScriptProperties: () =>
          strict(
            "ScriptProperties",
            {
              getProperty: (key: string) => props.get(key) ?? null,
              setProperty: (key: string, value: string) => {
                propWrites.push(key);
                props.set(key, value);
              },
            },
            f
          ),
      },
      f
    ),
    Utilities: strict("Utilities", { sleep: (ms: number) => void sleeps.push(ms) }, f),
    Logger: strict("Logger", { log: (message: unknown) => void logs.push(String(message)) }, f),
  };

  return { sandbox, mails, logs, sleeps, props, propWrites, triggers };
}

/** Anything that came back from the vm as a value of the test's own realm (JSON round trip; the script's results have no NaN or undefined that matter). */
function plain<T>(value: unknown): T {
  return (value === undefined ? undefined : JSON.parse(JSON.stringify(value))) as T;
}

type Guardian = ReturnType<typeof loadGuardian>;

function loadGuardian(drive: FakeDrive = new FakeDrive(), initialProps?: Record<string, string>) {
  const env = makeEnv(drive, initialProps);
  const context = vm.createContext(env.sandbox);
  vm.runInContext(readFileSync(SCRIPT_FILE, "utf8"), context, { filename: "backup-guardian.gs" });
  return {
    ...env,
    drive,
    context,
    /** Calls a global function of the script. Arguments are passed as they are (NaN and undefined survive); the result is copied out. */
    call<T = unknown>(name: string, ...args: unknown[]): T {
      const fn = (context as Record<string, unknown>)[name];
      if (typeof fn !== "function") throw new Error(`docs/backup-guardian.gs does not define ${name}()`);
      return plain<T>((fn as (...a: unknown[]) => unknown)(...args));
    },
    /** A top-level const of the script. */
    constant<T = unknown>(name: string): T {
      return vm.runInContext(name, context) as T;
    },
  };
}

type Report = {
  label: string;
  watchdog: { kind: "none" | "stale"; newestCompleteRunId: string | null; ageDays: number | null; message: string } | null;
  retention: { trashedDaily: string[]; trashedMonthly: string[]; trashedPool: number; skipped: string | null; keptUnreadable: string[] };
  wanted: { daily: string[]; monthly: string[]; pool: number };
  /** Folders dated in the future, as "daily/<id>" or "monthly/<id>", newest first. */
  futureRuns: string[];
  /** Plain remarks that are only logged (nothing to email about). */
  notes: string[];
  watchdogAssessed: boolean;
  runs: { kind: string; runId: string; complete: boolean; hasManifestFile: boolean }[];
  parentCheck: { sample: boolean; checked: number; problems: string[] } | null;
  timedOut: boolean;
  error: string | null;
  alerts: { level: "critical" | "soft"; title: string; text: string }[];
};
type GuardianResult = { dryRun: boolean; reports: Report[]; mail: Mail | null };

function runGuardian(g: Guardian, opts: { nowMs?: number; dryRun?: boolean; budgetMs?: number } = {}): GuardianResult {
  return g.call<GuardianResult>("runGuardian", { nowMs: NOW.getTime(), dryRun: false, ...opts });
}

/** A vault where nothing needs doing: 10 complete runs, the newest from today, every pool file in use or young. */
function healthyVault(drive: FakeDrive, rootId = drive.rootId): void {
  for (let i = 0; i < 10; i += 1) drive.addRun("daily", dayId(i), { refs: ["main/logo.png__aaaa1111"] }, rootId);
  drive.addPool("main", "logo.png__aaaa1111", 20, rootId);
  drive.addPool("main", "fresh-unused.png__bbbb2222", 1, rootId);
}

/** Every test that runs the script ends by proving it made no forbidden call. */
function expectNoForbiddenCalls(drive: FakeDrive): void {
  expect(drive.forbidden).toEqual([]);
}

// ---------------------------------------------------------------------------
// The file itself
// ---------------------------------------------------------------------------

describe("docs/backup-guardian.gs: the file", () => {
  const source = () => readFileSync(SCRIPT_FILE, "utf8");

  it("defines the entry points the trigger and DJ use, and the two pure functions", () => {
    const g = loadGuardian();
    for (const name of ["dailyGuardian", "dryRunGuardian", "installTrigger", "planRetention", "assessWatchdog", "runGuardian"]) {
      expect(typeof (g.context as Record<string, unknown>)[name], name).toBe("function");
    }
  });

  it("uses the same limits as src/lib/drive/retention.ts and the 3 day staleness of health.ts", () => {
    const g = loadGuardian();
    const gs = Object.fromEntries(
      ["KEEP_DAILY", "KEEP_MONTHLY", "NEWEST_DAILY_FLOOR", "UNFINISHED_GRACE_DAYS", "MAX_TRASH_DAILY", "MAX_TRASH_MONTHLY", "MAX_TRASH_POOL", "POOL_GRACE_DAYS", "STALE_AT_DAYS"].map((n) => [n, g.constant<number>(n)])
    );
    expect(gs).toEqual({
      KEEP_DAILY,
      KEEP_MONTHLY,
      NEWEST_DAILY_FLOOR,
      UNFINISHED_GRACE_DAYS,
      MAX_TRASH_DAILY,
      MAX_TRASH_MONTHLY,
      MAX_TRASH_POOL,
      POOL_GRACE_DAYS,
      STALE_AT_DAYS: 3,
    });
    expect(gs).toEqual({
      KEEP_DAILY: 30,
      KEEP_MONTHLY: 12,
      NEWEST_DAILY_FLOOR: 7,
      UNFINISHED_GRACE_DAYS: 3,
      MAX_TRASH_DAILY: 2,
      MAX_TRASH_MONTHLY: 1,
      MAX_TRASH_POOL: 200,
      POOL_GRACE_DAYS: 3,
      STALE_AT_DAYS: 3,
    });
  });

  it("has no em dash or en dash anywhere", () => {
    const dashes = [String.fromCharCode(0x2014), String.fromCharCode(0x2013)];
    for (const dash of dashes) expect(source().includes(dash)).toBe(false);
  });

  it("carries the three step install note and says it needs no secrets and only trashes", () => {
    const head = source().slice(0, 4000);
    expect(head).toMatch(/\(1\)/);
    expect(head).toMatch(/\(2\)/);
    expect(head).toMatch(/\(3\)/);
    expect(head).toContain("VAULT_FOLDER_ID");
    expect(head).toContain("MIRROR_FOLDER_ID");
    expect(head).toContain("installTrigger");
    expect(head).toMatch(/no secrets/i);
    expect(head).toMatch(/never permanently delete/i);
  });

  it("tells a non technical person what the authorization screen will say and how to check the trigger", () => {
    const head = source().slice(0, 6000);
    expect(head).toContain("hasn't verified this app");
    expect(head).toContain('"Advanced"');
    expect(head).toContain("(unsafe)");
    expect(head).toMatch(/Triggers page/);
    expect(head).toMatch(/exactly one trigger/);
  });

  it("says the first real trash is about a month away and what the first dry run must show", () => {
    const head = source().slice(0, 6000);
    expect(head).toContain("31st daily run");
    expect(head).toMatch(/usually only happens/);
    expect(head).toContain("parent check works");
    expect(head).toContain('must NOT say "cannot trash"');
    expect(head).toMatch(/list(s)? the runs/);
  });

  it("recommends one guardian per Google account and presents MIRROR_FOLDER_ID as an optional exception", () => {
    const head = source().slice(0, 6000);
    expect(head).toContain("ONE GUARDIAN PER GOOGLE ACCOUNT");
    expect(head).toContain("second copy of this script");
    expect(head).toContain("no single account can delete both copies");
    expect(head).toContain("MIRROR_FOLDER_ID is optional");
    expect(head).toContain("removes the protection of two separate accounts");
  });

  it("has a version constant: a date and a counter", () => {
    expect(loadGuardian().constant<string>("GUARDIAN_VERSION")).toMatch(/^\d{4}-\d{2}-\d{2}-\d+$/);
    // Bumped whenever the script changes: -3 was the final wave (future-dated folders, unreadable manifests, the pool sweep re-check), -4 words the could-not-finish email from the real state.
    expect(loadGuardian().constant<string>("GUARDIAN_VERSION")).toBe("2026-12-03-4");
  });

  it("holds no email address and no folder or file id", () => {
    const text = source();
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(text).not.toMatch(/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{25,}\b/);
  });

  it("has no way to delete for good: no remove, delete or empty-trash call, no DriveApp, and never un-trashes", () => {
    const text = source();
    expect(text).not.toMatch(/\.remove\(|Files\.delete|deleteFile|emptyTrash|\.delete\(|DriveApp\./);
    expect(text).not.toMatch(/trashed:\s*false/);
    expect(text).toMatch(/trashed:\s*true/);
  });

  it("proves the stand-ins would catch a permanent delete (so the other tests are not vacuous)", () => {
    const g = loadGuardian();
    expect(() => vm.runInContext("Drive.Files.remove('x')", g.context)).toThrow(/must not use/);
    expect(() => vm.runInContext("DriveApp.getFolderById('x')", g.context)).toThrow(/must not use/);
    expect(() => vm.runInContext("Drive.Files.update({ trashed: false }, 'x', null, { supportsAllDrives: true })", g.context)).toThrow(/must not make/);
    expect(g.drive.forbidden).toEqual(["Drive.Files.remove", "DriveApp.getFolderById", "Drive.Files.update with anything but { trashed: true }"]);
  });
});

// ---------------------------------------------------------------------------
// planRetention parity
// ---------------------------------------------------------------------------

describe("planRetention: the script gives the same answer as src/lib/drive/retention.ts", () => {
  type Daily = RetentionPlanInput["daily"][number];
  /** The input without the clock: every fixture is judged at NOW. */
  type PlanInput = Omit<RetentionPlanInput, "nowMs">;
  const withNow = (input: PlanInput): RetentionPlanInput => ({ nowMs: NOW.getTime(), ...input });
  /** A planted fake: complete, dated far ahead (so its age clamps to 0). */
  const fake = (id: string): Daily => ({ id, complete: true, ageDays: 0 });
  const complete = (n: number): Daily => ({ id: dayId(n), complete: true, ageDays: n });
  const unfinished = (n: number): Daily => ({ id: dayId(n), complete: false, ageDays: n });
  const completeRuns = (count: number) => Array.from({ length: count }, (_, i) => complete(i));
  const months = (count: number) => Array.from({ length: count }, (_, i) => monthId(i));
  const junk = ["tmp", "latest", "2026-12-3", "2026-02-30", "2026-12-03-copy", "2026-12", ""];
  const shuffled = completeRuns(33).sort((a, b) => ((a.ageDays * 7) % 11) - ((b.ageDays * 7) % 11) || a.ageDays - b.ageDays);

  const fixtures: { name: string; input: PlanInput; expected?: { deleteDaily: string[]; deleteMonthly: string[]; futureRuns?: string[] } }[] = [
    { name: "31 complete dailies", input: { daily: completeRuns(31), monthly: [] }, expected: { deleteDaily: [dayId(30)], deleteMonthly: [] } },
    { name: "30 complete dailies and nothing at all", input: { daily: completeRuns(30), monthly: [] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "empty input", input: { daily: [], monthly: [] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "33 dailies in a shuffled order", input: { daily: shuffled, monthly: [] }, expected: { deleteDaily: [dayId(30), dayId(31), dayId(32)], deleteMonthly: [] } },
    { name: "13 monthlies", input: { daily: [], monthly: months(13) }, expected: { deleteDaily: [], deleteMonthly: [monthId(12)] } },
    { name: "12 monthlies", input: { daily: [], monthly: months(12) }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "smaller keepMonthly", input: { daily: [], monthly: months(5), keepMonthly: 3 }, expected: { deleteDaily: [], deleteMonthly: [monthId(3), monthId(4)] } },
    { name: "larger keepDaily", input: { daily: completeRuns(40), monthly: [], keepDaily: 35 } },
    {
      name: "junk names never counted",
      input: {
        daily: [...completeRuns(30), ...junk.map((id) => ({ id, complete: true, ageDays: 99 })), ...junk.map((id) => ({ id: `x${id}`, complete: false, ageDays: 99 }))],
        monthly: [...months(12), "latest", "2026-13", "2026-00", "2026-12-03", "2026-1", ""],
      },
      expected: { deleteDaily: [], deleteMonthly: [] },
    },
    { name: "junk names beside one extra real run and month", input: { daily: [...completeRuns(31), ...junk.map((id) => ({ id, complete: true, ageDays: 99 }))], monthly: [...months(13), "latest"] } },
    {
      name: "an unfinished run today does not count toward the 30",
      input: { daily: [unfinished(0), ...Array.from({ length: 30 }, (_, i) => complete(i + 1))], monthly: [] },
      expected: { deleteDaily: [], deleteMonthly: [] },
    },
    { name: "an unfinished run exactly 3 days old is kept", input: { daily: [unfinished(UNFINISHED_GRACE_DAYS)], monthly: [] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "an unfinished run 4 days old is deleted", input: { daily: [unfinished(UNFINISHED_GRACE_DAYS + 1), unfinished(40), complete(0)], monthly: [] }, expected: { deleteDaily: [dayId(4), dayId(40)], deleteMonthly: [] } },
    { name: "keepDaily 0 never deletes the newest complete run", input: { daily: [complete(1)], monthly: [], keepDaily: 0 }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "keepDaily 0 with an old only complete run", input: { daily: [complete(400), unfinished(0)], monthly: [], keepDaily: 0 }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "the newest 7 are never deleted (keepDaily 0)", input: { daily: completeRuns(10), monthly: [], keepDaily: 0 }, expected: { deleteDaily: [dayId(7), dayId(8), dayId(9)], deleteMonthly: [] } },
    { name: "the newest 7 are never deleted (keepDaily 3)", input: { daily: completeRuns(10), monthly: [], keepDaily: 3 }, expected: { deleteDaily: [dayId(7), dayId(8), dayId(9)], deleteMonthly: [] } },
    { name: "exactly 7 with keepDaily 0", input: { daily: completeRuns(7), monthly: [], keepDaily: 0 }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "keepDaily 8 keeps 8", input: { daily: completeRuns(10), monthly: [], keepDaily: 8 }, expected: { deleteDaily: [dayId(8), dayId(9)], deleteMonthly: [] } },
    { name: "a NaN keepDaily falls back to 30", input: { daily: completeRuns(31), monthly: [], keepDaily: Number.NaN }, expected: { deleteDaily: [dayId(30)], deleteMonthly: [] } },
    { name: "a NaN keepMonthly falls back to 12", input: { daily: [], monthly: months(13), keepMonthly: Number.NaN }, expected: { deleteDaily: [], deleteMonthly: [monthId(12)] } },
    { name: "a month boundary", input: { daily: [{ id: "2026-01-31", complete: true, ageDays: 1 }, { id: "2026-02-01", complete: true, ageDays: 0 }], monthly: ["2026-01", "2026-02"] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    {
      name: "a run listed twice is one run, complete if either copy is",
      input: { daily: [complete(0), { id: dayId(10), complete: false, ageDays: 10 }, { id: dayId(10), complete: true, ageDays: 10 }], monthly: [] },
      expected: { deleteDaily: [], deleteMonthly: [] },
    },
    { name: "a run listed twice and unfinished both times", input: { daily: [{ id: dayId(50), complete: false, ageDays: 50 }, { id: dayId(50), complete: false, ageDays: 50 }], monthly: [] }, expected: { deleteDaily: [dayId(50)], deleteMonthly: [] } },
    { name: "a duplicate with different ages uses the younger", input: { daily: [{ id: dayId(5), complete: false, ageDays: 5 }, { id: dayId(5), complete: false, ageDays: 2 }], monthly: [] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    { name: "a monthly id listed twice", input: { daily: [], monthly: [...months(13), ...months(13)] }, expected: { deleteDaily: [], deleteMonthly: [monthId(12)] } },
    { name: "mixed: old unfinished plus surplus complete plus surplus months", input: { daily: [...completeRuns(33), unfinished(60), unfinished(2)], monthly: months(15), keepMonthly: 10 } },
    // Folders dated in the future, and the age floors (defense in depth against planted folders).
    {
      name: "future dailies are ignored: never counted, kept or deleted, and reported",
      input: { daily: [...completeRuns(31), fake("2099-01-01"), fake("2026-12-05"), fake("2027-03-09")], monthly: [] },
      expected: { deleteDaily: [dayId(30)], deleteMonthly: [], futureRuns: ["2099-01-01", "2027-03-09", "2026-12-05"] },
    },
    {
      name: "forty fakes planted beside 30 real runs push nothing out",
      input: { daily: [...completeRuns(30), ...Array.from({ length: 40 }, (_, i) => fake(`2099-02-${String((i % 28) + 1).padStart(2, "0")}`))], monthly: [] },
      expected: { deleteDaily: [], deleteMonthly: [] },
    },
    {
      name: "tomorrow is tolerated, but earns no extra place (the oldest real run is only 29 days old and stays)",
      input: { daily: [...completeRuns(30), fake("2026-12-04")], monthly: [] },
      expected: { deleteDaily: [], deleteMonthly: [], futureRuns: [] },
    },
    { name: "tomorrow plus 31 real runs: only the 31st goes", input: { daily: [fake("2026-12-04"), ...completeRuns(31)], monthly: [] }, expected: { deleteDaily: [dayId(30)], deleteMonthly: [] } },
    { name: "ranked beyond the keep count but only 5 days old: kept", input: { daily: [...completeRuns(30), { id: dayId(31), complete: true, ageDays: 5 }], monthly: [] }, expected: { deleteDaily: [], deleteMonthly: [] } },
    {
      name: "the age floor follows keepDaily",
      input: { daily: [...completeRuns(10), { id: dayId(30), complete: true, ageDays: 9 }, { id: dayId(31), complete: true, ageDays: 10 }], monthly: [], keepDaily: 10 },
      expected: { deleteDaily: [dayId(31)], deleteMonthly: [] },
    },
    {
      name: "future months are ignored and reported",
      input: { daily: [], monthly: [...months(12), "2027-01", "2099-12"] },
      expected: { deleteDaily: [], deleteMonthly: [], futureRuns: ["2099-12", "2027-01"] },
    },
    { name: "13 real months beside a future one", input: { daily: [], monthly: [...months(13), "2027-01"] }, expected: { deleteDaily: [], deleteMonthly: [monthId(12)], futureRuns: ["2027-01"] } },
    {
      name: "a future run is reported once, and a name that is not a run id never",
      input: { daily: [fake("2099-01-01"), fake("2099-01-01"), fake("latest")], monthly: ["2099-01", "2099-01", "2099-13"] },
      expected: { deleteDaily: [], deleteMonthly: [], futureRuns: ["2099-01-01", "2099-01"] },
    },
    {
      name: "an unfinished future run is reported and never planned for deletion",
      input: { daily: [{ id: "2099-01-01", complete: false, ageDays: 400 }, complete(0)], monthly: [] },
      expected: { deleteDaily: [], deleteMonthly: [], futureRuns: ["2099-01-01"] },
    },
    {
      name: "gaps in the date sequence: 35 runs two days apart, the five oldest are past the keep count and over 30 days old",
      input: { daily: Array.from({ length: 35 }, (_, i) => complete(i * 2)), monthly: [] },
      expected: { deleteDaily: [60, 62, 64, 66, 68].map(dayId), deleteMonthly: [] },
    },
    {
      name: "gaps in the date sequence: a gap does not make a younger run a candidate",
      input: { daily: [...Array.from({ length: 15 }, (_, i) => complete(i)), ...Array.from({ length: 16 }, (_, i) => complete(i + 16))], monthly: [] },
      expected: { deleteDaily: [dayId(31)], deleteMonthly: [] },
    },
    {
      name: "gaps in the month sequence",
      input: { daily: [], monthly: [0, 1, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24].map(monthId) },
      expected: { deleteDaily: [], deleteMonthly: [monthId(22), monthId(24)].sort().reverse() },
    },
    { name: "tomorrow and the current month are not the future", input: { daily: [fake("2026-12-04")], monthly: ["2026-12"] }, expected: { deleteDaily: [], deleteMonthly: [], futureRuns: [] } },
  ];

  it.each(fixtures)("$name", ({ input, expected }) => {
    const ts = tsPlanRetention(withNow(input));
    const gs = loadGuardian().call("planRetention", withNow(input));
    expect(gs).toEqual(ts);
    if (expected) expect(ts).toMatchObject(expected);
  });

  it("gives the same futures and age floors at other times of day, month ends and year ends", () => {
    const gs = loadGuardian();
    const instants = ["2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z", "2027-01-31T12:00:00Z", "2028-02-29T01:00:00Z", "2026-12-03T00:00:00Z"];
    for (const iso of instants) {
      const nowMs = Date.parse(iso);
      const idAt = (n: number) => dateKey(new Date(nowMs - n * DAY_MS));
      const daily: Daily[] = [
        ...Array.from({ length: 34 }, (_, i) => ({ id: idAt(i), complete: true, ageDays: i })),
        ...[-1, -2, -3, -400].map((n) => ({ id: idAt(n), complete: true, ageDays: 0 })),
      ];
      const monthly = [0, 1, 2, 11, 12, 13, -1, -2, -13].map((n) => new Date(Date.UTC(new Date(nowMs).getUTCFullYear(), new Date(nowMs).getUTCMonth() - n, 1)).toISOString().slice(0, 7));
      const input: RetentionPlanInput = { nowMs, daily, monthly };
      expect(gs.call("planRetention", input), iso).toEqual(tsPlanRetention(input));
    }
  });

  it("refuses to plan without the current time, as the TypeScript does", () => {
    const gs = loadGuardian();
    expect(() => gs.call("planRetention", { daily: [], monthly: [] })).toThrow(/nowMs/);
    expect(() => gs.call("planRetention", { daily: [], monthly: [], nowMs: Number.NaN })).toThrow(/nowMs/);
    expect(() => gs.call("planRetention", { daily: [], monthly: [], nowMs: "2026-12-03" })).toThrow(/nowMs/);
  });

  it("the script returns exactly the fields deleteDaily, deleteMonthly and futureRuns", () => {
    expect(Object.keys(loadGuardian().call<object>("planRetention", withNow({ daily: [], monthly: [] }))).sort()).toEqual(["deleteDaily", "deleteMonthly", "futureRuns"]);
  });

  it("agrees on 600 random inputs (junk names, duplicates, odd settings, any order)", () => {
    let seed = 0x9e3779b9;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const settings: (number | undefined)[] = [undefined, undefined, undefined, 0, 1, 3, 7, 8, 10, 30, 35, Number.NaN, -5, 2.7, Number.POSITIVE_INFINITY];
    const gs = loadGuardian();
    let nonEmpty = 0;

    for (let round = 0; round < 600; round += 1) {
      const daily: Daily[] = [];
      for (let i = 0, count = Math.floor(random() * 50); i < count; i += 1) {
        const age = Math.floor(random() * 46);
        const id = random() < 0.12 ? pick(junk) : random() < 0.08 ? dayId(-Math.floor(random() * 5)) : dayId(age);
        daily.push({ id, complete: random() < 0.7, ageDays: random() < 0.15 ? Math.floor(random() * 46) : age });
      }
      const monthly: string[] = [];
      for (let i = 0, count = Math.floor(random() * 18); i < count; i += 1) monthly.push(random() < 0.1 ? pick(["latest", "2026-13", "2026-1", ""]) : monthId(Math.floor(random() * 18) - 2));
      const input: RetentionPlanInput = { nowMs: NOW.getTime(), daily, monthly, keepDaily: pick(settings), keepMonthly: pick(settings) };

      const ts = tsPlanRetention(input);
      expect(gs.call("planRetention", input), `round ${round}`).toEqual(ts);
      if (ts.deleteDaily.length > 0 || ts.deleteMonthly.length > 0) nonEmpty += 1;
    }
    // The random inputs must actually delete things often, or agreeing on "nothing" proves nothing.
    expect(nonEmpty).toBeGreaterThan(150);
  });
});

describe("planFolderPass: the folder decisions do not depend on the order the runs come in", () => {
  type FolderRun = { kind: "daily" | "monthly"; runId: string; folderId: string; complete: boolean; hasManifestFile: boolean; ageDays: number };
  const run = (kind: "daily" | "monthly", runId: string, complete: boolean, hasManifestFile: boolean, ageDays: number): FolderRun => ({
    kind,
    runId,
    folderId: `f-${kind}-${runId}`,
    complete,
    hasManifestFile,
    ageDays,
  });
  const runs: FolderRun[] = [
    run("daily", dayId(0), true, true, 0),
    run("daily", dayId(9), false, true, 9),
    run("daily", dayId(6), false, true, 6),
    run("daily", dayId(4), false, true, 4),
    run("monthly", "2020-01", false, true, 2000),
    run("monthly", "2026-12", false, true, 0),
    run("daily", dayId(12), false, false, 12),
  ];

  it("reports the unreadable runs newest first, daily and monthly mixed, however the runs are ordered", () => {
    const gs = loadGuardian();
    const forward = gs.call<{ keptUnreadable: string[]; trashedDaily: string[]; skipped: string | null }>("planFolderPass", runs, NOW.getTime());
    const backward = gs.call<{ keptUnreadable: string[] }>("planFolderPass", [...runs].reverse(), NOW.getTime());

    expect(forward.keptUnreadable).toEqual([dayId(4), dayId(6), dayId(9), "2026-12", "2020-01"].sort().reverse());
    expect(backward.keptUnreadable).toEqual(forward.keptUnreadable);
    expect(forward.trashedDaily).toEqual([dayId(12)]);
    expect(forward.skipped).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// manifest check parity
// ---------------------------------------------------------------------------

describe("isReadableManifest: the script reads a manifest.json the way parseManifest does", () => {
  const base = makeManifest();
  const encryption = { alg: "aes-256-gcm", keyId: "abcd1234", wrappedDataKey: "AAAA", wrapNonce: "BBBB", wrapTag: "CCCC" };
  const part = base.tables.teamMembers.parts[0];
  const without = <T extends object>(value: T, key: string): object => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));
  const withTables = (parts: object[]) => ({ ...base, tables: { teamMembers: { rows: 2, parts } } });

  const cases: [string, unknown][] = [
    ["a valid plain manifest", base],
    ["a valid partial manifest", { ...base, status: "partial" }],
    ["a valid encrypted manifest", { ...base, encryption }],
    ["an unknown extra field", { ...base, somethingNew: { a: 1 } }],
    ["commitSha null", { ...base, commitSha: null }],
    ["commitSha missing", without(base, "commitSha")],
    ["commitSha a number", { ...base, commitSha: 7 }],
    ["formatVersion 2", { ...base, formatVersion: 2 }],
    ["formatVersion the string 1", { ...base, formatVersion: "1" }],
    ["formatVersion missing", without(base, "formatVersion")],
    ["snapshotVersion 0", { ...base, snapshotVersion: 0 }],
    ["snapshotVersion 1.5", { ...base, snapshotVersion: 1.5 }],
    ["snapshotVersion negative", { ...base, snapshotVersion: -1 }],
    ["snapshotVersion huge", { ...base, snapshotVersion: 1e300 }],
    ["runId not a date", { ...base, runId: "2026-02-30" }],
    ["runId a month", { ...base, runId: "2026-12" }],
    ["startedAt without an offset", { ...base, startedAt: "2026-12-03T06:00:00" }],
    ["startedAt with a +01:00 offset", { ...base, startedAt: "2026-12-03T06:00:00+01:00" }],
    ["startedAt with +0100", { ...base, startedAt: "2026-12-03T06:00:00+0100" }],
    ["startedAt a date only", { ...base, startedAt: "2026-12-03" }],
    ["startedAt with milliseconds", { ...base, startedAt: "2026-12-03T06:00:00.123456Z" }],
    ["startedAt without seconds", { ...base, startedAt: "2026-12-03T06:00Z" }],
    ["startedAt at hour 24", { ...base, startedAt: "2026-12-03T24:00:00Z" }],
    ["completedAt a leap day", { ...base, completedAt: "2028-02-29T06:00:00Z" }],
    ["completedAt a non leap day", { ...base, completedAt: "2026-02-29T06:00:00Z" }],
    ["completedAt with a lowercase z", { ...base, completedAt: "2026-12-03T06:00:00z" }],
    ["completedAt a number", { ...base, completedAt: 1764763200000 }],
    ["status other", { ...base, status: "done" }],
    ["encryption none is the only string", { ...base, encryption: "yes" }],
    ["encryption an array", { ...base, encryption: [] }],
    ["encryption null", { ...base, encryption: null }],
    ["encryption missing", without(base, "encryption")],
    ["encryption with an empty keyId", { ...base, encryption: { ...encryption, keyId: "" } }],
    ["encryption with another algorithm", { ...base, encryption: { ...encryption, alg: "aes-128-gcm" } }],
    ["encryption missing wrapTag", { ...base, encryption: without(encryption, "wrapTag") }],
    ["omittedTables not a list", { ...base, omittedTables: "sessions" }],
    ["omittedTables with a number", { ...base, omittedTables: ["sessions", 3] }],
    ["tables an array", { ...base, tables: [] }],
    ["tables null", { ...base, tables: null }],
    ["a table with negative rows", { ...base, tables: { teamMembers: { rows: -1, parts: [part] } } }],
    ["a table with no parts key", { ...base, tables: { teamMembers: { rows: 2 } } }],
    ["a table with no parts at all", withTables([])],
    ["a part with an uppercase sha256", withTables([{ ...part, sha256: "A".repeat(64) }])],
    ["a part with a short sha256", withTables([{ ...part, sha256: "a".repeat(63) }])],
    ["a part with a valid crypt", withTables([{ ...part, crypt: { nonce: "AAAA", tag: "BBBB" } }])],
    ["a part with crypt null", withTables([{ ...part, crypt: null }])],
    ["a part with crypt missing its tag", withTables([{ ...part, crypt: { nonce: "AAAA" } }])],
    ["a part with an empty file name", withTables([{ ...part, file: "" }])],
    ["a part with 1.5 rows", withTables([{ ...part, rows: 1.5 }])],
    ["a part with huge bytes", withTables([{ ...part, bytes: 1e300 }])],
    ["blobs.index null", { ...base, blobs: { ...base.blobs, index: null } }],
    ["blobs.index missing", { ...base, blobs: without(base.blobs, "index") }],
    ["blobs.index with crypt", { ...base, blobs: { ...base.blobs, index: { ...base.blobs.index, crypt: { nonce: "AAAA", tag: "BBBB" } } } }],
    ["blobs.skipped with an entry", { ...base, blobs: { ...base.blobs, skipped: [{ pathname: "a.png", reason: "too big" }] } }],
    ["blobs.skipped entry missing its reason", { ...base, blobs: { ...base.blobs, skipped: [{ pathname: "a.png" }] } }],
    ["blobs.count negative", { ...base, blobs: { ...base.blobs, count: -1 } }],
    ["blobs missing", without(base, "blobs")],
    ["totalBytes missing", without(base, "totalBytes")],
    ["totalBytes a string", { ...base, totalBytes: "700" }],
    ["an array instead of an object", []],
    ["null", null],
    ["a number", 7],
    ["a string", "manifest"],
    ["only formatVersion", { formatVersion: 1 }],
    ["an empty object", {}],
  ];
  const rawCases: [string, string][] = [
    ["not JSON", "this is not json"],
    ["an empty file", ""],
    ["a truncated file", '{"formatVersion":1,'],
  ];

  it.each([...cases.map(([name, value]): [string, string] => [name, JSON.stringify(value)]), ...rawCases])("%s", (_name, text) => {
    let tsSays = true;
    try {
      parseManifest(text);
    } catch (error) {
      if (!(error instanceof ManifestError)) throw error;
      tsSays = false;
    }
    expect(loadGuardian().call("isReadableManifest", text)).toBe(tsSays);
  });

  it("the table is not one sided: some cases are valid and many are not", () => {
    const verdicts = [...cases.map(([, value]) => JSON.stringify(value)), ...rawCases.map(([, text]) => text)].map((text) => {
      try {
        parseManifest(text);
        return true;
      } catch {
        return false;
      }
    });
    expect(verdicts.filter(Boolean).length).toBeGreaterThanOrEqual(10);
    expect(verdicts.filter((v) => !v).length).toBeGreaterThanOrEqual(40);
  });
});

// ---------------------------------------------------------------------------
// watchdog
// ---------------------------------------------------------------------------

describe("assessWatchdog", () => {
  const daily = (n: number, completeRun = true) => ({ kind: "daily", runId: dayId(n), complete: completeRun });
  const watch = (runs: unknown[], nowMs = NOW.getTime()) => loadGuardian().call<Report["watchdog"]>("assessWatchdog", runs, nowMs);

  it("raises an alert when the newest complete run is 3 days old", () => {
    expect(watch([daily(3)])).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(3), ageDays: 3 });
  });

  it("is quiet when the newest complete run is 1 day old, or 0, or 2", () => {
    expect(watch([daily(1)])).toBeNull();
    expect(watch([daily(0)])).toBeNull();
    expect(watch([daily(2)])).toBeNull();
  });

  it("raises an alert when there is no complete run at all", () => {
    expect(watch([])).toMatchObject({ kind: "none", newestCompleteRunId: null, ageDays: null });
    expect(watch([daily(0, false), daily(1, false)])).toMatchObject({ kind: "none" });
  });

  it("does not count a newer incomplete run as complete", () => {
    expect(watch([daily(0, false), daily(1, false), daily(5)])).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(5), ageDays: 5 });
    expect(watch([daily(0, false), daily(1)])).toBeNull();
  });

  it("picks the newest complete run whatever the order of the list", () => {
    expect(watch([daily(9), daily(1), daily(20)])).toBeNull();
    expect(watch([daily(20), daily(4), daily(9)])).toMatchObject({ newestCompleteRunId: dayId(4), ageDays: 4 });
  });

  it("looks at daily runs only: a monthly copy is not a fresh backup", () => {
    expect(watch([{ kind: "monthly", runId: "2026-12", complete: true }])).toMatchObject({ kind: "none" });
    expect(watch([{ kind: "monthly", runId: "2026-12", complete: true }, daily(5)])).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(5) });
  });

  it("ignores names that are not a run id", () => {
    expect(watch([{ kind: "daily", runId: "latest", complete: true }, { kind: "daily", runId: "2026-02-30", complete: true }])).toMatchObject({ kind: "none" });
  });

  it("counts whole UTC days: 23:59 on the second day is still fine, 00:00:01 on the third is not", () => {
    const run = [{ kind: "daily", runId: "2026-11-30", complete: true }];
    expect(watch(run, Date.UTC(2026, 11, 2, 23, 59, 59))).toBeNull();
    expect(watch(run, Date.UTC(2026, 11, 3, 0, 0, 1))).toMatchObject({ kind: "stale", ageDays: 3 });
  });

  it("says plainly what is wrong", () => {
    expect(watch([daily(3)])?.message).toMatch(/No complete backup in the last 2 days/);
    expect(watch([daily(3)])?.message).toContain(dayId(3));
    expect(watch([])?.message).toMatch(/no complete backup/i);
  });

  it("raises an alert exactly when assessHealth calls the vault failing (200 random vaults)", () => {
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const gs = loadGuardian();
    let alerts = 0;
    for (let round = 0; round < 200; round += 1) {
      const runs: RunSummary[] = [];
      for (let i = 0, count = Math.floor(random() * 6); i < count; i += 1) {
        const age = Math.floor(random() * 8);
        const runId = dayId(age);
        const completeRun = random() < 0.5;
        runs.push({ runId, folderId: `f${round}-${i}`, kind: random() < 0.85 ? "daily" : "monthly", complete: completeRun, manifest: completeRun ? makeManifest({ runId }) : null, ageDays: age });
      }
      const health = assessHealth(runs, NOW);
      const verdict = gs.call<Report["watchdog"]>("assessWatchdog", runs.map((r) => ({ kind: r.kind, runId: r.runId, complete: r.complete })), NOW.getTime());
      expect(verdict !== null, `round ${round}`).toBe(health.status === "failing");
      if (verdict) alerts += 1;
      else expect(health.lastCompleteRunId === null).toBe(false);
    }
    expect(alerts).toBeGreaterThan(30);
    expect(alerts).toBeLessThan(170);
  });
});

// ---------------------------------------------------------------------------
// the whole retention pass, against applyRetention on the same vault
// ---------------------------------------------------------------------------

type Vault = {
  store: MemoryDriveStore;
  addRun(kind: "daily" | "monthly", id: string, opts?: RunOpts): Promise<string>;
  addPool(store: "main" | "assets", name: string, ageDays: number): Promise<string>;
};

function makeVault(storeOpts: { canTrash?: boolean } = {}): Vault {
  const store = new MemoryDriveStore(storeOpts);
  return {
    store,
    async addRun(kind, id, opts = {}) {
      const kindFolder = await store.ensureFolder(store.rootId, kind === "daily" ? DAILY_FOLDER : MONTHLY_FOLDER);
      const folder = await store.ensureFolder(kindFolder, id);
      await store.upload(folder, "db-index.json", Buffer.from("{}"));
      await store.upload(folder, "blobs-index.json.gz", Buffer.from("ENCRYPTED-JUNK-NOT-FOR-THE-GUARDIAN"));
      const refs = opts.refs ?? [];
      if (refs !== "missing") await store.upload(folder, POOL_REFS_FILE, Buffer.from(typeof refs === "string" ? refs : JSON.stringify(refs)));
      if (opts.rawManifest !== undefined) {
        await store.upload(folder, MANIFEST_FILE, Buffer.from(opts.rawManifest));
      } else if (opts.complete !== false) {
        const runId = kind === "daily" ? id : `${id}-01`;
        await store.upload(folder, MANIFEST_FILE, Buffer.from(JSON.stringify(makeManifest({ runId }))));
      }
      return folder;
    },
    async addPool(poolStore, name, ageDays) {
      const blobs = await store.ensureFolder(store.rootId, BLOBS_FOLDER);
      const folder = await store.ensureFolder(blobs, poolStore);
      vi.setSystemTime(new Date(NOW.getTime() - ageDays * DAY_MS));
      try {
        return (await store.upload(folder, name, Buffer.from(`pool bytes of ${name}`))).id;
      } finally {
        vi.setSystemTime(NOW);
      }
    },
  };
}

/** Copies a MemoryDriveStore into a FakeDrive, ids, names, contents and modified times included. */
async function exportStore(store: MemoryDriveStore, drive: FakeDrive): Promise<void> {
  async function walk(folderId: string): Promise<void> {
    for (const entry of await store.list(folderId)) {
      const text = entry.isFolder ? "" : (await store.download(entry.id)).toString("utf8");
      drive.add(folderId, entry.name, entry.isFolder, text, Date.parse(entry.modifiedTime), entry.id);
      if (entry.isFolder) await walk(entry.id);
    }
  }
  await walk(store.rootId);
}

type Scenario = {
  name: string;
  build: (v: Vault) => Promise<void>;
  /** What the TypeScript pass must say, so a scenario cannot quietly stop reaching the branch it is named for. */
  expectTs: Partial<RetentionResult>;
  canTrash?: boolean;
  /** Run folders (like "daily/2026-11-29") whose manifest.json Drive will not hand over: the download answers 403, as for a Google-native file. */
  forbidManifests?: string[];
};

/** The id of the manifest.json inside the run folder at `path` (like "daily/2026-11-29"). */
async function manifestIdAt(store: MemoryDriveStore, path: string): Promise<string> {
  let folderId = store.rootId;
  for (const name of path.split("/")) folderId = (await store.list(folderId)).find((e) => e.isFolder && e.name === name)!.id;
  return (await store.list(folderId)).find((e) => !e.isFolder && e.name === MANIFEST_FILE)!.id;
}

const MANIFEST_V2 = JSON.stringify({ ...makeManifest(), formatVersion: 2 });
const unreadableManifests: [string, string][] = [
  ["is not JSON", "this is not json"],
  ["is from a newer format version", MANIFEST_V2],
  ["is missing required fields", '{"formatVersion":1}'],
];

const scenarios: Scenario[] = [
  {
    name: "31 complete dailies: the 31st goes",
    build: async (v) => void (await seed(v, 31)),
    expectTs: { trashedDaily: [dayId(30)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [] },
  },
  {
    name: "30 complete dailies: nothing goes",
    build: async (v) => void (await seed(v, 30)),
    expectTs: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null },
  },
  {
    name: "13 monthlies: the oldest goes",
    build: async (v) => {
      for (let i = 0; i < 13; i += 1) await v.addRun("monthly", monthId(i));
    },
    expectTs: { trashedDaily: [], trashedMonthly: [monthId(12)], skipped: null },
  },
  {
    name: "32 dailies and 13 monthlies: exactly 2 and 1 go through the guard",
    build: async (v) => {
      await seed(v, 32);
      for (let i = 0; i < 13; i += 1) await v.addRun("monthly", monthId(i));
    },
    expectTs: { trashedDaily: [dayId(30), dayId(31)], trashedMonthly: [monthId(12)], skipped: null },
  },
  {
    name: "guard: 3 daily deletions trash nothing",
    build: async (v) => void (await seed(v, 33)),
    expectTs: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped" },
  },
  {
    name: "guard: 2 monthly deletions trash nothing",
    build: async (v) => {
      for (let i = 0; i < 14; i += 1) await v.addRun("monthly", monthId(i));
    },
    expectTs: { trashedDaily: [], trashedMonthly: [], skipped: "guard-tripped" },
  },
  {
    name: "guard: one side tripping stops the allowed side and the pool too",
    build: async (v) => {
      await seed(v, 31);
      for (let i = 0; i < 14; i += 1) await v.addRun("monthly", monthId(i));
      await v.addPool("main", "unused.png__aaaa1111", 30);
    },
    expectTs: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "guard-tripped" },
  },
  {
    name: "an unfinished run 3 days old stays, one 4 days old goes",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("daily", dayId(3), { complete: false });
      await v.addRun("daily", dayId(4), { complete: false });
    },
    expectTs: { trashedDaily: [dayId(4)], skipped: null, keptUnreadable: [] },
  },
  {
    name: "the newest 7 complete runs stay even when every newer run is unfinished",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { complete: false });
      for (let i = 1; i <= 7; i += 1) await v.addRun("daily", dayId(i));
    },
    expectTs: { trashedDaily: [], skipped: null },
  },
  ...unreadableManifests.map(
    ([label, rawManifest]): Scenario => ({
      name: `a run 4 days old whose manifest.json ${label} is kept and reported`,
      build: async (v) => {
        await v.addRun("daily", dayId(0));
        await v.addRun("daily", dayId(4), { rawManifest });
      },
      expectTs: { trashedDaily: [], trashedMonthly: [], skipped: null, keptUnreadable: [dayId(4)] },
    })
  ),
  {
    name: "a FOLDER called manifest.json does not count: the run is trashed as unfinished",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      const folder = await v.addRun("daily", dayId(4), { complete: false });
      await v.store.ensureFolder(folder, "manifest.json");
    },
    expectTs: { trashedDaily: [dayId(4)], keptUnreadable: [] },
  },
  {
    name: "3 doomed runs, one unreadable: 2 are trashed and the guard is not used up",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("daily", dayId(4), { complete: false });
      await v.addRun("daily", dayId(5), { complete: false });
      await v.addRun("daily", dayId(6), { rawManifest: "this is not json" });
    },
    expectTs: { trashedDaily: [dayId(4), dayId(5)], skipped: null, keptUnreadable: [dayId(6)] },
  },
  {
    name: "4 doomed runs, all unreadable: none trashed, none trips the guard, all reported newest first",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (const age of [6, 4, 5, 9]) await v.addRun("daily", dayId(age), { rawManifest: "garbage" });
    },
    expectTs: { trashedDaily: [], skipped: null, keptUnreadable: [dayId(4), dayId(5), dayId(6), dayId(9)] },
  },
  {
    name: "3 really unfinished runs and one unreadable: the guard trips and the unreadable one is reported",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (const age of [4, 5, 6]) await v.addRun("daily", dayId(age), { complete: false });
      await v.addRun("daily", dayId(7), { rawManifest: "garbage" });
    },
    expectTs: { trashedDaily: [], skipped: "guard-tripped", keptUnreadable: [dayId(7)] },
  },
  {
    name: "monthly folders with an unreadable manifest are never trashed, however old, and are reported",
    build: async (v) => {
      for (let i = 0; i < 12; i += 1) await v.addRun("monthly", new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7));
      await v.addRun("monthly", "2026-12", { rawManifest: MANIFEST_V2 });
      await v.addRun("monthly", "2020-01", { rawManifest: "garbage" });
    },
    expectTs: { trashedMonthly: [], skipped: null, keptUnreadable: ["2026-12", "2020-01"] },
  },
  {
    name: "monthly copies without a manifest neither count nor go",
    build: async (v) => {
      for (let i = 0; i < 12; i += 1) await v.addRun("monthly", new Date(Date.UTC(2026, 10 - i, 1)).toISOString().slice(0, 7));
      await v.addRun("monthly", "2026-12", { complete: false });
      await v.addRun("monthly", "2020-01", { complete: false });
    },
    expectTs: { trashedMonthly: [], skipped: null, keptUnreadable: [] },
  },
  {
    name: "a kept unreadable run, daily or monthly, keeps the pool files it lists",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", dayId(5), { rawManifest: "garbage", refs: ["main/only-here.png__aaaa0000"] });
      await v.addRun("monthly", "2026-01", { rawManifest: "garbage", refs: ["assets/old-brand.pdf__bbbb1111"] });
      await v.addPool("main", "only-here.png__aaaa0000", 30);
      await v.addPool("assets", "old-brand.pdf__bbbb1111", 30);
      await v.addPool("main", "unused.png__cccc2222", 30);
    },
    expectTs: { trashedPool: 1, skipped: null, keptUnreadable: [dayId(5), "2026-01"] },
  },
  {
    name: "a kept unreadable run with no pool list: no pool trashing",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", dayId(5), { rawManifest: "garbage", refs: "missing" });
      await v.addPool("main", "unused.png__cccc2222", 30);
    },
    expectTs: { trashedPool: 0, skipped: "pool-unreadable", keptUnreadable: [dayId(5)] },
  },
  {
    name: "pool: a listed file stays and an unlisted old one goes",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: ["main/logo.png__aaaa1111"] });
      await v.addPool("main", "logo.png__aaaa1111", 20);
      await v.addPool("main", "gone.png__bbbb2222", 20);
    },
    expectTs: { trashedPool: 1, skipped: null },
  },
  {
    name: "pool: a file only a retained monthly run lists stays",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("monthly", "2026-09", { refs: ["assets/brand.pdf__cccc3333"] });
      await v.addPool("assets", "brand.pdf__cccc3333", 60);
    },
    expectTs: { trashedPool: 0, skipped: null },
  },
  {
    name: "pool: store and name match together",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: ["main/same.png__dddd4444"] });
      await v.addPool("main", "same.png__dddd4444", 20);
      await v.addPool("assets", "same.png__dddd4444", 20);
    },
    expectTs: { trashedPool: 1, skipped: null },
  },
  {
    name: "pool: the files of a run trashed in this pass go unless a kept run lists them",
    build: async (v) => {
      for (let i = 0; i < 30; i += 1) await v.addRun("daily", dayId(i), { refs: ["main/shared.png__eeee5555"] });
      await v.addRun("daily", dayId(30), { refs: ["main/shared.png__eeee5555", "main/only-old.png__ffff6666"] });
      await v.addPool("main", "shared.png__eeee5555", 40);
      await v.addPool("main", "only-old.png__ffff6666", 40);
    },
    expectTs: { trashedDaily: [dayId(30)], trashedPool: 1, skipped: null },
  },
  {
    name: "pool grace: 2 and 3 days old stay, 4 days old goes",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addPool("main", "fresh.png__aaaa0001", 2);
      await v.addPool("main", "edge.png__aaaa0002", POOL_GRACE_DAYS);
      await v.addPool("main", "stale.png__aaaa0003", POOL_GRACE_DAYS + 1);
    },
    expectTs: { trashedPool: 1, skipped: null },
  },
  {
    name: "pool: a folder inside the pool is never trashed",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      const blobs = await v.store.ensureFolder(v.store.rootId, BLOBS_FOLDER);
      const main = await v.store.ensureFolder(blobs, "main");
      vi.setSystemTime(new Date(NOW.getTime() - 60 * DAY_MS));
      await v.store.ensureFolder(main, "some-folder");
      vi.setSystemTime(NOW);
    },
    expectTs: { trashedPool: 0, skipped: null },
  },
  {
    name: "pool: no pool yet",
    build: async (v) => void (await v.addRun("daily", dayId(0))),
    expectTs: { trashedPool: 0, skipped: null },
  },
  {
    name: "pool guard: 201 trashable files trash none",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (let i = 0; i < MAX_TRASH_POOL + 1; i += 1) await v.addPool(i % 2 ? "main" : "assets", `file-${i}.png__aaaa0000`, 30);
    },
    expectTs: { trashedPool: 0, skipped: "guard-tripped" },
  },
  {
    name: "pool guard: exactly 200 trashable files go",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (let i = 0; i < MAX_TRASH_POOL; i += 1) await v.addPool(i % 2 ? "main" : "assets", `file-${i}.png__aaaa0000`, 30);
    },
    expectTs: { trashedPool: 200, skipped: null },
  },
  {
    name: "pool guard: a daily deletion made earlier in the same pass still stands",
    build: async (v) => {
      await seed(v, 31);
      for (let i = 0; i < MAX_TRASH_POOL + 1; i += 1) await v.addPool("main", `file-${i}.png__aaaa0000`, 30);
    },
    expectTs: { trashedDaily: [dayId(30)], trashedPool: 0, skipped: "guard-tripped" },
  },
  {
    name: "pool: no complete run to say what is in use, so the pool is left alone",
    build: async (v) => {
      await v.addRun("daily", dayId(5), { complete: false });
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedDaily: [dayId(5)], trashedPool: 0, skipped: null },
  },
  {
    name: "pool: an unfinished run younger than 3 days leaves the pool alone, silently",
    build: async (v) => {
      await v.addRun("daily", dayId(1), { refs: [] });
      await v.addRun("daily", dayId(0), { complete: false });
      await v.addPool("main", "just-uploaded.png__aaaa0000", 20);
    },
    expectTs: { trashedDaily: [], trashedPool: 0, skipped: null },
  },
  {
    name: "pool: an unfinished run already old enough to go does not hold the pool back",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("daily", dayId(4), { complete: false });
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedDaily: [dayId(4)], trashedPool: 1, skipped: null },
  },
  {
    name: "pool: a young unreadable run also holds the pool back",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("daily", dayId(2), { rawManifest: "garbage" });
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedDaily: [], trashedPool: 0, skipped: null, keptUnreadable: [] },
  },
  ...(
    [
      ["is missing", "missing"],
      ["is not JSON", "this is not json"],
      ["is JSON but not a list", '{"main/a.png__aaaa0000": true}'],
      ["has something that is not a string in it", '["main/a.png__aaaa0000", 7]'],
      ["is empty", ""],
    ] as [string, string][]
  ).map(
    ([label, refs]): Scenario => ({
      name: `a retained run whose pool-refs.json ${label}: no pool trashing`,
      build: async (v) => {
        await v.addRun("daily", dayId(1), { refs: ["main/keep.png__aaaa0000"] });
        await v.addRun("daily", dayId(0), { refs });
        await v.addPool("main", "keep.png__aaaa0000", 30);
        await v.addPool("main", "unused.png__bbbb1111", 30);
      },
      expectTs: { trashedPool: 0, skipped: "pool-unreadable" },
    })
  ),
  {
    name: "a retained monthly run with no pool list blocks pool trashing",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("monthly", "2026-10", { refs: "missing" });
      await v.addPool("main", "unused.png__bbbb1111", 30);
    },
    expectTs: { trashedPool: 0, skipped: "pool-unreadable" },
  },
  {
    name: "a run trashed in this very pass does not need a readable pool list",
    build: async (v) => {
      await seed(v, 30);
      await v.addRun("daily", dayId(30), { refs: "missing" });
      await v.addPool("main", "unused.png__bbbb1111", 30);
    },
    expectTs: { trashedDaily: [dayId(30)], trashedPool: 1, skipped: null },
  },
  {
    name: "folders are still trashed when the pool lists are unreadable",
    build: async (v) => {
      for (let i = 0; i < 31; i += 1) await v.addRun("daily", dayId(i), { refs: i === 0 ? "missing" : [] });
    },
    expectTs: { trashedDaily: [dayId(30)], trashedPool: 0, skipped: "pool-unreadable" },
  },
  {
    name: "forged future folders beside 30 real runs and 12 real months: nothing is trashed, the fakes are reported",
    build: async (v) => {
      for (let i = 0; i < 30; i += 1) await v.addRun("daily", dayId(i), { refs: ["main/a.png__aaaa0000"] });
      for (let i = 0; i < 12; i += 1) await v.addRun("monthly", monthId(i), { refs: ["main/a.png__aaaa0000"] });
      await v.addPool("main", "a.png__aaaa0000", 40);
      for (const id of ["2099-01-01", "2099-01-02", "2099-01-03"]) await v.addRun("daily", id, { refs: [] });
      for (const id of ["2099-01", "2099-02"]) await v.addRun("monthly", id, { refs: [] });
    },
    expectTs: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [], futureRuns: ["2099-02", "2099-01-03", "2099-01-02", "2099-01-01", "2099-01"] },
  },
  {
    name: "forged future folders beside real surplus: only the real old runs go",
    build: async (v) => {
      await seed(v, 32);
      for (let i = 0; i < 13; i += 1) await v.addRun("monthly", monthId(i));
      await v.addRun("daily", "2099-01-01", { refs: [] });
      await v.addRun("monthly", "2099-01", { refs: [] });
    },
    expectTs: { trashedDaily: [dayId(30), dayId(31)], trashedMonthly: [monthId(12)], skipped: null, futureRuns: ["2099-01-01", "2099-01"] },
  },
  {
    name: "tomorrow's date beside 30 real runs: nothing goes",
    build: async (v) => {
      await seed(v, 30);
      await v.addRun("daily", "2026-12-04");
    },
    expectTs: { trashedDaily: [], skipped: null, futureRuns: [] },
  },
  {
    name: "an empty future folder does not hold the pool sweep back",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", "2099-01-01", { complete: false });
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedPool: 1, skipped: null, futureRuns: ["2099-01-01"] },
  },
  {
    name: "a future folder without a pool list does not stop the pool sweep",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", "2099-01-01", { refs: "missing" });
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedPool: 1, skipped: null, futureRuns: ["2099-01-01"] },
  },
  {
    name: "a pool file only a future folder lists is still trashed",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: ["main/real.png__aaaa0000"] });
      await v.addRun("daily", "2099-01-01", { refs: ["main/only-the-fake-lists-me.png__bbbb1111"] });
      await v.addPool("main", "real.png__aaaa0000", 30);
      await v.addPool("main", "only-the-fake-lists-me.png__bbbb1111", 30);
    },
    expectTs: { trashedPool: 1, skipped: null, futureRuns: ["2099-01-01"] },
  },
  {
    name: "an incomplete future monthly is not reported as an unreadable manifest",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("monthly", "2099-01", { rawManifest: "garbage" });
    },
    expectTs: { keptUnreadable: [], futureRuns: ["2099-01"], skipped: null },
  },
  {
    name: "the guard still trips on 3 real surplus runs, and still reports the future folders",
    build: async (v) => {
      await seed(v, 33);
      await v.addRun("daily", "2099-01-01", { refs: [] });
    },
    expectTs: { trashedDaily: [], skipped: "guard-tripped", futureRuns: ["2099-01-01"] },
  },
  {
    name: "a daily folder whose manifest names another day is kept and reported, and its pool files stay",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", dayId(5), { rawManifest: JSON.stringify(makeManifest({ runId: dayId(6) })), refs: ["main/forged-run-lists-me.png__aaaa0000"] });
      await v.addPool("main", "forged-run-lists-me.png__aaaa0000", 30);
      await v.addPool("main", "unused.png__bbbb1111", 30);
    },
    expectTs: { trashedDaily: [], skipped: null, keptUnreadable: [dayId(5)], trashedPool: 1 },
  },
  {
    name: "a monthly folder whose manifest names a day of another month is kept and reported",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("monthly", "2026-01", { rawManifest: JSON.stringify(makeManifest({ runId: "2026-02-01" })) });
    },
    expectTs: { trashedMonthly: [], skipped: null, keptUnreadable: ["2026-01"] },
  },
  {
    name: "a mismatched run does not count toward the 30",
    build: async (v) => {
      await seed(v, 30);
      await v.addRun("daily", dayId(31), { rawManifest: JSON.stringify(makeManifest({ runId: dayId(0) })) });
    },
    expectTs: { trashedDaily: [], skipped: null, keptUnreadable: [dayId(31)] },
  },
  {
    name: "a manifest.json Drive will not hand over (403), newest run: it does not count, the 31st readable run goes",
    forbidManifests: [`daily/${dayId(0)}`],
    build: async (v) => void (await seed(v, 32)),
    expectTs: { trashedDaily: [dayId(31)], skipped: null, keptUnreadable: [] },
  },
  {
    name: "a manifest.json Drive will not hand over, old run: kept, reported, and its pool files stay",
    forbidManifests: [`daily/${dayId(6)}`],
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", dayId(6), { refs: ["main/only-here.png__aaaa0000"] });
      await v.addPool("main", "only-here.png__aaaa0000", 30);
      await v.addPool("main", "unused.png__bbbb1111", 30);
    },
    expectTs: { trashedDaily: [], skipped: null, keptUnreadable: [dayId(6)], trashedPool: 1 },
  },
  {
    name: "a manifest.json Drive will not hand over, monthly copy: kept and reported however old",
    forbidManifests: ["monthly/2020-01"],
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (let i = 0; i < 12; i += 1) await v.addRun("monthly", monthId(i + 1));
      await v.addRun("monthly", "2020-01");
    },
    expectTs: { trashedMonthly: [], skipped: null, keptUnreadable: ["2020-01"] },
  },
  {
    name: "a manifest.json Drive will not hand over, future folder: reported as future, never a failure",
    forbidManifests: ["daily/2099-01-01"],
    build: async (v) => {
      await v.addRun("daily", dayId(0), { refs: [] });
      await v.addRun("daily", "2099-01-01");
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedPool: 1, skipped: null, keptUnreadable: [], futureRuns: ["2099-01-01"] },
  },
  {
    name: "a manifest.json Drive will not hand over, young run: the pool is left alone",
    forbidManifests: [`daily/${dayId(2)}`],
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      await v.addRun("daily", dayId(2));
      await v.addPool("main", "unused.png__aaaa0000", 30);
    },
    expectTs: { trashedPool: 0, skipped: null, trashedDaily: [], keptUnreadable: [] },
  },
  {
    name: "a partial monthly copy counts like any other: the 13th goes, the partial newest stays",
    build: async (v) => {
      await v.addRun("daily", dayId(0));
      for (let i = 0; i < 13; i += 1) {
        await v.addRun("monthly", monthId(i), i === 0 ? { rawManifest: JSON.stringify(makeManifest({ runId: `${monthId(0)}-01`, status: "partial" })) } : {});
      }
    },
    expectTs: { trashedMonthly: [monthId(12)], skipped: null, keptUnreadable: [] },
  },
  {
    name: "a partial daily run counts like a complete one: the 31st goes",
    build: async (v) => {
      await v.addRun("daily", dayId(0), { rawManifest: JSON.stringify(makeManifest({ runId: dayId(0), status: "partial" })) });
      for (let i = 1; i < 31; i += 1) await v.addRun("daily", dayId(i));
    },
    expectTs: { trashedDaily: [dayId(30)], skipped: null, keptUnreadable: [] },
  },
  {
    name: "a Drive role that cannot trash: nothing is touched, and it says why",
    canTrash: false,
    build: async (v) => {
      await seed(v, 40);
      await v.addPool("main", "old.png__aaaa1111", 30);
    },
    expectTs: { trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: "no-permission", keptUnreadable: [], futureRuns: [] },
  },
];

async function seed(v: Vault, count: number): Promise<string[]> {
  const folders: string[] = [];
  for (let i = 0; i < count; i += 1) folders.push(await v.addRun("daily", dayId(i)));
  return folders;
}

describe("the whole retention pass: the script does what applyRetention does on the same vault", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function both(scenario: Scenario, pageLimit = 1000) {
    const v = makeVault({ canTrash: scenario.canTrash });
    await scenario.build(v);

    const drive = new FakeDrive();
    drive.canTrashChildren = scenario.canTrash ?? true;
    drive.pageLimit = pageLimit;
    await exportStore(v.store, drive);

    // The same files refuse to be read in both worlds (the ids are the same in the fake Drive).
    const refused = new Set<string>();
    for (const path of scenario.forbidManifests ?? []) refused.add(await manifestIdAt(v.store, path));
    if (refused.size > 0) {
      const realDownload = v.store.download.bind(v.store);
      vi.spyOn(v.store, "download").mockImplementation(async (id) => {
        if (refused.has(id)) throw Object.assign(new Error("Forbidden"), { code: 403 });
        return realDownload(id);
      });
      for (const id of refused) drive.forbiddenFetch.add(id);
    }

    const trash = vi.spyOn(v.store, "trash");
    const ts = await applyRetention(v.store, NOW);
    const tsTrashed = trash.mock.calls.map(([id]) => id).sort();

    const guardian = loadGuardian(drive);
    const result = runGuardian(guardian, { nowMs: NOW.getTime() });
    // The role that cannot trash does not look at the folders in the TypeScript pass; the script reports what it sees anyway.
    const futureIds = scenario.canTrash === false ? [] : result.reports[0].futureRuns.map((name) => name.slice(name.indexOf("/") + 1));
    return { ts, tsTrashed, gs: { ...result.reports[0].retention, futureRuns: futureIds }, gsTrashed: [...drive.trashCalls].sort(), result, drive };
  }

  it.each(scenarios)("$name", async (scenario) => {
    const { ts, tsTrashed, gs, gsTrashed, drive } = await both(scenario);

    expect(ts).toMatchObject(scenario.expectTs);
    expect(gs).toEqual(ts);
    expect(gsTrashed).toEqual(tsTrashed);
    expectNoForbiddenCalls(drive);
  });

  it("gives the same answers when Drive hands the listings back 2 entries at a time", async () => {
    for (const scenario of scenarios.filter((s) => /^(31 complete|32 dailies|pool grace|pool guard: exactly 200|3 doomed)/.test(s.name))) {
      const { ts, tsTrashed, gs, gsTrashed } = await both(scenario, 2);
      expect(gs, scenario.name).toEqual(ts);
      expect(gsTrashed, scenario.name).toEqual(tsTrashed);
      vi.restoreAllMocks();
    }
  });
});

// ---------------------------------------------------------------------------
// runtime wiring
// ---------------------------------------------------------------------------

describe("runGuardian and dailyGuardian: what the trigger does", () => {
  it("sends no email on a healthy vault and trashes nothing", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(g.mails).toEqual([]);
    expect(result.mail).toBeNull();
    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].alerts).toEqual([]);
    expectNoForbiddenCalls(drive);
  });

  it("dailyGuardian, the trigger entry point, sends no email on a healthy vault (real clock)", () => {
    const drive = new FakeDrive();
    const today = Date.now();
    for (let i = 0; i < 5; i += 1) drive.addRun("daily", dateKey(new Date(today - i * DAY_MS)));
    const g = loadGuardian(drive);

    g.call("dailyGuardian");

    expect(g.mails).toEqual([]);
    expect(drive.trashCalls).toEqual([]);
    expectNoForbiddenCalls(drive);
  });

  it("dailyGuardian sends ONE email to the account that runs it when the newest complete backup is 5 days old (real clock)", () => {
    const drive = new FakeDrive();
    const today = Date.now();
    for (let i = 5; i < 10; i += 1) drive.addRun("daily", dateKey(new Date(today - i * DAY_MS)));
    const g = loadGuardian(drive);

    g.call("dailyGuardian");

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].to).toBe(OWNER_EMAIL);
    expect(g.mails[0].body).toContain(dateKey(new Date(today - 5 * DAY_MS)));
    expectNoForbiddenCalls(drive);
  });

  it("sends ONE email when the newest complete backup is 3 days old, and says which vault and how old", () => {
    const drive = new FakeDrive();
    for (let i = 3; i < 8; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].to).toBe(OWNER_EMAIL);
    expect(g.mails[0].subject).toContain("Backup guardian");
    expect(g.mails[0].subject).toMatch(/no complete backup/i);
    expect(g.mails[0].body).toContain("No complete backup in the last 2 days");
    expect(g.mails[0].body).toContain(dayId(3));
    expect(g.mails[0].body).toContain("3 days ago");
    expect(result.reports[0].watchdog).toMatchObject({ kind: "stale", ageDays: 3 });
    expectNoForbiddenCalls(drive);
  });

  it("sends no email when the newest complete backup is 2 days old", () => {
    const drive = new FakeDrive();
    for (let i = 2; i < 6; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(g.mails).toEqual([]);
  });

  it("sends ONE email when the vault holds no backup at all", () => {
    const g = loadGuardian();

    runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/no complete backup/i);
  });

  it("does not take a newer unfinished run for a backup", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0), { complete: false });
    drive.addRun("daily", dayId(1), { complete: false });
    for (let i = 3; i < 8; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain(dayId(3));
  });

  it("does not take a run whose manifest.json cannot be read for a backup either", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0), { rawManifest: "garbage" });
    drive.addRun("daily", dayId(1), { rawManifest: MANIFEST_V2 });
    for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain(dayId(4));
  });

  it("trashes the 31st run, and only through Drive.Files.update with { trashed: true }", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([folders[30]]);
    expect(result.reports[0].retention).toEqual({ trashedDaily: [dayId(30)], trashedMonthly: [], trashedPool: 0, skipped: null, keptUnreadable: [] });
    expect(g.mails).toEqual([]);
    expect(drive.nodes.get(folders[30])?.trashed).toBe(true);
    expect(drive.nodes.get(folders[29])?.trashed).toBe(false);
    expectNoForbiddenCalls(drive);
  });

  it("trashes an unused old pool file and leaves the used one, the young one and the manifest files alone", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const orphan = drive.addPool("main", "gone.png__cccc3333", 20);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([orphan]);
    expect(result.reports[0].retention.trashedPool).toBe(1);
    expect(g.mails).toEqual([]);
    expectNoForbiddenCalls(drive);
  });

  it("never trashes a pool file whose date cannot be read", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.addPool("main", "odd.bin__12345678", Number.NaN);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
  });

  it("mass-deletion guard, daily: 3 deletions trash nothing, send ONE email that names the runs", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 33; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].retention.skipped).toBe("guard-tripped");
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/NOTHING was moved/);
    for (const n of [30, 31, 32]) expect(g.mails[0].body).toContain(dayId(n));
    expect(g.mails[0].body).not.toContain(dayId(29));
    expectNoForbiddenCalls(drive);
  });

  it("mass-deletion guard, monthly: 2 deletions trash nothing, send ONE email", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0));
    for (let i = 0; i < 14; i += 1) drive.addRun("monthly", monthId(i));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain(monthId(12));
    expect(g.mails[0].body).toContain(monthId(13));
  });

  it("mass-deletion guard, pool: 201 files trash none of them, and the email gives the count but no file names", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0));
    for (let i = 0; i < 201; i += 1) drive.addPool("main", `customer-photo-${i}.png__aaaa0000`, 30);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain("201");
    expect(g.mails[0].body).not.toContain("customer-photo");
    expect(g.mails[0].body).toMatch(/NOTHING was moved/);
  });

  it("mass-deletion guard: when one kind trips, the other kind is not trashed either", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    for (let i = 0; i < 14; i += 1) drive.addRun("monthly", monthId(i));
    drive.addPool("main", "unused.png__aaaa1111", 30);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
  });

  it("applies the guard BEFORE the first trash call, not after", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 33; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);
    let updates = 0;
    const original = drive.apiUpdate.bind(drive);
    drive.apiUpdate = (...args) => {
      updates += 1;
      return original(...args);
    };

    runGuardian(g);

    expect(updates).toBe(0);
  });

  it("an account that cannot trash gets one email saying so, trashes nothing, and the watchdog still runs", () => {
    const drive = new FakeDrive();
    drive.canTrashChildren = false;
    for (let i = 4; i < 45; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].retention.skipped).toBe("no-permission");
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/cannot move files to the trash/);
    expect(g.mails[0].body).toMatch(/No complete backup in the last 2 days/);
    expectNoForbiddenCalls(drive);
  });

  it("never puts file contents, pool file names or counts of anything but runs into an email or the log", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 33; i += 1) drive.addRun("daily", dayId(i), { commitSha: "SECRET-COMMIT-MARKER", refs: ["main/SECRET-POOL-NAME__abcd1234"] });
    drive.addPool("main", "SECRET-POOL-NAME__zzzz9999", 40);
    drive.addRun("daily", dayId(40), { rawManifest: JSON.stringify({ commitSha: "SECRET-COMMIT-MARKER" }) });
    const g = loadGuardian(drive);

    runGuardian(g);
    runGuardian(g, { dryRun: true });

    const everything = [...g.mails.map((m) => `${m.subject}\n${m.body}`), ...g.logs].join("\n");
    expect(everything.length).toBeGreaterThan(100);
    expect(everything).not.toContain("SECRET-COMMIT-MARKER");
    expect(everything).not.toContain("SECRET-POOL-NAME");
    expect(everything).not.toContain("ENCRYPTED-JUNK");
  });

  it("dry run: logs what it would trash, trashes nothing, emails nothing and writes no property", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    drive.addPool("main", "unused.png__aaaa1111", 30);
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toEqual([]);
    expect(g.propWrites).toEqual([]);
    expect(result.dryRun).toBe(true);
    expect(g.logs.join("\n")).toMatch(/would trash/i);
    expect(g.logs.join("\n")).toContain(dayId(31));
    expectNoForbiddenCalls(drive);
  });

  it("dryRunGuardian, the manual entry point, is a dry run (real clock)", () => {
    const drive = new FakeDrive();
    const today = Date.now();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dateKey(new Date(today - i * DAY_MS)));
    const g = loadGuardian(drive);

    const result = g.call<GuardianResult>("dryRunGuardian");

    expect(result.dryRun).toBe(true);
    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toEqual([]);
    expect(g.logs.join("\n")).toMatch(/would trash/i);
  });

  it("dry run on a stale vault says it would email, and does not", () => {
    const drive = new FakeDrive();
    for (let i = 6; i < 12; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect(g.mails).toEqual([]);
    expect(result.mail).not.toBeNull();
    expect(g.logs.join("\n")).toMatch(/would email/i);
  });

  it("dry run reports the same plan the live run carries out", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    drive.addPool("main", "unused.png__aaaa1111", 30);
    const g = loadGuardian(drive);

    const dry = runGuardian(g, { dryRun: true }).reports[0].retention;
    const live = runGuardian(g).reports[0].retention;

    expect(live).toEqual(dry);
    expect(live.trashedDaily).toEqual([dayId(30), dayId(31)]);
    expect(drive.trashCalls).toHaveLength(3);
  });

  it("a second vault (MIRROR_FOLDER_ID) gets the same watchdog and janitor, and is named in the email", () => {
    const drive = new FakeDrive();
    const mirror = drive.add("root", "mirror-vault", true, "", NOW.getTime(), "mirror-root");
    healthyVault(drive);
    for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i), {}, mirror);
    const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", MIRROR_FOLDER_ID: "mirror-root" });

    const result = runGuardian(g);

    expect(result.reports.map((r) => r.label)).toEqual(["Main vault", "Mirror vault"]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain("Mirror vault");
    expect(g.mails[0].body).not.toContain("Main vault");
  });

  it("the janitor works on the second vault too, and an error in one vault does not stop the other", () => {
    const drive = new FakeDrive();
    const mirror = drive.add("root", "mirror-vault", true, "", NOW.getTime(), "mirror-root");
    for (let i = 0; i < 5; i += 1) drive.addRun("daily", dayId(i));
    const mirrorFolders: string[] = [];
    for (let i = 0; i < 31; i += 1) mirrorFolders.push(drive.addRun("daily", dayId(i), {}, mirror));
    drive.failNext("get", Number.POSITIVE_INFINITY, "root");
    const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", MIRROR_FOLDER_ID: "mirror-root" });

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([mirrorFolders[30]]);
    expect(result.reports[0].error).not.toBeNull();
    expect(result.reports[1].error).toBeNull();
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/could not finish/);
    expect(g.mails[0].body).toContain("Main vault");
  });

  it("retries a Drive hiccup instead of crying wolf", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.failNext("list", 2);
    drive.failNext("fetch", 1);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(g.mails).toEqual([]);
    expect(g.sleeps.length).toBe(3);
  });

  it("emails when Drive keeps failing, and does not trash anything", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    drive.failNext("list", Number.POSITIVE_INFINITY);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/could not finish/);
  });

  it("fails closed: a manifest that cannot be fetched stops the pass before anything is trashed", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    drive.failNext("fetch", Number.POSITIVE_INFINITY);
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
  });

  it("a failed trash stops the pass, is reported, and keeps what was done", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    drive.failNext("update", Number.POSITIVE_INFINITY);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].retention.trashedDaily).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/could not finish/);
  });

  it("explains a missing VAULT_FOLDER_ID in one email and touches no Drive call", () => {
    const drive = new FakeDrive();
    const g = loadGuardian(drive, {});

    runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain("VAULT_FOLDER_ID");
    expect(drive.trashCalls).toEqual([]);
    expectNoForbiddenCalls(drive);
  });

  it("explains a folder URL pasted instead of an id", () => {
    const g = loadGuardian(new FakeDrive(), { VAULT_FOLDER_ID: "https://drive.google.com/drive/folders/abc" });

    runGuardian(g);

    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toMatch(/does not look like a folder id/);
  });

  it("stops early when the time budget is spent, trashes nothing, and says so in the subject", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const result = runGuardian(g, { budgetMs: 0 });

    expect(result.reports[0].timedOut).toBe(true);
    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].subject).toMatch(/stopped early/);
  });

  it("treats two folders with one run name as one run, complete if either one is", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 3; i += 1) drive.addRun("daily", dayId(i));
    // The same old run twice: complete in one folder, unfinished in the other. Nothing may go.
    const completeOne = drive.addRun("daily", dayId(10));
    const holder = drive.ensureFolder("root", DAILY_FOLDER);
    const unfinishedTwin = drive.add(holder, dayId(10), true);
    drive.add(unfinishedTwin, "db-index.json", false, "{}");
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(drive.nodes.get(completeOne)?.trashed).toBe(false);
  });

  it("trashes every folder of a run that is due to go", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 30; i += 1) drive.addRun("daily", dayId(i));
    const first = drive.addRun("daily", dayId(31));
    const twin = drive.add(drive.ensureFolder("root", DAILY_FOLDER), dayId(31), true);
    drive.add(twin, "db-index.json", false, "{}");
    const g = loadGuardian(drive);

    runGuardian(g);

    expect([...drive.trashCalls].sort()).toEqual([first, twin].sort());
  });

  it("only looks at folders with exactly the right names in exactly the right places", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    const daily = drive.ensureFolder("root", DAILY_FOLDER);
    for (const name of ["tmp", "latest", "2026-12-3", "2026-02-30", "2026-12-03-copy", "2025-01-01.bak"]) drive.add(daily, name, true);
    drive.add(drive.ensureFolder("root", MONTHLY_FOLDER), "december", true);
    drive.add("root", "2020-01-01", true);
    drive.add(daily, "2019-01-01", false, "a file with a run name");
    drive.add("root", "vault-key.json", false, "{}");
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toHaveLength(1);
    expect(drive.nodes.get(drive.trashCalls[0])?.name).toBe(dayId(30));
  });

  it("pages through long listings", () => {
    const drive = new FakeDrive();
    drive.pageLimit = 2;
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([folders[30]]);
  });

  it("refuses an id that is not a Drive id instead of building a query from it", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const holder = drive.ensureFolder("root", DAILY_FOLDER);
    drive.add(holder, dayId(12), true, "", NOW.getTime(), "bad'id");
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toMatch(/not a Drive id/);
    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expectNoForbiddenCalls(drive);
  });

  it("names at most 40 folders in a guard email and says how many more there are", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0));
    for (let i = 10; i < 70; i += 1) drive.addRun("daily", dayId(i), { complete: false });
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].retention.skipped).toBe("guard-tripped");
    expect(result.reports[0].wanted.daily).toHaveLength(60);
    expect(g.mails[0].body).toContain(dayId(10));
    expect(g.mails[0].body).toContain(dayId(49));
    expect(g.mails[0].body).not.toContain(dayId(50));
    expect(g.mails[0].body).toContain("and 20 more");
  });

  it("trashes only the complete folder of a monthly copy that exists twice", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0));
    const complete: string[] = [];
    for (let i = 0; i < 13; i += 1) complete.push(drive.addRun("monthly", monthId(i)));
    const twin = drive.add(drive.ensureFolder("root", MONTHLY_FOLDER), monthId(12), true);
    drive.add(twin, "db-index.json", false, "{}");
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([complete[12]]);
    expect(result.reports[0].retention.trashedMonthly).toEqual([monthId(12)]);
    expect(drive.nodes.get(twin)?.trashed).toBe(false);
  });

  describe("the time limit", () => {
    it("stops in the middle of reading the runs, still watches the newest ones, and says so in the subject", () => {
      const drive = new FakeDrive();
      for (let i = 5; i < 45; i += 1) drive.addRun("daily", dayId(i));
      drive.msPerCall = 10;
      const g = loadGuardian(drive);

      const result = runGuardian(g, { budgetMs: 100 });

      expect(result.reports[0].timedOut).toBe(true);
      expect(result.reports[0].watchdog).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(5) });
      expect(drive.trashCalls).toEqual([]);
      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].subject).toMatch(/stopped early/);
      expect(g.mails[0].body).toMatch(/No complete backup in the last 2 days/);
    });

    it("does not claim there is no backup when it ran out of time before reaching one", () => {
      const drive = new FakeDrive();
      for (let i = 0; i < 6; i += 1) drive.addRun("daily", dayId(i), { complete: false });
      for (let i = 6; i < 40; i += 1) drive.addRun("daily", dayId(i));
      drive.msPerCall = 10;
      const g = loadGuardian(drive);

      const result = runGuardian(g, { budgetMs: 100 });

      expect(result.reports[0].timedOut).toBe(true);
      expect(result.reports[0].watchdog).toBeNull();
      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].body).not.toMatch(/no complete backup/i);
    });

    it("stops between two pool trashes and reports only the files really trashed", () => {
      const drive = new FakeDrive();
      for (let i = 0; i < 5; i += 1) drive.addRun("daily", dayId(i));
      const orphans = [1, 2, 3].map((n) => drive.addPool("main", `unused-${n}.png__aaaa111${n}`, 30));
      drive.afterTrashJumpMs = 60 * 60 * 1000;
      const g = loadGuardian(drive);

      const result = runGuardian(g);

      expect(drive.trashCalls).toHaveLength(1);
      expect(orphans).toContain(drive.trashCalls[0]);
      expect(result.reports[0].retention).toMatchObject({ trashedDaily: [], trashedPool: 1 });
      expect(result.reports[0].timedOut).toBe(true);
    });

    it("checks the clock before each page of a listing, not only before reading files", () => {
      const drive = new FakeDrive();
      healthyVault(drive);
      drive.msPerCall = 1000;
      const g = loadGuardian(drive);

      const result = runGuardian(g, { budgetMs: 1500 });

      expect(result.reports[0].timedOut).toBe(true);
      expect(drive.listCalls).toBe(1);
    });

    it("stops between two trashes and reports only what was really trashed", () => {
      const drive = new FakeDrive();
      const folders: string[] = [];
      for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
      drive.addPool("main", "unused.png__aaaa1111", 30);
      drive.afterTrashJumpMs = 60 * 60 * 1000;
      const g = loadGuardian(drive);

      const result = runGuardian(g);

      expect(drive.trashCalls).toEqual([folders[30]]);
      expect(result.reports[0].retention).toMatchObject({ trashedDaily: [dayId(30)], trashedPool: 0 });
      expect(result.reports[0].timedOut).toBe(true);
      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].subject).toMatch(/stopped early/);
    });
  });

  describe("emails about conditions that do not change from day to day are limited to one a week", () => {
    const unreadableVault = () => {
      const drive = new FakeDrive();
      healthyVault(drive);
      drive.addRun("daily", dayId(12), { rawManifest: "garbage" });
      return drive;
    };

    it("sends the first one, then stays quiet for a week, then reminds again", () => {
      const drive = unreadableVault();
      const g = loadGuardian(drive);
      const key = g.constant<string>("PROP_SOFT_SENT");

      const first = runGuardian(g);
      expect(first.reports[0].retention.keptUnreadable).toEqual([dayId(12)]);
      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].body).toContain(dayId(12));
      expect(g.props.get(key)).toBe(String(NOW.getTime()));

      // The next two days: still within the week.
      runGuardian(g, { nowMs: NOW.getTime() + DAY_MS });
      runGuardian(g, { nowMs: NOW.getTime() + 2 * DAY_MS });
      expect(g.mails).toHaveLength(1);

      // Edge of the week, set by hand because the fake vault gets no new backups as time passes.
      g.props.set(key, String(NOW.getTime() - 7 * DAY_MS + 1));
      runGuardian(g);
      expect(g.mails).toHaveLength(1);

      g.props.set(key, String(NOW.getTime() - 7 * DAY_MS));
      runGuardian(g);
      expect(g.mails).toHaveLength(2);
      expect(g.props.get(key)).toBe(String(NOW.getTime()));
    });

    it("a problem that needs action, such as a stale vault, is never held back", () => {
      const drive = new FakeDrive();
      for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i));
      const g = loadGuardian(drive);

      runGuardian(g);
      runGuardian(g, { nowMs: NOW.getTime() + 1000 });

      expect(g.mails).toHaveLength(2);
    });

    it("a missing pool list is also a once a week reminder", () => {
      const drive = new FakeDrive();
      drive.addRun("daily", dayId(0), { refs: "missing" });
      drive.addPool("main", "unused.png__aaaa1111", 30);
      const g = loadGuardian(drive);

      const result = runGuardian(g);
      runGuardian(g, { nowMs: NOW.getTime() + 2 * DAY_MS });

      expect(result.reports[0].retention.skipped).toBe("pool-unreadable");
      expect(drive.trashCalls).toEqual([]);
      expect(g.mails).toHaveLength(1);
    });

    it("sends the reminder along with an urgent email when there is one", () => {
      const drive = new FakeDrive();
      for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i));
      drive.addRun("daily", dayId(20), { rawManifest: "garbage" });
      const g = loadGuardian(drive);

      runGuardian(g);

      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].body).toMatch(/No complete backup in the last 2 days/);
      expect(g.mails[0].body).toContain(dayId(20));
    });
  });
});

// ---------------------------------------------------------------------------
// Wave 2: time-outs, error text, version, listing checks
// ---------------------------------------------------------------------------

describe("a time-out cannot hide a dead backup", () => {
  const stoppedEarly = (report: Report) => report.alerts.find((a) => /stopped early/.test(a.title));

  it("running out of time before the newest backup was checked is a critical alert, emailed every day", () => {
    const drive = new FakeDrive();
    for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    const first = runGuardian(g, { budgetMs: 0 });
    runGuardian(g, { budgetMs: 0, nowMs: NOW.getTime() + 1000 });
    runGuardian(g, { budgetMs: 0, nowMs: NOW.getTime() + 2000 });

    expect(first.reports[0].timedOut).toBe(true);
    expect(first.reports[0].watchdog).toBeNull();
    expect(stoppedEarly(first.reports[0])?.level).toBe("critical");
    expect(g.mails).toHaveLength(3);
    expect(g.mails[0].body).toMatch(/NOT checked/);
    expect(g.props.has(g.constant<string>("PROP_SOFT_SENT"))).toBe(false);
  });

  it("stopping in the middle of reading the runs, before any complete one was reached, is critical too", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 6; i += 1) drive.addRun("daily", dayId(i), { complete: false });
    for (let i = 6; i < 40; i += 1) drive.addRun("daily", dayId(i));
    drive.msPerCall = 10;
    const g = loadGuardian(drive);

    const result = runGuardian(g, { budgetMs: 100 });

    expect(result.reports[0].watchdog).toBeNull();
    expect(stoppedEarly(result.reports[0])?.level).toBe("critical");
  });

  it("running out of time AFTER the watchdog had its answer stays a reminder sent at most once a week", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.msPerCall = 10;
    const g = loadGuardian(drive);

    const first = runGuardian(g, { budgetMs: 100 });
    runGuardian(g, { budgetMs: 100, nowMs: NOW.getTime() + 1000 });

    expect(first.reports[0].timedOut).toBe(true);
    expect(first.reports[0].watchdog).toBeNull();
    expect(stoppedEarly(first.reports[0])?.level).toBe("soft");
    expect(g.mails).toHaveLength(1);
  });

  it("stopping between two trashes also stays a weekly reminder", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 32; i += 1) drive.addRun("daily", dayId(i));
    drive.afterTrashJumpMs = 60 * 60 * 1000;
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].timedOut).toBe(true);
    expect(stoppedEarly(result.reports[0])?.level).toBe("soft");
  });

  it("a huge main vault cannot use up the time of the mirror vault", () => {
    const drive = new FakeDrive();
    const mirror = drive.add("root", "mirror-vault", true, "", NOW.getTime(), "mirror-root");
    for (let i = 0; i < 40; i += 1) drive.addRun("daily", dayId(i));
    for (let i = 4; i < 7; i += 1) drive.addRun("daily", dayId(i), {}, mirror);
    drive.msPerCall = 100;
    const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", MIRROR_FOLDER_ID: "mirror-root" });

    const result = runGuardian(g, { budgetMs: 4000 });

    expect(result.reports[0].timedOut).toBe(true);
    expect(result.reports[1].timedOut).toBe(false);
    expect(result.reports[1].error).toBeNull();
    expect(result.reports[1].watchdog).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(4) });
  });

  it("a vault that finishes early leaves its unused time to the next one", () => {
    const drive = new FakeDrive();
    const mirror = drive.add("root", "mirror-vault", true, "", NOW.getTime(), "mirror-root");
    for (let i = 0; i < 2; i += 1) drive.addRun("daily", dayId(i));
    // The mirror needs about 2.4 s of the 4 s budget: more than half of it, less than what the main vault left.
    for (let i = 4; i < 11; i += 1) drive.addRun("daily", dayId(i), {}, mirror);
    drive.msPerCall = 100;
    const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", MIRROR_FOLDER_ID: "mirror-root" });

    const result = runGuardian(g, { budgetMs: 4000 });

    expect(result.reports.map((r) => r.timedOut)).toEqual([false, false]);
    expect(result.reports[1].watchdog).toMatchObject({ kind: "stale" });
  });
});

describe("what the script emails and logs about errors", () => {
  const folderId = "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456";

  it("never puts a Drive id into an email or the log, even when the Drive error carries one", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.failNext("list", Number.POSITIVE_INFINITY, undefined, `API call to drive.files.list failed with error: File not found: ${folderId}`);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toContain("File not found");
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).toContain("File not found");
    const everything = [...g.mails.map((m) => `${m.subject}\n${m.body}`), ...g.logs].join("\n");
    expect(everything).not.toContain(folderId);
    expect(everything).not.toMatch(/[A-Za-z0-9_-]{20,}/);
  });

  it("describeError_ removes every token of 20 or more id characters and keeps the rest", () => {
    const g = loadGuardian();
    const text = (e: unknown) => g.call<string>("describeError_", e);

    expect(text(new Error(`File not found: ${folderId}`))).toBe("File not found: [id]");
    expect(text(new Error("two ids 0123456789_abcdefghij-KLMN and 12345678901234567890 end"))).toBe("two ids [id] and [id] end");
    expect(text(new Error("not an id: 1234567890123456789"))).toBe("not an id: 1234567890123456789");
    expect(text("a plain string")).toBe("a plain string");
    expect(text(new Error("word ".repeat(100))).length).toBe(300);
  });
});

describe("the guardian version", () => {
  it("is logged by dryRunGuardian", () => {
    const drive = new FakeDrive();
    const today = Date.now();
    for (let i = 0; i < 3; i += 1) drive.addRun("daily", dateKey(new Date(today - i * DAY_MS)));
    const g = loadGuardian(drive);

    g.call("dryRunGuardian");

    const version = g.constant<string>("GUARDIAN_VERSION");
    expect(g.logs.some((line) => line.includes(version))).toBe(true);
  });

  it("is in the footer of every email the script sends", () => {
    const drive = new FakeDrive();
    for (let i = 4; i < 9; i += 1) drive.addRun("daily", dayId(i));
    const g = loadGuardian(drive);

    runGuardian(g);

    const version = g.constant<string>("GUARDIAN_VERSION");
    expect(g.mails).toHaveLength(1);
    const lastLine = g.mails[0].body.trim().split("\n").pop() ?? "";
    expect(lastLine).toContain(version);
  });
});

describe("the dry run", () => {
  it("lists the runs it found, says nothing needs trashing, and never says cannot trash on a healthy vault", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.addRun("monthly", monthId(1));
    const g = loadGuardian(drive);

    runGuardian(g, { dryRun: true });

    const log = g.logs.join("\n");
    for (let i = 0; i < 10; i += 1) expect(log).toContain(dayId(i));
    expect(log).toContain(monthId(1));
    expect(log).toMatch(/healthy, nothing to trash\./);
    expect(log).not.toMatch(/cannot trash/i);
  });

  it("says cannot trash when the account may not trash in the vault", () => {
    const drive = new FakeDrive();
    drive.canTrashChildren = false;
    healthyVault(drive);
    const g = loadGuardian(drive);

    runGuardian(g, { dryRun: true });

    expect(g.logs.join("\n")).toMatch(/cannot trash/i);
  });
});

describe("a folder is checked again just before it is trashed", () => {
  it("does not trash a run folder that was moved out of daily/ after the listing, and says so", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const victim = folders[30];
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (id === victim && node) node.parentId = "root";
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].error).toMatch(/moved/);
    expect(result.reports[0].retention.trashedDaily).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expectNoForbiddenCalls(drive);
  });

  it("does not trash a pool file that was moved out of its pool folder after the listing", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const orphan = drive.addPool("main", "gone.png__cccc3333", 20);
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (id === orphan && node) node.parentId = "root";
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].error).toMatch(/moved/);
    expect(result.reports[0].retention.trashedPool).toBe(0);
  });

  it("a file with no parents at all is left alone too", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const victim = folders[30];
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (id === victim && node) node.parentId = null;
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].error).toMatch(/moved/);
  });

  it("trashes normally when nothing moved", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const g = loadGuardian(drive);

    runGuardian(g);

    expect(drive.trashCalls).toEqual([folders[30]]);
  });
});

describe("an incomplete listing is an error, not a smaller vault", () => {
  it("stops before any trash when Drive says the listing of daily/ is incomplete", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    drive.incompleteFor.add(drive.ensureFolder("root", DAILY_FOLDER));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toMatch(/incomplete/i);
    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toHaveLength(1);
    expectNoForbiddenCalls(drive);
  });

  it("stops before any pool file is trashed when the listing of blobs/main is incomplete", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    drive.addPool("main", "unused.png__aaaa1111", 30);
    drive.incompleteFor.add(drive.ensureFolder(drive.ensureFolder("root", BLOBS_FOLDER), "main"));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toMatch(/incomplete/i);
    expect(drive.trashCalls).toHaveLength(1);
    expect(drive.nodes.get(drive.trashCalls[0])?.name).toBe(dayId(30));
    expect(result.reports[0].retention.trashedPool).toBe(0);
  });

  it("reads incompleteSearch on every page, not only the first", () => {
    const drive = new FakeDrive();
    drive.pageLimit = 2;
    for (let i = 0; i < 31; i += 1) drive.addRun("daily", dayId(i));
    const apiList = drive.apiList.bind(drive);
    let page = 0;
    drive.apiList = (args) => {
      const result = apiList(args);
      page += 1;
      return page === 3 ? { ...result, incompleteSearch: true } : result;
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toMatch(/incomplete/i);
    expect(drive.trashCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Wave 3: the dry run proves the live path, log honesty, id checks, more edge cases
// ---------------------------------------------------------------------------

describe("the dry run takes the last look at what it would trash", () => {
  const folderOf = (drive: FakeDrive, name: string) => [...drive.nodes.values()].find((n) => n.isFolder && n.name === name)?.id ?? "";

  it("asks Drive for the parents of every item it would trash, trashes nothing and emails nothing", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const orphan = drive.addPool("main", "unused.png__aaaa1111", 30);
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect([...drive.parentChecks].sort()).toEqual([folders[30], folders[31], orphan].sort());
    expect(result.reports[0].parentCheck).toEqual({ sample: false, checked: 3, problems: [] });
    expect(drive.trashCalls).toEqual([]);
    expect(g.mails).toEqual([]);
    expect(g.logs.join("\n")).toMatch(/Main vault: parent check works \(3 item\(s\) that would be trashed/);
    expectNoForbiddenCalls(drive);
  });

  it("with nothing to trash it still checks a sample: the newest run folder and one pool file", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect(drive.parentChecks).toHaveLength(2);
    expect(drive.parentChecks[0]).toBe(folderOf(drive, dayId(0)));
    const poolIds = [...drive.nodes.values()].filter((n) => !n.isFolder && n.name.includes("png__")).map((n) => n.id);
    expect(poolIds).toContain(drive.parentChecks[1]);
    expect(result.reports[0].parentCheck).toEqual({ sample: true, checked: 2, problems: [] });
    expect(g.logs.join("\n")).toMatch(/Main vault: parent check works \(nothing to trash, so a sample of 2 item\(s\)/);
    expect(g.mails).toEqual([]);
  });

  it("samples just the newest run folder when the vault has no pool file, and nothing when it is empty", () => {
    const withRuns = new FakeDrive();
    for (let i = 0; i < 3; i += 1) withRuns.addRun("daily", dayId(i));
    const g1 = loadGuardian(withRuns);
    expect(runGuardian(g1, { dryRun: true }).reports[0].parentCheck).toEqual({ sample: true, checked: 1, problems: [] });

    const empty = new FakeDrive();
    const g2 = loadGuardian(empty);
    const result = runGuardian(g2, { dryRun: true });
    expect(result.reports[0].parentCheck).toEqual({ sample: true, checked: 0, problems: [] });
    expect(g2.logs.join("\n")).toMatch(/parent check: nothing to look at/);
  });

  it("flags an item whose parents do not hold its container as a problem line, with no email", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (id === folders[30] && node) node.parentId = "root";
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    const log = g.logs.join("\n");
    expect(result.reports[0].parentCheck?.problems).toHaveLength(1);
    expect(result.reports[0].parentCheck?.problems[0]).toContain(`daily/${dayId(30)}`);
    expect(log).toMatch(/Main vault: PROBLEM: parent check failed for 1 of 2 item\(s\)/);
    expect(log).not.toMatch(/parent check works/);
    expect(g.mails).toEqual([]);
    expect(result.mail).not.toBeNull();
    expect(result.reports[0].alerts.some((a) => a.level === "critical" && /parent check failed/.test(a.title))).toBe(true);
    expect(drive.trashCalls).toEqual([]);
  });

  it("flags missing parents on the sample too", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const newest = [...drive.nodes.values()].find((n) => n.isFolder && n.name === dayId(0));
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (node && newest && id === newest.id) node.parentId = null;
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect(result.reports[0].parentCheck).toMatchObject({ sample: true, checked: 2 });
    expect(result.reports[0].parentCheck?.problems).toHaveLength(1);
    expect(g.logs.join("\n")).toMatch(/PROBLEM: parent check failed for 1 of 2 item\(s\)/);
  });

  it("a failing read is a problem line too, and the other items are still checked", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.failNext("get", Number.POSITIVE_INFINITY, folders[30]);
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    expect(result.reports[0].error).toBeNull();
    expect(result.reports[0].parentCheck).toMatchObject({ sample: false, checked: 2 });
    expect(result.reports[0].parentCheck?.problems).toHaveLength(1);
    expect(result.reports[0].parentCheck?.problems[0]).toMatch(/the parent check failed/);
    expect(drive.parentChecks).toContain(folders[31]);
  });

  it("a live run makes no extra checks: only the last look before each real trash", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.addPool("main", "unused.png__aaaa1111", 1);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.parentChecks).toEqual([folders[30]]);
    expect(result.reports[0].parentCheck).toBeNull();
    expect(drive.trashCalls).toEqual([folders[30]]);
  });

  it("the sample and the planned checks share the helper of the real run: a moved item blocks a live trash with the same words", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.beforeParentCheck = (id) => {
      const node = drive.nodes.get(id);
      if (id === folders[30] && node) node.parentId = "root";
    };
    const dryDrive = new FakeDrive();
    for (let i = 0; i < 31; i += 1) dryDrive.addRun("daily", dayId(i));
    const victim = [...dryDrive.nodes.values()].find((n) => n.isFolder && n.name === dayId(30));
    dryDrive.beforeParentCheck = (id) => {
      const node = dryDrive.nodes.get(id);
      if (victim && id === victim.id && node) node.parentId = "root";
    };

    const live = runGuardian(loadGuardian(drive));
    const dry = runGuardian(loadGuardian(dryDrive), { dryRun: true });

    const sentence = "was moved out of its folder after the guardian listed it";
    expect(live.reports[0].error).toContain(sentence);
    expect(dry.reports[0].parentCheck?.problems[0]).toContain(sentence);
  });
});

describe("the run listing in the log", () => {
  it("a non time error in the middle of reading the runs logs the runs read so far, not found 0", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 5; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    // Looking inside the third run folder fails for good (a manifest that cannot be read is not an error any more, a listing that cannot be read is).
    drive.failNext("list", Number.POSITIVE_INFINITY, folders[2]);
    const g = loadGuardian(drive);

    const result = runGuardian(g, { dryRun: true });

    const log = g.logs.join("\n");
    expect(result.reports[0].error).not.toBeNull();
    expect(result.reports[0].runs.map((r) => r.runId)).toEqual([dayId(0), dayId(1)]);
    expect(log).not.toMatch(/found 0 run folder/);
    expect(log).toMatch(/read 2 run folder\(s\) so far, 2 complete \(the check did not finish\)/);
    expect(log).toContain(dayId(1));
  });

  it("says nothing about run folders when the check got nowhere (a missing property, a time-out before the first run)", () => {
    const noId = loadGuardian(new FakeDrive(), {});
    runGuardian(noId, { dryRun: true });
    expect(noId.logs.join("\n")).not.toMatch(/run folder/);

    const drive = new FakeDrive();
    healthyVault(drive);
    const timedOut = loadGuardian(drive);
    runGuardian(timedOut, { dryRun: true, budgetMs: 0 });
    expect(timedOut.logs.join("\n")).not.toMatch(/run folder/);
  });

  it("a run that finished says found, not read so far", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const g = loadGuardian(drive);

    runGuardian(g, { dryRun: true });

    expect(g.logs.join("\n")).toMatch(/found 10 run folder\(s\), 10 complete\./);
    expect(g.logs.join("\n")).not.toMatch(/so far/);
  });
});

describe("Drive id checks", () => {
  it("assertDriveId_ accepts a normal id and refuses anything that is not a non empty string of id characters", () => {
    const g = loadGuardian();
    const check = (value: unknown) => () => g.call("assertDriveId_", value);

    expect(check("1AbCdEf_-9")).not.toThrow();
    for (const bad of [undefined, null, 7, {}, [], "", "a b", "a'b", "x".repeat(101)]) {
      expect(check(bad), JSON.stringify(bad) ?? "undefined").toThrow(/not a Drive id/);
    }
  });

  it("trashItem_ with a missing parent refuses before it makes any Drive call", () => {
    const g = loadGuardian();

    expect(() => g.call("trashItem_", "abc", undefined, { nowMs: 0, dryRun: false })).toThrow(/not a Drive id/);

    expect(g.drive.parentChecks).toEqual([]);
    expect(g.drive.trashCalls).toEqual([]);
    expectNoForbiddenCalls(g.drive);
  });
});

describe("listings and re-checks that go wrong", () => {
  it("treats a listing with no incompleteSearch field as complete", () => {
    const drive = new FakeDrive();
    drive.omitIncompleteSearch = true;
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toBeNull();
    expect(drive.trashCalls).toEqual([folders[30]]);
    expect(g.mails).toEqual([]);
  });

  it("refuses to trash, and is critical, when the last look at the parents cannot be read", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.failNext("get", Number.POSITIVE_INFINITY, folders[30]);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].error).toMatch(/Service error/);
    expect(result.reports[0].retention.trashedDaily).toEqual([]);
    expect(result.reports[0].alerts.some((a) => a.level === "critical" && /could not finish/.test(a.title))).toBe(true);
    expect(g.mails).toHaveLength(1);
    expectNoForbiddenCalls(drive);
  });

  it("a mirror vault that runs out of time before its newest backup was checked is critical, every day", () => {
    const drive = new FakeDrive();
    const mirror = drive.add("root", "mirror-vault", true, "", NOW.getTime(), "mirror-root");
    for (let i = 0; i < 2; i += 1) drive.addRun("daily", dayId(i));
    // Thirty unfinished runs come first (newest), so no complete one is reached before the mirror's slice is gone.
    for (let i = 0; i < 30; i += 1) drive.addRun("daily", dayId(i), { complete: false }, mirror);
    for (let i = 30; i < 40; i += 1) drive.addRun("daily", dayId(i), {}, mirror);
    drive.msPerCall = 100;
    const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", MIRROR_FOLDER_ID: "mirror-root" });

    const first = runGuardian(g, { budgetMs: 4000 });
    runGuardian(g, { budgetMs: 4000, nowMs: NOW.getTime() + 1000 });

    expect(first.reports[0].timedOut).toBe(false);
    expect(first.reports[1].timedOut).toBe(true);
    expect(first.reports[1].watchdog).toBeNull();
    expect(first.reports[1].alerts.find((a) => /stopped early/.test(a.title))?.level).toBe("critical");
    expect(first.reports[1].alerts.find((a) => /stopped early/.test(a.title))?.title).toContain("Mirror vault");
    expect(g.mails).toHaveLength(2);
    expect(g.props.has(g.constant<string>("PROP_SOFT_SENT"))).toBe(false);
  });

  it("the time budget tests run on one clock: the fake one, frozen until a Drive call moves it", () => {
    const drive = new FakeDrive();
    drive.msPerCall = 5;
    const g = loadGuardian(drive);

    expect(drive.fixedClockMs).toBe(NOW.getTime());
    expect(vm.runInContext("Date.now()", g.context)).toBe(NOW.getTime());
    expect(vm.runInContext("Date.now()", g.context)).toBe(NOW.getTime());
    drive.apiGet("root", { fields: "capabilities", supportsAllDrives: true });
    expect(vm.runInContext("Date.now()", g.context)).toBe(NOW.getTime() + 5);
  });
});

describe("installTrigger", () => {
  it("creates one daily time driven trigger for dailyGuardian and leaves other triggers alone", () => {
    const g = loadGuardian();
    g.triggers.push({ id: "other", handler: "somethingElse", kind: "time", everyDays: 1, atHour: 3 });
    g.triggers.push({ id: "old", handler: "dailyGuardian", kind: "time", everyDays: 7, atHour: 1 });

    g.call("installTrigger");

    const mine = g.triggers.filter((t) => t.handler === "dailyGuardian");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ kind: "time", everyDays: 1 });
    expect(mine[0].atHour).toBe(g.constant("TRIGGER_HOUR"));
    expect(g.triggers.some((t) => t.id === "other")).toBe(true);
    expect(g.triggers.some((t) => t.id === "old")).toBe(false);
  });

  it("is safe to run twice", () => {
    const g = loadGuardian();
    g.call("installTrigger");
    g.call("installTrigger");
    expect(g.triggers.filter((t) => t.handler === "dailyGuardian")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// folders dated in the future
// ---------------------------------------------------------------------------

describe("folders dated in the future (planted fakes)", () => {
  /** Complete looking runs dated far ahead, with an empty pool list: what a Contributor holding a stolen key could add. */
  function plantFakes(drive: FakeDrive): { daily: string[]; monthly: string[] } {
    return {
      daily: [drive.addRun("daily", "2099-01-01", { refs: [] }), drive.addRun("daily", "2099-01-02", { refs: [] })],
      monthly: [drive.addRun("monthly", "2099-01", { refs: [] })],
    };
  }

  /** 30 real dailies and 12 real monthlies that list one pool file, plus that file. */
  function realVault(drive: FakeDrive): void {
    for (let i = 0; i < 30; i += 1) drive.addRun("daily", dayId(i), { refs: ["main/a.png__aaaa0000"] });
    for (let i = 0; i < 12; i += 1) drive.addRun("monthly", monthId(i), { refs: ["main/a.png__aaaa0000"] });
    drive.addPool("main", "a.png__aaaa0000", 40);
  }

  describe("assessWatchdog", () => {
    const daily = (runId: string, complete = true) => ({ kind: "daily", runId, complete });
    const watch = (runs: unknown[]) => loadGuardian().call<Report["watchdog"]>("assessWatchdog", runs, NOW.getTime());

    it("does not count a future run as the newest backup: a stale vault is still stale", () => {
      expect(watch([daily("2099-01-01"), daily(dayId(5))])).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(5), ageDays: 5 });
      expect(watch([daily(dayId(-2)), daily(dayId(9))])).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(9) });
    });

    it("says there is no complete backup when only fakes are complete", () => {
      expect(watch([daily("2099-01-01"), daily("2099-01-02")])).toMatchObject({ kind: "none", newestCompleteRunId: null });
    });

    it("tolerates tomorrow's date, as the app does", () => {
      expect(watch([daily(dayId(-1))])).toBeNull();
    });

    it("agrees with assessHealth about the newest real backup and about being stale (300 random vaults with fakes)", () => {
      let seed = 777;
      const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const gs = loadGuardian();
      let stale = 0;
      let withFakes = 0;
      for (let round = 0; round < 300; round += 1) {
        const runs: RunSummary[] = [];
        for (let i = 0, count = Math.floor(random() * 6); i < count; i += 1) {
          const age = Math.floor(random() * 8);
          const future = random() < 0.3;
          const runId = future ? dayId(-(2 + Math.floor(random() * 9))) : dayId(age);
          const completeRun = random() < 0.6;
          runs.push({ runId, folderId: `f${round}-${i}`, kind: random() < 0.85 ? "daily" : "monthly", complete: completeRun, manifest: completeRun ? makeManifest({ runId }) : null, ageDays: future ? 0 : age });
        }
        if (random() < 0.2) runs.push({ runId: "2027-03", folderId: `m${round}`, kind: "monthly", complete: true, manifest: makeManifest({ runId: "2027-03-01" }), ageDays: 0 });
        const health = assessHealth(runs, NOW);
        const verdict = gs.call<Report["watchdog"]>("assessWatchdog", runs.map((r) => ({ kind: r.kind, runId: r.runId, complete: r.complete })), NOW.getTime());
        const healthSaysStale = health.reasons.some((r) => r.startsWith("There is no complete backup yet.") || r.startsWith("No complete backup in the last 2 days"));
        expect(verdict !== null, `round ${round}`).toBe(healthSaysStale);
        if (verdict) {
          expect(verdict.newestCompleteRunId, `round ${round}`).toBe(health.lastCompleteRunId);
          stale += 1;
        }
        if (runs.some((r) => r.runId >= dayId(-2) || r.runId.startsWith("2027"))) withFakes += 1;
      }
      expect(stale).toBeGreaterThan(40);
      expect(withFakes).toBeGreaterThan(100);
    });
  });

  describe("planFolderPass", () => {
    type FolderRun = { kind: "daily" | "monthly"; runId: string; folderId: string; complete: boolean; hasManifestFile: boolean; ageDays: number; refsFileId: string | null; parentId: string };
    const run = (kind: "daily" | "monthly", runId: string, complete: boolean, ageDays: number, hasManifestFile = complete): FolderRun => ({
      kind,
      runId,
      folderId: `f-${kind}-${runId}`,
      complete,
      hasManifestFile,
      ageDays,
      refsFileId: `r-${kind}-${runId}`,
      parentId: `p-${kind}`,
    });

    it("ignores future runs given to it: never trashed, retained, counted, or a reason to wait for the pool", () => {
      const gs = loadGuardian();
      const runs = [
        run("daily", "2099-01-01", true, 0),
        run("daily", "2099-01-02", false, 0),
        run("monthly", "2099-01", false, 0, true),
        run("daily", dayId(0), true, 0),
      ];
      const pass = gs.call<{ trashFolders: unknown[]; retained: { runId: string }[]; poolSweep: string; keptUnreadable: string[]; trashedDaily: string[] }>("planFolderPass", runs, NOW.getTime());
      expect(pass.trashFolders).toEqual([]);
      expect(pass.retained.map((r) => r.runId)).toEqual([dayId(0)]);
      expect(pass.poolSweep).toBe("go");
      expect(pass.keptUnreadable).toEqual([]);
    });
  });

  describe("a real run of the guardian", () => {
    it("keeps every real run through six runs in a row with the fakes sitting there, and trashes nothing", () => {
      const drive = new FakeDrive();
      realVault(drive);
      plantFakes(drive);
      const g = loadGuardian(drive);

      for (let day = 0; day < 6; day += 1) {
        const result = runGuardian(g);
        expect(result.reports[0].retention, `day ${day}`).toMatchObject({ trashedDaily: [], trashedMonthly: [], trashedPool: 0, skipped: null });
      }

      expect(drive.trashCalls).toEqual([]);
      expectNoForbiddenCalls(drive);
    });

    it("never reads or lists a planted folder", () => {
      const drive = new FakeDrive();
      realVault(drive);
      const fakes = plantFakes(drive);
      const g = loadGuardian(drive);

      runGuardian(g);

      const fakeFolders = [...fakes.daily, ...fakes.monthly];
      for (const id of fakeFolders) expect(drive.listed).not.toContain(id);
      const fakeFiles = [...drive.nodes.values()].filter((n) => !n.isFolder && n.parentId !== null && fakeFolders.includes(n.parentId)).map((n) => n.id);
      expect(fakeFiles.length).toBeGreaterThan(0);
      for (const id of fakeFiles) expect(drive.fetched).not.toContain(id);
    });

    it("emails a critical alert naming the folders, every day, and trashes none of them", () => {
      const drive = new FakeDrive();
      realVault(drive);
      plantFakes(drive);
      drive.addPool("main", "secret-looking-pool-name.png__cccc3333", 1);
      const g = loadGuardian(drive);

      const first = runGuardian(g);
      const second = runGuardian(g, { nowMs: NOW.getTime() + DAY_MS });

      expect(first.reports[0].futureRuns).toEqual(["daily/2099-01-02", "daily/2099-01-01", "monthly/2099-01"]);
      expect(first.reports[0].alerts.filter((a) => a.level === "critical" && /dated in the future/.test(a.title))).toHaveLength(1);
      expect(g.mails).toHaveLength(2);
      for (const mail of g.mails) {
        expect(mail.subject).toMatch(/dated in the future/);
        expect(mail.body).toContain("daily/2099-01-01");
        expect(mail.body).toContain("daily/2099-01-02");
        expect(mail.body).toContain("monthly/2099-01");
        expect(mail.body).toMatch(/tampering/);
        expect(mail.body).not.toContain("secret-looking-pool-name");
      }
      expect(second.mail).not.toBeNull();
      expect(drive.trashCalls).toEqual([]);
    });

    it("is not throttled to once a week, even when a soft alert was sent the day before", () => {
      const drive = new FakeDrive();
      realVault(drive);
      plantFakes(drive);
      const g = loadGuardian(drive, { VAULT_FOLDER_ID: "root", SOFT_ALERT_LAST_SENT_MS: String(NOW.getTime()) });
      runGuardian(g);
      runGuardian(g, { nowMs: NOW.getTime() + DAY_MS });
      expect(g.mails).toHaveLength(2);
    });

    it("does not let a fake hide a dead real backup: both problems are in the mail", () => {
      const drive = new FakeDrive();
      for (let i = 5; i < 12; i += 1) drive.addRun("daily", dayId(i));
      plantFakes(drive);
      const g = loadGuardian(drive);

      const result = runGuardian(g);

      expect(result.reports[0].watchdog).toMatchObject({ kind: "stale", newestCompleteRunId: dayId(5) });
      expect(g.mails).toHaveLength(1);
      expect(g.mails[0].subject).toMatch(/no complete backup in the last 2 days/);
      expect(g.mails[0].subject).toMatch(/dated in the future/);
    });

    it("says there is no complete backup when only fakes are complete", () => {
      const drive = new FakeDrive();
      plantFakes(drive);
      const g = loadGuardian(drive);
      const result = runGuardian(g);
      expect(result.reports[0].watchdog).toMatchObject({ kind: "none" });
      expect(g.mails[0].subject).toMatch(/no complete backup yet/);
    });

    it("still reports the fakes when the account cannot trash", () => {
      const drive = new FakeDrive();
      drive.canTrashChildren = false;
      realVault(drive);
      plantFakes(drive);
      const g = loadGuardian(drive);

      const result = runGuardian(g);

      expect(result.reports[0].retention.skipped).toBe("no-permission");
      expect(result.reports[0].futureRuns).toHaveLength(3);
      expect(g.mails[0].subject).toMatch(/dated in the future/);
    });

    it("still reports the fakes when it runs out of time while reading the real runs", () => {
      const drive = new FakeDrive();
      for (let i = 5; i < 45; i += 1) drive.addRun("daily", dayId(i));
      plantFakes(drive);
      drive.msPerCall = 10;
      const g = loadGuardian(drive);

      const result = runGuardian(g, { budgetMs: 100 });

      expect(result.reports[0].timedOut).toBe(true);
      expect(result.reports[0].futureRuns).toHaveLength(3);
      expect(g.mails[0].subject).toMatch(/dated in the future/);
    });

    it("says nothing about the future on a vault without fakes, and tomorrow's date is not one", () => {
      const drive = new FakeDrive();
      healthyVault(drive);
      drive.addRun("daily", dateKey(new Date(NOW.getTime() + DAY_MS)), { refs: ["main/logo.png__aaaa1111"] });
      const g = loadGuardian(drive);

      const result = runGuardian(g);

      expect(result.reports[0].futureRuns).toEqual([]);
      expect(g.mails).toEqual([]);
    });

    it("lists the fakes in the dry run log as a problem, and emails nothing", () => {
      const drive = new FakeDrive();
      realVault(drive);
      plantFakes(drive);
      const g = loadGuardian(drive);

      const result = runGuardian(g, { dryRun: true });

      expect(g.mails).toEqual([]);
      expect(result.mail).not.toBeNull();
      const log = g.logs.join("\n");
      expect(log).toMatch(/PROBLEM: 3 folder\(s\) dated in the future/);
      expect(log).toContain("daily/2099-01-01");
      expect(log).toContain("monthly/2099-01");
    });

    it("keeps a duplicate future folder in the list once", () => {
      const drive = new FakeDrive();
      healthyVault(drive);
      drive.addRun("daily", "2099-01-01", { refs: [] });
      drive.addRun("daily", "2099-01-01", { refs: [] });
      const g = loadGuardian(drive);
      expect(runGuardian(g).reports[0].futureRuns).toEqual(["daily/2099-01-01"]);
    });
  });
});

describe("the small rules the script shares with runs.ts", () => {
  it("isFutureRunId_ answers like isFutureRunId for days, months and odd names at many instants", () => {
    const gs = loadGuardian();
    const instants = ["2026-12-03T00:00:00Z", "2026-12-03T23:59:59Z", "2026-12-31T23:59:59Z", "2027-01-01T00:00:00Z", "2028-02-28T12:00:00Z", "2028-02-29T12:00:00Z"];
    const names = ["2026-12-03", "2026-12-04", "2026-12-05", "2027-01-01", "2027-01-02", "2028-03-01", "2099-01-01", "2026-12", "2027-01", "2026-11", "2099-12", "2028-02", "latest", "", "2026-02-30", "2026-13", "2099-01-01-copy"];
    for (const iso of instants) {
      for (const name of names) {
        expect(gs.call("isFutureRunId_", name, Date.parse(iso)), `${name} at ${iso}`).toBe(isFutureRunId(name, new Date(iso)));
      }
    }
  });

  it("manifestBelongsToRun_ answers like manifestBelongsToRun", () => {
    const gs = loadGuardian();
    const cases: ["daily" | "monthly", string, string][] = [
      ["daily", "2026-12-03", "2026-12-03"],
      ["daily", "2026-12-03", "2026-12-02"],
      ["daily", "2026-12-03", "2026-12"],
      ["monthly", "2026-12", "2026-12-01"],
      ["monthly", "2026-12", "2026-12-31"],
      ["monthly", "2026-12", "2026-11-30"],
      ["monthly", "2026-12", "2027-12-01"],
      ["monthly", "2026-12", "2026-12"],
      ["monthly", "2026-12", "2026-12-xx"],
    ];
    for (const [kind, folder, manifestRunId] of cases) {
      expect(gs.call("manifestBelongsToRun_", kind, folder, manifestRunId), `${kind} ${folder} ${manifestRunId}`).toBe(manifestBelongsToRun(kind, folder, manifestRunId));
    }
  });
});

// ---------------------------------------------------------------------------
// a manifest.json that cannot be read at all, and the pool sweep race
// ---------------------------------------------------------------------------

describe("a manifest.json the script cannot read at all (a Google-native file answers 403)", () => {
  const manifestIdOf = (drive: FakeDrive, folderId: string): string => [...drive.nodes.values()].find((n) => n.parentId === folderId && n.name === MANIFEST_FILE)!.id;

  it("is treated like an unreadable manifest: the rest of the vault is still checked and tidied", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.forbiddenFetch.add(manifestIdOf(drive, folders[0]));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    const report = result.reports[0];
    expect(report.error).toBeNull();
    expect(report.runs[0]).toMatchObject({ runId: dayId(0), complete: false, hasManifestFile: true });
    expect(report.watchdog).toBeNull();
    // 31 runs are readable, so the 31st of them (the oldest) is the one past the keep count.
    expect(drive.trashCalls).toEqual([folders[31]]);
    expect(g.mails).toEqual([]);
    expectNoForbiddenCalls(drive);
  });

  it("keeps an old run whose manifest it cannot read, reports it, and still protects its pool files", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 4; i += 1) drive.addRun("daily", dayId(i), { refs: [] });
    const old = drive.addRun("daily", dayId(6), { refs: ["main/only-here.png__aaaa0000"] });
    drive.forbiddenFetch.add(manifestIdOf(drive, old));
    drive.addPool("main", "only-here.png__aaaa0000", 30);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].error).toBeNull();
    expect(result.reports[0].retention.keptUnreadable).toEqual([dayId(6)]);
    expect(result.reports[0].alerts.map((a) => a.level)).toEqual(["soft"]);
  });

  it("when no manifest can be read, says there is no complete backup and names the folders it could not read", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 3; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    for (const folder of folders) drive.forbiddenFetch.add(manifestIdOf(drive, folder));
    // Not named, and not counted: an unfinished daily run (no manifest.json at all) and an unreadable monthly copy.
    const unfinished = drive.addRun("daily", dayId(8), { complete: false });
    drive.forbiddenFetch.add(manifestIdOf(drive, drive.addRun("monthly", "2026-05")));
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toBeNull();
    expect(result.reports[0].watchdog).toMatchObject({ kind: "none" });
    expect(g.mails).toHaveLength(1);
    expect(g.mails[0].body).not.toContain(`daily/${dayId(8)}`);
    expect(g.mails[0].body).not.toContain("daily/2026-05");
    expect(g.mails[0].body).toMatch(/no complete backup/i);
    expect(g.mails[0].body).toMatch(/3 backup folder\(s\) have a manifest\.json this script could not read/);
    for (let i = 0; i < 3; i += 1) expect(g.mails[0].body).toContain(`daily/${dayId(i)}`);
    // Only the really unfinished old run is tidied; nothing whose manifest.json could not be read is touched.
    expect(drive.trashCalls).toEqual([unfinished]);
  });

  it("does not mention unreadable folders in the watchdog alert when there are none", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(5));
    const g = loadGuardian(drive);
    runGuardian(g);
    expect(g.mails[0].body).toMatch(/No complete backup in the last 2 days/);
    expect(g.mails[0].body).not.toMatch(/could not read/);
  });

  it("counts a time limit that hits just before a manifest is read as a time-out, not as an unreadable manifest", () => {
    const drive = new FakeDrive();
    drive.addRun("daily", dayId(0));
    drive.msPerCall = 10;
    const g = loadGuardian(drive);

    const result = runGuardian(g, { budgetMs: 40 });

    expect(result.reports[0].timedOut).toBe(true);
    expect(result.reports[0].runs).toEqual([]);
    expect(result.reports[0].watchdogAssessed).toBe(false);
    expect(g.mails[0].subject).toMatch(/stopped early, backups not checked/);
  });

  it("still stops, and says so, when the time limit hits while reading a manifest", () => {
    const drive = new FakeDrive();
    for (let i = 5; i < 45; i += 1) drive.addRun("daily", dayId(i));
    drive.msPerCall = 10;
    const g = loadGuardian(drive);

    const result = runGuardian(g, { budgetMs: 100 });

    expect(result.reports[0].timedOut).toBe(true);
    expect(result.reports[0].error).toBeNull();
  });
});

describe("what the email says when the guardian could not finish", () => {
  const couldNotFinish = (result: GuardianResult) => result.reports[0].alerts.find((a) => /could not finish/.test(a.title))!;

  it("says the backups were NOT checked and nothing was tidied when it failed before the check was done, and gives the reason", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    drive.failNext("list", Number.POSITIVE_INFINITY, undefined, "Service error: Drive");
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    const alert = couldNotFinish(result);
    expect(alert.level).toBe("critical");
    expect(alert.text).toContain("The backups were NOT checked this time.");
    expect(alert.text).toContain("Nothing was tidied.");
    expect(alert.text).toContain("Service error");
    expect(g.mails[0].body).toMatch(/NOT checked/);
  });

  it("says the check was done, and found no problem, when it failed later (a pool list that cannot be read)", () => {
    const drive = new FakeDrive();
    healthyVault(drive);
    const refs = [...drive.nodes.values()].find((n) => n.name === POOL_REFS_FILE && n.parentId !== null)!.id;
    drive.failNext("fetch", Number.POSITIVE_INFINITY, refs, "Service error: Drive");
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].error).toMatch(/Service error/);
    expect(result.reports[0].watchdogAssessed).toBe(true);
    const alert = couldNotFinish(result);
    expect(alert.text).toContain("The check for a recent complete backup was done and found no problem.");
    expect(alert.text).toContain("Nothing was tidied.");
    expect(alert.text).not.toMatch(/NOT checked/);
    expect(g.mails[0].body).not.toMatch(/NOT checked/);
  });

  it("names what was moved to the trash before it stopped, and does not claim nothing was tidied", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 32; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.failNext("update", Number.POSITIVE_INFINITY, folders[31]);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([folders[30]]);
    const alert = couldNotFinish(result);
    expect(alert.text).toContain("The check for a recent complete backup was done and found no problem.");
    expect(alert.text).toContain(`Before it stopped it moved to the Drive trash: daily ${dayId(30)}.`);
    expect(alert.text).not.toContain("Nothing was tidied");
    expect(alert.text).not.toMatch(/NOT checked/);
    expect(g.mails[0].body).toContain(`daily ${dayId(30)}`);
  });

  it("says the check raised its own alert when it did, and still lists what was trashed", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 5; i < 37; i += 1) folders.push(drive.addRun("daily", dayId(i)));
    drive.failNext("update", Number.POSITIVE_INFINITY, folders[31]);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(result.reports[0].watchdog).toMatchObject({ kind: "stale" });
    const alert = couldNotFinish(result);
    expect(alert.text).toContain("The check for a recent complete backup was done and raised its own alert.");
    expect(alert.text).toContain(`daily ${dayId(35)}`);
    expect(alert.text).not.toMatch(/NOT checked/);
  });

  it("counts unused pool files moved to the trash before a later one failed", () => {
    const drive = new FakeDrive();
    for (let i = 0; i < 5; i += 1) drive.addRun("daily", dayId(i), { refs: [] });
    const orphans = [1, 2, 3, 4].map((n) => drive.addPool("main", `unused-${n}.png__aaaa111${n}`, 30));
    drive.failNext("update", Number.POSITIVE_INFINITY, orphans[2]);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([orphans[0], orphans[1]]);
    const alert = couldNotFinish(result);
    expect(alert.text).toContain("Before it stopped it moved to the Drive trash: 2 unused file(s) in blobs/.");
    expect(alert.text).not.toContain("unused-1");
  });

  it("lists monthly folders too, and every kind together", () => {
    const drive = new FakeDrive();
    const folders: string[] = [];
    for (let i = 0; i < 31; i += 1) folders.push(drive.addRun("daily", dayId(i), { refs: [] }));
    const months: string[] = [];
    for (let i = 0; i < 13; i += 1) months.push(drive.addRun("monthly", monthId(i), { refs: [] }));
    const orphans = [1, 2].map((n) => drive.addPool("main", `unused-${n}.png__aaaa111${n}`, 30));
    drive.failNext("update", Number.POSITIVE_INFINITY, orphans[1]);
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([folders[30], months[12], orphans[0]]);
    expect(couldNotFinish(result).text).toContain(`Before it stopped it moved to the Drive trash: daily ${dayId(30)}; monthly ${monthId(12)}; 1 unused file(s) in blobs/.`);
  });

  it("says the backups were NOT checked and nothing was tidied for a missing setting", () => {
    const g = loadGuardian(new FakeDrive(), {});
    const result = runGuardian(g);
    const alert = couldNotFinish(result);
    expect(alert.text).toContain("The backups were NOT checked this time. Nothing was tidied.");
    expect(alert.text).toContain("VAULT_FOLDER_ID is not set");
  });
});

describe("the pool sweep and a backup that starts while the guardian works", () => {
  function vaultWithOrphan() {
    const drive = new FakeDrive();
    for (let i = 1; i < 10; i += 1) drive.addRun("daily", dayId(i), { refs: [] });
    const orphan = drive.addPool("main", "reused-today.png__aaaa1111", 30);
    const mainFolder = [...drive.nodes.values()].find((n) => n.isFolder && n.name === "main")!.id;
    return { drive, orphan, mainFolder };
  }

  it("trashes an unused old pool file normally (the control)", () => {
    const { drive, orphan } = vaultWithOrphan();
    runGuardian(loadGuardian(drive));
    expect(drive.trashCalls).toEqual([orphan]);
  });

  it("skips the sweep, with a note in the log and no email, when a new daily run folder appeared since it listed daily/", () => {
    const { drive, mainFolder } = vaultWithOrphan();
    let added = false;
    drive.onList = (id) => {
      if (id === mainFolder && !added) {
        added = true;
        drive.addRun("daily", dayId(0), { complete: false });
      }
    };
    const g = loadGuardian(drive);

    const result = runGuardian(g);

    expect(drive.trashCalls).toEqual([]);
    expect(result.reports[0].retention.trashedPool).toBe(0);
    expect(result.reports[0].error).toBeNull();
    expect(result.reports[0].notes).toHaveLength(1);
    expect(result.reports[0].notes[0]).toMatch(/new backup folder/);
    expect(g.logs.join("\n")).toMatch(/skipped today because a new backup folder appeared/);
    expect(g.logs.join("\n")).not.toMatch(/healthy, nothing to trash/);
    expect(g.mails).toEqual([]);
  });

  it("does not skip the sweep for a folder that was already there, or one that is not a daily run", () => {
    const { drive, orphan, mainFolder } = vaultWithOrphan();
    let added = false;
    drive.onList = (id) => {
      if (id === mainFolder && !added) {
        added = true;
        drive.addRun("monthly", "2026-05", { refs: [] });
      }
    };
    const result = runGuardian(loadGuardian(drive));
    expect(drive.trashCalls).toEqual([orphan]);
    expect(result.reports[0].notes).toEqual([]);
  });

  it("looks at daily/ again only when a pool file is about to be trashed (two more listings: the root and daily/)", () => {
    const young = new FakeDrive();
    for (let i = 1; i < 10; i += 1) young.addRun("daily", dayId(i), { refs: [] });
    young.addPool("main", "fresh.png__aaaa1111", 1);
    runGuardian(loadGuardian(young));

    const { drive: old } = vaultWithOrphan();
    runGuardian(loadGuardian(old));

    expect(young.trashCalls).toEqual([]);
    expect(old.trashCalls).toHaveLength(1);
    expect(old.listCalls - young.listCalls).toBe(2);
  });

  it("reports the skip in a dry run too", () => {
    const { drive, mainFolder } = vaultWithOrphan();
    let added = false;
    drive.onList = (id) => {
      if (id === mainFolder && !added) {
        added = true;
        drive.addRun("daily", dayId(0), { complete: false });
      }
    };
    const g = loadGuardian(drive);
    runGuardian(g, { dryRun: true });
    expect(g.logs.join("\n")).toMatch(/skipped today because a new backup folder appeared/);
  });
});
