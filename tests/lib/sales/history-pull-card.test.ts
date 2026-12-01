import { describe, expect, it } from "vitest";

import { foundLines } from "@/components/sales/history-pull-card";

// The first press's answer, in plain words. An account with no mailbox or no logged calls says so and stops.
describe("foundLines", () => {
  it("says there is nothing to pull when Pipedrive has no emails and no calls", () => {
    expect(foundLines({ emailThreads: 0, calls: 0, emailsMore: false, callsMore: false })).toEqual([
      "No emails to pull.",
      "No calls to pull.",
    ]);
  });

  it("counts what was found, with 'plus' when a first page was full", () => {
    expect(foundLines({ emailThreads: 1, calls: 12, emailsMore: false, callsMore: false })).toEqual([
      "1 email conversation found.",
      "12 calls found.",
    ]);
    expect(foundLines({ emailThreads: 300, calls: 50, emailsMore: true, callsMore: true })).toEqual([
      "300+ email conversations found.",
      "50+ calls found.",
    ]);
  });
});
