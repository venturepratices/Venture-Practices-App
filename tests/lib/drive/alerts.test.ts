import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// alertAdmins() tells every admin on Slack that something is wrong with the
// backups, and leaves an in-app notification for each of them as a durable trace. It runs from the
// backup cron and must never throw: an alert that breaks the backup it is reporting on would be
// worse than no alert. The real postSlackCard never throws and answers true only when Slack took
// the card (false for a refusal, a network error or a missing token): the mock follows that contract.

const findManyMock = vi.fn();
const createManyMock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    teamMember: { findMany: (...args: unknown[]) => findManyMock(...args) },
    notification: { createMany: (...args: unknown[]) => createManyMock(...args) },
  },
}));

const resolveSlackUserIdMock = vi.fn();
const postSlackCardMock = vi.fn();
vi.mock("@/lib/slack", () => ({
  resolveSlackUserId: (...args: unknown[]) => resolveSlackUserIdMock(...args),
  postSlackCard: (...args: unknown[]) => postSlackCardMock(...args),
}));

const notifyChannelMock = vi.fn();
vi.mock("@/lib/notify", () => ({
  notifyChannel: (...args: unknown[]) => notifyChannelMock(...args),
}));

const { alertAdmins } = await import("@/lib/drive/alerts");

const message = { title: "Backup failed", lines: ["Reason: Drive said no", "3 files could not be copied"] };

type Card = { attachments: { color: string; fallback: string; blocks: { type: string; text?: { text: string }; elements?: unknown[] }[] }[] };

function cardText(card: Card): string {
  return JSON.stringify(card.attachments[0].blocks);
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  findManyMock.mockReset();
  resolveSlackUserIdMock.mockReset();
  postSlackCardMock.mockReset();
  notifyChannelMock.mockReset();
  createManyMock.mockReset();
  createManyMock.mockResolvedValue({ count: 0 });
  postSlackCardMock.mockResolvedValue(true);
  notifyChannelMock.mockResolvedValue(undefined);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
});

afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

