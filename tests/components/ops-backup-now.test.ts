import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The Back up now button's rules (src/components/ops/backups/backup-now-machine.ts): off while it asks and for 60
// seconds after it started, says STARTED (never done), cannot be pressed twice, and ends cleanly when the page is
// left. The repo has no DOM test setup (vitest runs in node, no jsdom or Testing Library), so the rules live in a
// plain state machine that is driven here with fake timers, and the component is drawn once from the server side.

vi.mock("@/app/(app)/ops/backups/actions", () => ({ runBackupNowAction: vi.fn(), verifyBackupAction: vi.fn(), scratchRestoreAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const machine = await import("@/components/ops/backups/backup-now-machine");
const { BackupNowHeader } = await import("@/components/ops/backups/backup-now");
// The real component takes required children; typed here as a plain component so createElement can pass them as the usual extra argument.
const Header = BackupNowHeader as unknown as FunctionComponent<{ disabled: boolean }>;
const { createBackupNow, COOLDOWN_MS, STARTED_NOTICE, buttonLabel, IDLE } = machine;
type State = import("@/components/ops/backups/backup-now-machine").BackupNowState;

const FAILED = "The backup could not be started. Try again in a minute. If it keeps failing, ask your tech helper.";
const STARTED_MESSAGE = "The backup has started. It runs in the background and can take a minute or two. Refresh this page to see how it went.";

/** A promise the test settles by hand, so "still asking" can be looked at before the action answers. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(start: () => Promise<{ ok: boolean; message: string }>) {
  const states: State[] = [];
  const m = createBackupNow({ start, failedMessage: FAILED, onChange: (s) => states.push(s) });
  return { m, states, last: () => states.at(-1) ?? IDLE };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("the 60 second rule", () => {
  it("is 60 seconds", () => {
    expect(COOLDOWN_MS).toBe(60_000);
  });

  it("is off while it asks, and the button says it is starting", async () => {
    const answer = deferred<{ ok: boolean; message: string }>();
    const { m, last } = setup(() => answer.promise);
    expect(m.state().phase).toBe("idle");
    expect(buttonLabel("idle")).toBe("Back up now");

    const pressed = m.press();
    expect(last().phase).toBe("asking");
    expect(buttonLabel(last().phase)).toBe("Starting...");
    expect(last().notice).toBeNull();

    answer.resolve({ ok: true, message: STARTED_MESSAGE });
    await pressed;
  });

  it("stays off for 59 seconds after the action answered, and is back at 60", async () => {
    const { m, last } = setup(async () => ({ ok: true, message: STARTED_MESSAGE }));
    await m.press();
    expect(last().phase).toBe("cooling");

    vi.advanceTimersByTime(59_000);
    expect(m.state().phase).toBe("cooling");
    vi.advanceTimersByTime(999);
    expect(m.state().phase).toBe("cooling");
    vi.advanceTimersByTime(1);
    expect(m.state().phase).toBe("idle");
    expect(last().phase).toBe("idle");
  });

  it("counts the 60 seconds from when the action answered, not from the click", async () => {
    const answer = deferred<{ ok: boolean; message: string }>();
    const { m } = setup(() => answer.promise);
    const pressed = m.press();
    vi.advanceTimersByTime(30_000); // a slow answer
    expect(m.state().phase).toBe("asking");
    answer.resolve({ ok: true, message: STARTED_MESSAGE });
    await pressed;
    vi.advanceTimersByTime(59_999);
    expect(m.state().phase).toBe("cooling");
    vi.advanceTimersByTime(1);
    expect(m.state().phase).toBe("idle");
  });

  it("can be pressed again once the 60 seconds are up", async () => {
    const start = vi.fn(async () => ({ ok: true, message: STARTED_MESSAGE }));
    const { m } = setup(start);
    await m.press();
    vi.advanceTimersByTime(60_000);
    await m.press();
    expect(start).toHaveBeenCalledTimes(2);
  });
});

describe("what it says", () => {
  it("says the backup STARTED, that it carries on in the background, and that today's finished backup is not made again", async () => {
    const { m, last } = setup(async () => ({ ok: true, message: STARTED_MESSAGE }));
    await m.press();
    const notice = last().notice;
    expect(notice).toEqual(STARTED_NOTICE);
    const words = `${notice?.title} ${notice?.body}`;
    expect(words).toMatch(/started/i);
    expect(words).toMatch(/background/i);
    expect(words).toMatch(/one backup a day/i);
    expect(words).not.toMatch(/\b(done|complete|completed|finished successfully)\b/i);
    expect(notice?.tone).toBe("info");
    expect(buttonLabel("cooling")).toBe("Backup started");
    expect(buttonLabel("cooling")).not.toMatch(/done|complete/i);
  });

  it("uses no en dash or em dash", () => {
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    expect(`${STARTED_NOTICE.title} ${STARTED_NOTICE.body} ${buttonLabel("idle")} ${buttonLabel("asking")} ${buttonLabel("cooling")}`).not.toMatch(dashes);
  });

  it("keeps the notice when the 60 seconds end, until it is dismissed", async () => {
    const { m, last } = setup(async () => ({ ok: true, message: STARTED_MESSAGE }));
    await m.press();
    vi.advanceTimersByTime(60_000);
    expect(last().notice).toEqual(STARTED_NOTICE);
    m.dismiss();
    expect(last().notice).toBeNull();
    expect(last().phase).toBe("idle");
  });

  it("dismissing during the cooldown clears the notice but not the cooldown", async () => {
    const { m, last } = setup(async () => ({ ok: true, message: STARTED_MESSAGE }));
    await m.press();
    m.dismiss();
    expect(last().notice).toBeNull();
    expect(last().phase).toBe("cooling");
    vi.advanceTimersByTime(60_000);
    expect(last().phase).toBe("idle");
  });
});

describe("pressing it twice", () => {
  it("calls the action once for a double click while it is asking", async () => {
    const answer = deferred<{ ok: boolean; message: string }>();
    const start = vi.fn(() => answer.promise);
    const { m } = setup(start);
    const first = m.press();
    const second = m.press();
    const third = m.press();
    answer.resolve({ ok: true, message: STARTED_MESSAGE });
    await Promise.all([first, second, third]);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("calls the action once for presses during the 60 seconds", async () => {
    const start = vi.fn(async () => ({ ok: true, message: STARTED_MESSAGE }));
    const { m } = setup(start);
    await m.press();
    vi.advanceTimersByTime(30_000);
    await m.press();
    vi.advanceTimersByTime(29_999);
    await m.press();
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("when it does not start", () => {
  it("shows the fixed failure sentence when the action rejects, and is ready again at once with no timer left", async () => {
    const { m, last } = setup(async () => {
      throw new Error("This action is for admins only. postgres://user:secret@host/db");
    });
    await m.press();
    expect(last().phase).toBe("idle");
    expect(last().notice).toEqual({ tone: "warn", title: "", body: FAILED });
    expect(JSON.stringify(last())).not.toContain("secret");
    expect(JSON.stringify(last())).not.toContain("admins only");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can be pressed again after a failure", async () => {
    const start = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ ok: true, message: STARTED_MESSAGE });
    const { m, last } = setup(start);
    await m.press();
    await m.press();
    expect(start).toHaveBeenCalledTimes(2);
    expect(last().phase).toBe("cooling");
    expect(last().notice).toEqual(STARTED_NOTICE);
  });

  it("shows the action's own refusal and starts no cooldown when it says no", async () => {
    const refusal = "Google Drive backup is not set up. Set GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON and GOOGLE_DRIVE_BACKUP_FOLDER_ID in Vercel first.";
    const { m, last } = setup(async () => ({ ok: false, message: refusal }));
    await m.press();
    expect(last()).toEqual({ phase: "idle", notice: { tone: "warn", title: "", body: refusal } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replaces an old notice when a new press answers", async () => {
    const start = vi.fn().mockResolvedValueOnce({ ok: false, message: "No." }).mockResolvedValueOnce({ ok: true, message: STARTED_MESSAGE });
    const { m, last } = setup(start);
    await m.press();
    expect(last().notice?.tone).toBe("warn");
    await m.press();
    expect(last().notice).toEqual(STARTED_NOTICE);
  });
});

describe("leaving the page", () => {
  it("clears the 60 second timer and changes nothing afterwards", async () => {
    const { m, states } = setup(async () => ({ ok: true, message: STARTED_MESSAGE }));
    await m.press();
    expect(vi.getTimerCount()).toBe(1);
    const seen = states.length;
    m.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(120_000);
    expect(states).toHaveLength(seen);
  });

  it("does not update anything when the action answers after the page was left", async () => {
    const answer = deferred<{ ok: boolean; message: string }>();
    const { m, states } = setup(() => answer.promise);
    const pressed = m.press();
    const seen = states.length;
    m.dispose();
    answer.resolve({ ok: true, message: STARTED_MESSAGE });
    await pressed;
    expect(states).toHaveLength(seen);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not update anything when the action rejects after the page was left", async () => {
    const answer = deferred<{ ok: boolean; message: string }>();
    const { m, states } = setup(() => answer.promise);
    const pressed = m.press();
    const seen = states.length;
    m.dispose();
    answer.reject(new Error("late"));
    await pressed;
    expect(states).toHaveLength(seen);
  });

  it("ignores a press and a dismiss after it was left, and may be disposed twice", async () => {
    const start = vi.fn(async () => ({ ok: true, message: STARTED_MESSAGE }));
    const { m, states } = setup(start);
    m.dispose();
    m.dispose();
    await m.press();
    m.dismiss();
    expect(start).not.toHaveBeenCalled();
    expect(states).toHaveLength(0);
  });
});

describe("the header as first drawn", () => {
  const render = (disabled: boolean) => renderToStaticMarkup(createElement(Header, { disabled }, createElement("div", null, "title block")));
  const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

  it("shows the title block and an enabled Back up now button", () => {
    const html = render(false);
    expect(text(html)).toContain("title block");
    expect(text(html)).toContain("Back up now");
    const button = html.match(/<button\b[^>]*>/)?.[0] ?? "";
    expect(button).not.toMatch(/\sdisabled=""/);
    expect(button).not.toContain('title="Finish setup first"');
  });

  it("switches the button off with a reason before setup is finished", () => {
    const button = render(true).match(/<button\b[^>]*>/)?.[0] ?? "";
    expect(button).toMatch(/\sdisabled=""/);
    expect(button).toContain('title="Finish setup first"');
  });

  it("has the notice's live region in the page from the start, empty, and nothing hides it", () => {
    const html = render(false);
    const region = html.match(/<div\b[^>]*aria-live="polite"[^>]*>/)?.[0] ?? "";
    expect(region).not.toBe("");
    expect(region).not.toMatch(/(^|[\s:"])(hidden|invisible|sr-only)([\s=">]|$)|display:\s*none|aria-hidden/);
    // Empty: no notice has been added yet.
    expect(html).toMatch(/aria-live="polite"[^>]*><\/div>/);
  });
});
