import { describe, expect, it, vi } from "vitest";

import type { SalesActor } from "@/lib/sales/access";

// The Hot 100 guide is static content (no data to load), open to any Sales
// user, not just admins. It still gates itself the same as every Sales page.

const requireSalesPage = vi.fn();

vi.mock("@/lib/sales/page-gate", () => ({ requireSalesPage: () => requireSalesPage() }));
vi.mock("@/components/sales/hot-100-guide", () => ({ HotHundredGuide: () => null }));

const { default: HotHundredGuidePage } = await import("@/app/(app)/sales/hot-100/guide/page");

const rep: SalesActor = { userId: "r", isAdmin: false, seesAllDeals: false, via: "user" };

describe("Hot 100 guide page", () => {
  it("gates on Sales access before rendering anything", async () => {
    requireSalesPage.mockReset().mockRejectedValue(new Error("next:not-found"));
    await expect(HotHundredGuidePage()).rejects.toThrow("next:not-found");
  });

  it("renders for any Sales user, not just admins", async () => {
    requireSalesPage.mockReset().mockResolvedValue(rep);
    const element = await HotHundredGuidePage();
    expect(element.props).toEqual({});
  });
});
