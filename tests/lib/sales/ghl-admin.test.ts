import { beforeEach, describe, expect, it, vi } from "vitest";

// Which HighLevel contact the backfill takes for a person. HighLevel's search is
// loose, and a wrong link later overwrites somebody else's contact, so anything
// short of one certain match must answer null.

const hlGet = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ghl/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ghl/client")>()),
  getGhlCreds: () => ({ token: "t", locationId: "loc1" }),
  hlGet,
}));

const { findGhlContactId } = await import("@/lib/sales/ghl-admin");

type Hit = { id: string; email?: string | null; phone?: string | null; firstName?: string; lastName?: string; contactName?: string };
let hits: { email: Hit[]; phone: Hit[] };

beforeEach(() => {
  hits = { email: [], phone: [] };
  hlGet.mockReset().mockImplementation(async (path: string) => ({
    contacts: new URL(path, "http://x").searchParams.get("query")?.includes("@") ? hits.email : hits.phone,
  }));
});

const manager = { name: "Sam P.", email: "sam@oakcreek.example", phone: "(555) 010-4477" };

describe("findGhlContactId", () => {
  it("takes the one contact with exactly that email, whatever its case", async () => {
    hits.email = [
      { id: "near", email: "sam@oakcreek.example.org" },
      { id: "c1", email: "Sam@OakCreek.example" },
    ];
    expect(await findGhlContactId(manager)).toBe("c1");
  });

  it("does not take a loose first hit", async () => {
    hits.email = [{ id: "someone", email: "other@oakcreek.example" }];
    expect(await findGhlContactId(manager)).toBeNull();
  });

  it("does not link the manager to the dentist who shares the practice phone", async () => {
    hits.phone = [{ id: "dentist", email: "doc@oakcreek.example", phone: "+15550104477", firstName: "Dana", lastName: "Q." }];
    expect(await findGhlContactId(manager)).toBeNull();
  });

  it("takes a phone match that carries the same name", async () => {
    hits.phone = [{ id: "c2", phone: "+15550104477", firstName: "Sam", lastName: "P" }];
    expect(await findGhlContactId(manager)).toBe("c2");
    hits.phone = [{ id: "c3", phone: "+15550104477", contactName: "sam p" }];
    expect(await findGhlContactId(manager)).toBe("c3");
  });

  it("does not guess between two contacts with the same email or phone", async () => {
    hits.email = [
      { id: "a", email: manager.email },
      { id: "b", email: manager.email },
    ];
    hits.phone = [
      { id: "c", phone: "5550104477", contactName: "Sam P." },
      { id: "d", phone: "5550104477", contactName: "Dana Q." },
    ];
    expect(await findGhlContactId(manager)).toBeNull();
  });

  it("asks nothing for a person with no usable email or phone", async () => {
    expect(await findGhlContactId({ name: "A", email: " ", phone: "555" })).toBeNull();
    expect(hlGet).not.toHaveBeenCalled();
  });
});
