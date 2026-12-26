import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// Deleting a client: the safety backup is taken before anything changes, and
// the dialog says what really happens to tasks and projects.

const h = vi.hoisted(() => ({ calls: [] as string[], writeBackup: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: vi.fn().mockResolvedValue({ user: { id: "u1", name: "Sam" } }) }));
vi.mock("@/lib/permissions", () => ({
  requireCapability: vi.fn(),
  requireClientAccess: vi.fn(),
  toErrorResponse: vi.fn(),
}));
vi.mock("@/lib/slack", () => ({ archiveClientChannel: vi.fn() }));
vi.mock("@/lib/archive", () => ({
  archiveCampaign: vi.fn(async () => {
    h.calls.push("archive");
  }),
}));
vi.mock("@/lib/backup", () => ({
  createDatabaseSnapshot: vi.fn(async () => ({ createdAt: "2026-12-01T00:00:00.000Z" })),
  writeBackupToBlob: h.writeBackup,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    client: { findUnique: vi.fn().mockResolvedValue({ id: "c", name: "Acme", slackChannelId: null }), delete: vi.fn() },
    clientOrder: { count: vi.fn().mockResolvedValue(0) },
    campaign: { findMany: vi.fn().mockResolvedValue([{ id: "k1" }]) },
    activityLog: { create: vi.fn() },
    $transaction: vi.fn(async () => {
      h.calls.push("delete");
    }),
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/components/ui/dialog", () => {
  const Pass = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
  return {
    Dialog: Pass,
    DialogContent: Pass,
    DialogDescription: Pass,
    DialogFooter: Pass,
    DialogHeader: Pass,
    DialogTitle: Pass,
    DialogTrigger: () => null,
  };
});

const route = await import("@/app/api/clients/[clientId]/route");
const { DeleteClientDialog } = await import("@/components/clients/delete-client-dialog");

const run = () =>
  route.DELETE(new Request("http://localhost/api/clients/c", { method: "DELETE", body: JSON.stringify({ confirmName: "Acme" }) }), {
    params: Promise.resolve({ clientId: "c" }),
  });

afterEach(() => {
  h.calls.length = 0;
  h.writeBackup.mockReset();
});

describe("DELETE /api/clients/[clientId]", () => {
  it("backs up before archiving campaigns", async () => {
    h.writeBackup.mockImplementation(async () => {
      h.calls.push("backup");
      return { written: true, pathname: "p" };
    });
    expect((await run()).status).toBe(200);
    expect(h.calls).toEqual(["backup", "archive", "delete"]);
  });

  it("changes nothing when the backup is not written", async () => {
    h.writeBackup.mockResolvedValue({ written: false });
    expect((await run()).status).toBe(500);
    expect(h.calls).toEqual([]);
  });
});

describe("DeleteClientDialog", () => {
  it("says projects are kept, not deleted", () => {
    const html = renderToStaticMarkup(createElement(DeleteClientDialog, { clientId: "c", clientName: "Acme" }));
    expect(html).not.toContain("workflows");
    expect(html).toContain("Tasks and projects tied to this client are kept but become internal");
  });
});
