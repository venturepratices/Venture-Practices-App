/**
 * The rules of the Back up now button, with no React in them so they can be run with fake timers in a test.
 * The button is off while it asks and for about a minute after the backup started (the action answers at once,
 * long before the backup is done), a second press does nothing, the notice says the backup STARTED, and leaving
 * the page clears the timer and stops any late answer from changing anything.
 */

/** How long Back up now stays off after the action answered that it started. */
export const COOLDOWN_MS = 60_000;

export type Phase = "idle" | "asking" | "cooling";
export type Notice = { tone: "info" | "warn"; title: string; body: string };
export type BackupNowState = { phase: Phase; notice: Notice | null };

export const IDLE: BackupNowState = { phase: "idle", notice: null };

export const STARTED_NOTICE: Notice = {
  tone: "info",
  title: "Backup started.",
  body: "It keeps going in the background and can take a minute or two. Refresh this page to see how it went. If today's backup is already finished, nothing new is made: there is one backup a day.",
};

export function buttonLabel(phase: Phase): string {
  return phase === "asking" ? "Starting..." : phase === "cooling" ? "Backup started" : "Back up now";
}

type Options = {
  /** Starts the backup. `ok` means it STARTED. May reject: that is shown as `failedMessage`. */
  start: () => Promise<{ ok: boolean; message: string }>;
  /** The fixed sentence for an action that threw. Never the error's own text. */
  failedMessage: string;
  onChange: (state: BackupNowState) => void;
};

export function createBackupNow({ start, failedMessage, onChange }: Options) {
  let state: BackupNowState = IDLE;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function set(next: BackupNowState) {
    if (disposed) return;
    state = next;
    onChange(state);
  }

  return {
    state: () => state,

    /** Press the button. Does nothing unless it is idle: that is what makes a double click one call. */
    async press(): Promise<void> {
      if (disposed || state.phase !== "idle") return;
      set({ ...state, phase: "asking" });
      let result: { ok: boolean; message: string };
      try {
        result = await start();
      } catch {
        result = { ok: false, message: failedMessage };
      }
      if (disposed) return;
      if (result.ok) {
        set({ phase: "cooling", notice: STARTED_NOTICE });
        timer = setTimeout(() => {
          timer = null;
          set({ ...state, phase: "idle" });
        }, COOLDOWN_MS);
      } else {
        set({ phase: "idle", notice: { tone: "warn", title: "", body: result.message } });
      }
    },

    dismiss(): void {
      set({ ...state, notice: null });
    },

    /** The page was left. Safe to call twice. */
    dispose(): void {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
