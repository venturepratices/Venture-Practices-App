import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A deal left open in a background tab must not keep asking Gmail every 12
// seconds. Node has no page, so `document` is a stand-in.

vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "", useSearchParams: () => null }));

const { pollWhileVisible } = await import("@/components/sales/conversations-section");

const page = Object.assign(new EventTarget(), { visibilityState: "visible" });

function show(state: "visible" | "hidden") {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  page.visibilityState = "visible";
  vi.stubGlobal("document", page);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("polls while on screen, pauses in the background, and refreshes on return", () => {
  const poll = vi.fn();
  const stop = pollWhileVisible(poll, 12_000);

  vi.advanceTimersByTime(24_000);
  expect(poll).toHaveBeenCalledTimes(2);

  show("hidden");
  vi.advanceTimersByTime(120_000);
  expect(poll).toHaveBeenCalledTimes(2);

  show("visible");
  expect(poll).toHaveBeenCalledTimes(3);
  vi.advanceTimersByTime(12_000);
  expect(poll).toHaveBeenCalledTimes(4);

  stop();
  show("visible");
  vi.advanceTimersByTime(60_000);
  expect(poll).toHaveBeenCalledTimes(4);
});