describe("alertAdmins", () => {
  it("asks for admins only, with just the fields it needs", async () => {
    findManyMock.mockResolvedValue([]);

    await alertAdmins(message);

    expect(findManyMock).toHaveBeenCalledTimes(1);
    expect(findManyMock.mock.calls[0][0]).toEqual({
      where: { isAdmin: true },
      select: { id: true, email: true, slackUserId: true },
    });
  });

  it("sends each admin with a Slack id one card, and nothing to the channel", async () => {
    const ann = { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" };
    const bob = { id: "m2", email: "bob@example.com", slackUserId: null };
    findManyMock.mockResolvedValue([ann, bob]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : "U0BOB"));

    await alertAdmins(message);

    expect(resolveSlackUserIdMock.mock.calls.map(([m]) => m)).toEqual([ann, bob]);
    expect(postSlackCardMock.mock.calls.map(([channel]) => channel)).toEqual(["U0ANN", "U0BOB"]);
    expect(notifyChannelMock).not.toHaveBeenCalled();
  });

  it("builds the card from the title and lines, with the Backup kicker and a button to the Backups page", async () => {
    findManyMock.mockResolvedValue([{ id: "m1", email: "ann@example.com", slackUserId: "U0ANN" }]);
    resolveSlackUserIdMock.mockResolvedValue("U0ANN");

    await alertAdmins(message);

    const card = postSlackCardMock.mock.calls[0][1] as Card;
    const text = cardText(card);
    const kicker = card.attachments[0].blocks.find((b) => b.type === "context");
    expect(JSON.stringify(kicker)).toContain('"text":"Backup"');
    expect(text).toContain("*Backup failed*");
    expect(text).toContain("Reason: Drive said no");
    expect(text).toContain("3 files could not be copied");
    expect(text).toContain("Open Backups");
    expect(text).toContain("https://app.example.com/ops/backups");
    expect(card.attachments[0].fallback).toContain("Backup failed");
  });

  it("leaves the button out when the app's web address is not set, so Slack never gets a link it would reject", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    findManyMock.mockResolvedValue([{ id: "m1", email: "ann@example.com", slackUserId: "U0ANN" }]);
    resolveSlackUserIdMock.mockResolvedValue("U0ANN");

    await alertAdmins(message);

    const card = postSlackCardMock.mock.calls[0][1] as Card;
    expect(cardText(card)).not.toContain("Open Backups");
    expect(cardText(card)).toContain("Backup failed");
  });

  it("skips an admin with no Slack account and still reaches the others without using the channel", async () => {
    findManyMock.mockResolvedValue([
      { id: "m1", email: "ann@example.com", slackUserId: null },
      { id: "m2", email: "bob@example.com", slackUserId: "U0BOB" },
    ]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m2" ? "U0BOB" : null));

    await alertAdmins(message);

    expect(postSlackCardMock.mock.calls.map(([channel]) => channel)).toEqual(["U0BOB"]);
    expect(notifyChannelMock).not.toHaveBeenCalled();
  });

  it("falls back to the team channel when no admin has a resolvable Slack id", async () => {
    findManyMock.mockResolvedValue([{ id: "m1", email: "ann@example.com", slackUserId: null }]);
    resolveSlackUserIdMock.mockResolvedValue(null);

    await alertAdmins(message);

    expect(postSlackCardMock).not.toHaveBeenCalled();
    expect(notifyChannelMock).toHaveBeenCalledTimes(1);
    expect(notifyChannelMock).toHaveBeenCalledWith({ title: message.title, lines: message.lines, linkPath: "/ops/backups" });
  });

  it("falls back to the team channel when there are no admins", async () => {
    findManyMock.mockResolvedValue([]);

    await alertAdmins(message);

    expect(notifyChannelMock).toHaveBeenCalledWith({ title: message.title, lines: message.lines, linkPath: "/ops/backups" });
  });

  it("swallows a Slack error for one admin and still alerts the next", async () => {
    findManyMock.mockResolvedValue([
      { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" },
      { id: "m2", email: "bob@example.com", slackUserId: "U0BOB" },
    ]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : "U0BOB"));
    postSlackCardMock.mockImplementation(async (channel: string) => {
      if (channel === "U0ANN") throw new Error("Slack is down");
      return true;
    });

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(postSlackCardMock.mock.calls.map(([channel]) => channel)).toEqual(["U0ANN", "U0BOB"]);
    expect(notifyChannelMock).not.toHaveBeenCalled();
  });

  it("falls back to the channel when Slack refuses every DM (the real postSlackCard answers false, it does not throw)", async () => {
    findManyMock.mockResolvedValue([
      { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" },
      { id: "m2", email: "bob@example.com", slackUserId: "U0BOB" },
    ]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : "U0BOB"));
    postSlackCardMock.mockResolvedValue(false);

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(postSlackCardMock).toHaveBeenCalledTimes(2);
    expect(notifyChannelMock).toHaveBeenCalledTimes(1);
    expect(notifyChannelMock).toHaveBeenCalledWith({ title: message.title, lines: message.lines, linkPath: "/ops/backups" });
  });

  it("does not use the channel when at least one DM was really delivered", async () => {
    findManyMock.mockResolvedValue([
      { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" },
      { id: "m2", email: "bob@example.com", slackUserId: "U0BOB" },
    ]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : "U0BOB"));
    postSlackCardMock.mockImplementation(async (channel: string) => channel === "U0BOB");

    await alertAdmins(message);

    expect(postSlackCardMock).toHaveBeenCalledTimes(2);
    expect(notifyChannelMock).not.toHaveBeenCalled();
  });

  it("falls back to the channel when one DM throws and the other is refused, and still does not throw", async () => {
    findManyMock.mockResolvedValue([
      { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" },
      { id: "m2", email: "bob@example.com", slackUserId: "U0BOB" },
    ]);
    resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : "U0BOB"));
    postSlackCardMock.mockImplementation(async (channel: string) => {
      if (channel === "U0ANN") throw new Error("Slack is down");
      return false;
    });

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(notifyChannelMock).toHaveBeenCalledTimes(1);
  });

  describe("the in-app trace", () => {
    const admins = [
      { id: "m1", email: "ann@example.com", slackUserId: "U0ANN" },
      { id: "m2", email: "bob@example.com", slackUserId: null },
      { id: "m3", email: "cy@example.com", slackUserId: null },
    ];

    it("writes one in-app notification per admin, with the fixed alert text and a link to the Backups page", async () => {
      findManyMock.mockResolvedValue(admins);
      resolveSlackUserIdMock.mockImplementation(async (member: { id: string }) => (member.id === "m1" ? "U0ANN" : null));

      await alertAdmins(message);

      expect(createManyMock).toHaveBeenCalledTimes(1);
      const { data } = createManyMock.mock.calls[0][0] as { data: Record<string, unknown>[] };
      expect(data.map((row) => row.recipientId)).toEqual(["m1", "m2", "m3"]);
      for (const row of data) {
        expect(row).toMatchObject({
          type: "BOT_ALERT",
          entityType: "BackupVault",
          entityId: "google-drive",
          entityLabel: "Google Drive backup",
          linkPath: "/ops/backups",
        });
        expect(row.message).toBe("Backup failed: Reason: Drive said no 3 files could not be copied");
      }
    });

    it("writes the trace even when Slack delivered every DM, and even when the channel fallback was needed", async () => {
      findManyMock.mockResolvedValue(admins);
      resolveSlackUserIdMock.mockResolvedValue("U0ANN");
      await alertAdmins(message);
      expect(createManyMock).toHaveBeenCalledTimes(1);

      createManyMock.mockClear();
      postSlackCardMock.mockResolvedValue(false);
      await alertAdmins(message);
      expect(createManyMock).toHaveBeenCalledTimes(1);
      expect(notifyChannelMock).toHaveBeenCalledTimes(1);
    });

    it("writes nothing when there are no admins, and the channel fallback still runs", async () => {
      findManyMock.mockResolvedValue([]);
      await alertAdmins(message);
      expect(createManyMock).not.toHaveBeenCalled();
      expect(notifyChannelMock).toHaveBeenCalledTimes(1);
    });

    it("never fails the backup when the in-app write fails: the Slack side still runs and the log holds none of the text", async () => {
      findManyMock.mockResolvedValue(admins);
      resolveSlackUserIdMock.mockResolvedValue("U0ANN");
      createManyMock.mockRejectedValue(new Error("write failed: Reason: Drive said no"));

      await expect(alertAdmins(message)).resolves.toBeUndefined();

      expect(postSlackCardMock).toHaveBeenCalled();
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain("Drive said no");
      expect(logged).not.toContain("3 files");
      expect(logged).not.toContain("ann@example.com");
    });

    it("still reaches the channel, when Slack refused every DM, even though the in-app write failed", async () => {
      findManyMock.mockResolvedValue(admins);
      resolveSlackUserIdMock.mockResolvedValue("U0ANN");
      postSlackCardMock.mockResolvedValue(false);
      createManyMock.mockRejectedValue(new Error("write failed"));

      await expect(alertAdmins(message)).resolves.toBeUndefined();

      expect(notifyChannelMock).toHaveBeenCalledTimes(1);
    });

    it("keeps an over-long message within a sane size", async () => {
      findManyMock.mockResolvedValue([admins[0]]);
      resolveSlackUserIdMock.mockResolvedValue("U0ANN");
      await alertAdmins({ title: "Backup failed", lines: ["x".repeat(2000)] });
      const { data } = createManyMock.mock.calls[0][0] as { data: { message: string }[] };
      expect(data[0].message.length).toBeLessThanOrEqual(500);
    });
  });

  it("does not throw when looking up a Slack id fails", async () => {
    findManyMock.mockResolvedValue([{ id: "m1", email: "ann@example.com", slackUserId: null }]);
    resolveSlackUserIdMock.mockRejectedValue(new Error("lookup failed"));

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(notifyChannelMock).toHaveBeenCalledTimes(1);
  });

  it("does not throw when the database fails, and logs a fixed message that holds none of the lines", async () => {
    findManyMock.mockRejectedValue(new Error("database is down: Reason: Drive said no"));

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("alertAdmins");
    expect(logged).not.toContain("Drive said no");
    expect(logged).not.toContain("3 files");
  });

  it("does not throw when the channel fallback itself fails", async () => {
    findManyMock.mockResolvedValue([]);
    notifyChannelMock.mockRejectedValue(new Error("channel failed"));

    await expect(alertAdmins(message)).resolves.toBeUndefined();

    expect(JSON.stringify(warn.mock.calls)).not.toContain("3 files");
  });

  it("never logs the lines when a DM fails", async () => {
    findManyMock.mockResolvedValue([{ id: "m1", email: "ann@example.com", slackUserId: "U0ANN" }]);
    resolveSlackUserIdMock.mockResolvedValue("U0ANN");
    postSlackCardMock.mockRejectedValue(new Error("Slack is down"));

    await alertAdmins(message);

    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("Drive said no");
    expect(logged).not.toContain("3 files");
    expect(logged).not.toContain("ann@example.com");
  });
});
