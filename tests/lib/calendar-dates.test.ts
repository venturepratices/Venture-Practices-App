import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// Campaign and meeting dates are calendar dates stored at UTC midnight. They
// must show as the day that was picked, not the evening before in New York.

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/components/programs/stage-select", () => ({ StageSelect: () => null }));
vi.mock("@/components/ui/rich-text-editor", () => ({ RichTextEditor: () => null }));
vi.mock("@/components/ui/rich-text-content", () => ({ RichTextContent: () => null }));

const { formatCalendarDate } = await import("@/lib/utils");
const { spawnCampaignTasks } = await import("@/lib/program-template");
const { CampaignRow } = await import("@/components/programs/campaign-row");
const { CampaignsTimeline } = await import("@/components/programs/campaigns-timeline");
const { MeetingNoteItem } = await import("@/components/clients/meeting-note-item");
const { NewMeetingNoteForm } = await import("@/components/clients/new-meeting-note-form");
const { shareLinkExpiry } = await import("@/components/assets/share-link-dialog");

afterEach(() => vi.useRealTimers());

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe("formatCalendarDate", () => {
  it("shows the stored day, even when a caller passes its own options", () => {
    expect(formatCalendarDate(day("2026-10-12"))).toBe("10/12/2026");
    expect(formatCalendarDate("2027-01-01T00:00:00.000Z", { month: "short", day: "numeric" })).toBe("Jan 1");
  });
});

describe("campaign screens", () => {
  const campaign = {
    id: "c1",
    sequenceNumber: 1,
    name: null,
    mailDate: day("2026-10-01"),
    creativeDueDate: day("2026-09-03"),
    approvalDueDate: day("2026-09-10"),
    printDueDate: day("2026-09-17"),
    currentStage: "STRATEGY" as never,
  };

  it("list row shows the picked days", () => {
    const html = renderToStaticMarkup(createElement(CampaignRow, { campaign, clientId: "x" } as never));
    expect(html).toContain("Oct 1, 2026");
    expect(html).toContain("Sep 3, 2026");
    expect(html).not.toContain("Sep 30, 2026");
  });

  it("timeline month headers and tooltip match the stored months", () => {
    const html = renderToStaticMarkup(createElement(CampaignsTimeline, { campaigns: [campaign], clientId: "x" }));
    expect(html).toContain("Sep 26");
    expect(html).toContain("Oct 26");
    expect(html).not.toContain("Aug 26");
    expect(html).toContain("Mails Oct 1, 2026");
  });
});

describe("spawned campaign task deadlines", () => {
  it("fall at the end of the picked New York day, across the clock change", async () => {
    const createManyAndReturn = vi.fn().mockResolvedValue([]);
    const task = (daysBeforeMailDate: number) => ({
      title: "t",
      description: null,
      roleTag: "CLIENT" as never,
      daysBeforeMailDate,
      sequenceNumber: 1,
    });
    await spawnCampaignTasks({ task: { createManyAndReturn } } as never, {
      campaignId: "c1",
      clientId: "x",
      mailDate: day("2026-11-05"),
      stagesSnapshot: [{ stage: "STRATEGY" as never, sequenceNumber: 1, tasks: [task(0), task(7)] }],
      bindings: { accountManagerId: null, creativeId: null, productionId: null },
    });
    const deadlines = createManyAndReturn.mock.calls[0][0].data.map((d: { deadline: Date }) => d.deadline.toISOString());
    expect(deadlines).toEqual(["2026-11-06T04:59:59.999Z", "2026-10-30T03:59:59.999Z"]);
  });
});

describe("meeting notes", () => {
  it("list shows the meeting day that was picked", () => {
    const meetingNote = { id: "m", title: "Sync", meetingDate: day("2026-11-10"), transcript: "", summary: null, author: null };
    const html = renderToStaticMarkup(createElement(MeetingNoteItem, { clientId: "x", meetingNote }));
    expect(html).toContain("11/10/2026");
  });

  it("form defaults to today in New York, not tomorrow in the evening", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-11T02:00:00.000Z")); // 9 PM on the 10th
    const html = renderToStaticMarkup(createElement(NewMeetingNoteForm, { clientId: "x", teamMembers: [] }));
    expect(html).toContain('value="2026-11-10"');
  });
});

describe("share link expiry", () => {
  it("lasts to the end of the chosen day in New York", () => {
    expect(shareLinkExpiry("2026-10-09")).toBe("2026-10-10T03:59:59.999Z");
  });
});
