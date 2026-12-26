import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The client portal: what a removed login sees, and what the business info
// form gets back. A page must not send a login that no longer counts to
// /login, because the proxy sends it straight back to /portal, forever.

const h = vi.hoisted(() => ({
  session: vi.fn(),
  requireSession: vi.fn(),
  clientUpdate: vi.fn(),
  redirect: vi.fn(() => {
    throw new Error("redirected");
  }),
}));

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  redirect: h.redirect,
}));
vi.mock("@/lib/auth", () => ({ auth: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/activity-log", () => ({ logActivity: vi.fn() }));
vi.mock("@/lib/permissions", () => ({
  getClientUserSession: h.session,
  requireClientUserSession: h.requireSession,
  toErrorResponse: vi.fn(),
}));
// Slow to load (markup canvas and PDF viewer) and never reached here.
vi.mock("@/components/assets/asset-viewer", () => ({ AssetViewer: () => null }));
// No query may run for a login that no longer counts: anything not listed here is undefined and would throw.
vi.mock("@/lib/prisma", () => ({
  prisma: {
    client: { update: h.clientUpdate },
    clientIntake: { upsert: vi.fn(async () => ({ clientId: "client-a", services: "Implants" })) },
    $transaction: (work: Promise<unknown>[]) => Promise.all(work),
  },
}));

const { PortalSignedOut } = await import("@/components/portal/portal-signed-out");

type Page = (props: { params: Promise<Record<string, string>>; searchParams: Promise<Record<string, string>>; children: null }) => Promise<ReactElement>;

const PAGES: [string, () => Promise<{ default: unknown }>][] = [
  ["the layout", () => import("@/app/portal/layout")],
  ["My assets", () => import("@/app/portal/page")],
  ["an asset", () => import("@/app/portal/assets/[assetId]/page")],
  ["My campaigns", () => import("@/app/portal/campaigns/page")],
  ["a campaign", () => import("@/app/portal/campaigns/[campaignId]/page")],
  ["Business info", () => import("@/app/portal/intake/page")],
  ["My projects", () => import("@/app/portal/workflows/page")],
  ["a project", () => import("@/app/portal/workflows/[instanceId]/page")],
];

beforeEach(() => {
  h.session.mockReset().mockResolvedValue(null);
  h.redirect.mockClear();
});

describe("a client login that no longer counts", () => {
  it.each(PAGES)("gets the sign-in-again screen on %s, with no redirect", async (_name, load) => {
    const page = (await load()).default as Page;
    const screen = await page({ params: Promise.resolve({}), searchParams: Promise.resolve({}), children: null });
    expect(screen.type).toBe(PortalSignedOut);
    expect(h.redirect).not.toHaveBeenCalled();
  }, 30_000);
});

describe("saving business info", () => {
  it("sends none of our own client fields back to the browser", async () => {
    h.requireSession.mockResolvedValue({ id: "portal-1", clientId: "client-a", name: "Client Person" });
    h.clientUpdate.mockResolvedValue({ name: "Smile Dental", source: "staff only note", slackChannelId: "C123" });
    const { PATCH } = await import("@/app/api/portal/intake/route");

    const response = await PATCH(
      new Request("https://app.example.com/api/portal/intake", { method: "PATCH", body: JSON.stringify({ contactName: "Dr. Smith" }) })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.clientUpdate.mock.calls[0][0].select).toEqual({ name: true });
  });
});
