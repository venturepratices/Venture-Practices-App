import { afterEach, describe, expect, it, vi } from "vitest";

import { sendChange } from "@/components/send-change";

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const PATCH = { method: "PATCH" };

afterEach(() => vi.unstubAllGlobals());

describe("sendChange", () => {
  it("hands back the response and no error when the server accepted the change", async () => {
    const response = reply(200, { id: "t1" });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);

    expect(await sendChange("/api/x", PATCH)).toEqual({ response, error: null });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/x", PATCH);
  });

  it("gives the server's reason when refused", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(reply(400, { error: "Stage name is required" })));

    expect(await sendChange("/api/x", PATCH)).toEqual({ response: null, error: "Stage name is required" });
  });

  it("uses the fallback when the server gave no readable reason", async () => {
    for (const response of [reply(500, {}), reply(400, { error: { fieldErrors: {} } }), new Response("oops", { status: 500 })]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      expect((await sendChange("/api/x", PATCH, "Nope.")).error).toBe("Nope.");
    }
  });

  it("reports a dropped connection instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    const result = await sendChange("/api/x", PATCH);

    expect(result.response).toBeNull();
    expect(result.error).toContain("Check your connection");
  });
});
