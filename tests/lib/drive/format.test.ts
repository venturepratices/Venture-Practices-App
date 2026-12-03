import { gzipSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  BLOBS_INDEX_FILE,
  FORMAT_VERSION,
  MANIFEST_FILE,
  ManifestError,
  OMITTED_TABLES,
  PART_ROWS,
  dateKey,
  gunzipJson,
  gzipJson,
  isMonthId,
  isRunId,
  monthKey,
  parseManifest,
  partFileName,
  poolFileName,
  runIdToDate,
  sha256Hex,
  splitParts,
} from "@/lib/drive/format";

import { createVaultKey } from "@/lib/drive/crypto";
import type { CryptInfo, EncryptionInfo, Manifest } from "@/lib/drive/types";

import { makeManifest } from "./fixtures";

describe("constants", () => {
  it("pins the format values the rest of the backup depends on", () => {
    expect(FORMAT_VERSION).toBe(1);
    expect(PART_ROWS).toBe(20000);
    expect([...OMITTED_TABLES]).toEqual(["sessions", "verificationTokens"]);
    expect(MANIFEST_FILE).toBe("manifest.json");
    expect(BLOBS_INDEX_FILE).toBe("blobs-index.json.gz");
  });
});

describe("splitParts", () => {
  it("splits 45,000 rows into parts of 20,000, 20,000 and 5,000", () => {
    const rows = Array.from({ length: 45_000 }, (_, i) => i);
    const parts = splitParts(rows);
    expect(parts.map((p) => p.length)).toEqual([20_000, 20_000, 5_000]);
    expect(parts.flat()).toEqual(rows);
  });

  it("gives one full part for exactly 20,000 rows and a second part at 20,001", () => {
    expect(splitParts(Array.from({ length: 20_000 }, (_, i) => i)).map((p) => p.length)).toEqual([20_000]);
    expect(splitParts(Array.from({ length: 20_001 }, (_, i) => i)).map((p) => p.length)).toEqual([20_000, 1]);
  });

  it("gives one empty part for an empty table", () => {
    expect(splitParts([])).toEqual([[]]);
  });
});

describe("partFileName", () => {
  it("numbers parts from 1 and pads to four digits", () => {
    expect(partFileName("tasks", 1)).toBe("tasks.part-0001.json.gz");
    expect(partFileName("tasks", 12)).toBe("tasks.part-0012.json.gz");
    expect(partFileName("teamMembers", 10_000)).toBe("teamMembers.part-10000.json.gz");
  });

  it("refuses names and numbers that could break the folder layout", () => {
    expect(() => partFileName("../tasks", 1)).toThrow(/table name/i);
    expect(() => partFileName("a/b", 1)).toThrow(/table name/i);
    expect(() => partFileName("", 1)).toThrow(/table name/i);
    expect(() => partFileName("tasks", 0)).toThrow(/part number/i);
    expect(() => partFileName("tasks", 1.5)).toThrow(/part number/i);
  });
});

describe("gzipJson and gunzipJson", () => {
  it("round-trips unicode, nulls and nested JSON", () => {
    const value = {
      name: "Zoë éè 中文 🚀",
      empty: "",
      nothing: null,
      nested: { list: [1, 2.5, -3, true, false, null, { deep: ["a", { deeper: null }] }] },
      quote: 'say "hi"\n\ttab \\ backslash',
    };
    expect(gunzipJson(gzipJson(value))).toEqual(value);
  });

  it("round-trips an array of rows and a bare string", () => {
    const rows = [{ id: "1", note: null }, { id: "2", note: "ü" }];
    expect(gunzipJson<typeof rows>(gzipJson(rows))).toEqual(rows);
    expect(gunzipJson<string>(gzipJson("just text"))).toBe("just text");
  });

  it("really is gzip, and is the same bytes every time for the same value", () => {
    const a = gzipJson({ id: 1, tags: ["x"] });
    expect(a[0]).toBe(0x1f);
    expect(a[1]).toBe(0x8b);
    expect(gzipJson({ id: 1, tags: ["x"] }).equals(a)).toBe(true);
  });

  it("leaves date-looking strings alone by default", () => {
    const row = { createdAt: "2026-12-03T10:00:00.000Z" };
    expect(gunzipJson<typeof row>(gzipJson(row)).createdAt).toBe("2026-12-03T10:00:00.000Z");
  });

  it("turns ISO date strings back into Dates when asked, so Prisma gets real DateTimes", () => {
    const original = { id: "1", createdAt: new Date("2026-12-03T10:00:00.000Z"), name: "plain" };
    const back = gunzipJson<{ id: string; createdAt: Date; name: string }>(gzipJson(original), { reviveDates: true });
    expect(back.createdAt).toBeInstanceOf(Date);
    expect(back.createdAt.getTime()).toBe(original.createdAt.getTime());
    expect(back.name).toBe("plain");
  });

  it("reads gzip that some other tool wrote", () => {
    expect(gunzipJson(gzipSync(Buffer.from('{"ok":true}')))).toEqual({ ok: true });
  });

  it("throws on bytes that are not gzip", () => {
    expect(() => gunzipJson(Buffer.from("not gzip"))).toThrow();
  });
});

describe("sha256Hex", () => {
  it("matches the known hash of a string and of the same bytes", () => {
    const expected = createHash("sha256").update("abc").digest("hex");
    expect(sha256Hex("abc")).toBe(expected);
    expect(sha256Hex(Buffer.from("abc"))).toBe(expected);
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("hashes empty input", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("poolFileName", () => {
  it("joins the pathname with __ and adds the first 8 characters of the etag", () => {
    expect(poolFileName({ store: "assets", pathname: "assets/c1/a1/pic.png", etag: "abcdef1234" })).toBe(
      "assets__c1__a1__pic.png__abcdef12"
    );
  });

  it("accepts a whole BlobItem", () => {
    expect(
      poolFileName({ store: "main", pathname: "logo.png", size: 5, etag: "0123456789abcdef", uploadedAt: "2026-12-03T00:00:00.000Z" })
    ).toBe("logo.png__01234567");
  });

  it("ignores quotes and other punctuation around the etag", () => {
    expect(poolFileName({ store: "main", pathname: "a/b.txt", etag: '"ab-cd_ef12xyz"' })).toBe("a__b.txt__abcdef12");
  });

  it("gives different names to two versions of the same pathname", () => {
    const one = poolFileName({ store: "main", pathname: "a/b.txt", etag: "11111111aaaa" });
    const two = poolFileName({ store: "main", pathname: "a/b.txt", etag: "22222222bbbb" });
    expect(one).not.toBe(two);
  });

  it("never produces a slash, so the name is always a single file name", () => {
    expect(poolFileName({ store: "main", pathname: "/a//b/../c.txt", etag: "abcdef12" })).not.toContain("/");
  });

  it("refuses a blob with no usable etag instead of guessing a name", () => {
    expect(() => poolFileName({ store: "main", pathname: "a.txt", etag: "" })).toThrow(/etag/i);
    expect(() => poolFileName({ store: "main", pathname: "a.txt", etag: '""' })).toThrow(/etag/i);
  });
});

describe("dates and run ids", () => {
  it("dateKey is the UTC calendar date", () => {
    expect(dateKey(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12-31");
    expect(dateKey(new Date("2026-01-01T00:00:00Z"))).toBe("2026-01-01");
    expect(dateKey(new Date("2026-12-03T23:30:00-05:00"))).toBe("2026-12-04");
  });

  it("monthKey is the UTC year and month", () => {
    expect(monthKey(new Date("2026-12-31T23:59:59Z"))).toBe("2026-12");
    expect(monthKey(new Date("2027-01-01T00:00:00Z"))).toBe("2027-01");
  });

  it("isRunId accepts only real YYYY-MM-DD dates", () => {
    expect(isRunId("2026-12-03")).toBe(true);
    expect(isRunId("2024-02-29")).toBe(true);
    for (const bad of ["2026-12-3", "2026-1-03", "26-12-03", "2026-12", "2026-13-01", "2026-12-32", "2026-02-30", "2025-02-29", "2026-12-03 ", " 2026-12-03", "2026-12-03.json", "latest", ""]) {
      expect(isRunId(bad), bad).toBe(false);
    }
  });

  it("isMonthId accepts only YYYY-MM with a real month", () => {
    expect(isMonthId("2026-12")).toBe(true);
    expect(isMonthId("2026-01")).toBe(true);
    for (const bad of ["2026-13", "2026-00", "2026-1", "2026-12-03", "26-12", "2026/12", "", "2026-12 "]) {
      expect(isMonthId(bad), bad).toBe(false);
    }
  });

  it("runIdToDate gives UTC midnight of the day, or of the first of the month", () => {
    expect(runIdToDate("2026-12-03").toISOString()).toBe("2026-12-03T00:00:00.000Z");
    expect(runIdToDate("2026-12").toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(() => runIdToDate("nonsense")).toThrow();
  });
});

describe("parseManifest", () => {
  it("returns a valid manifest unchanged", () => {
    const manifest = makeManifest({ status: "partial", commitSha: null });
    manifest.blobs.skipped = [{ pathname: "huge.mov", reason: "file is over 500 MB" }];
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
  });

  it("keeps an optional staleParts list, and refuses one that is not a list of names", () => {
    const manifest = { ...makeManifest({}), staleParts: ["legacyNotes.part-0001.json.gz"] };
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
    expect(parseManifest(JSON.stringify(makeManifest({})))).not.toHaveProperty("staleParts");
    expect(() => parseManifest(JSON.stringify({ ...makeManifest({}), staleParts: [""] }))).toThrow(/staleParts/);
    expect(() => parseManifest(JSON.stringify({ ...makeManifest({}), staleParts: "x" }))).toThrow(/staleParts/);
  });

  it("accepts a run with no blob index and no tables", () => {
    const manifest = makeManifest({ tables: {} });
    manifest.blobs = { index: null, count: 0, totalBytes: 0, skipped: [] };
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
  });

  it("throws ManifestError naming `tables` when it is missing", () => {
    const withoutTables: Partial<Manifest> = makeManifest();
    delete withoutTables.tables;
    const failure = catchError(() => parseManifest(JSON.stringify(withoutTables)));
    expect(failure).toBeInstanceOf(ManifestError);
    expect((failure as ManifestError).message).toContain("tables");
  });

  it("lists every failing field path, not only the first", () => {
    const broken = JSON.parse(JSON.stringify(makeManifest())) as Record<string, unknown> & { blobs: Record<string, unknown> };
    delete broken.tables;
    broken.runId = 20261203;
    broken.status = "done";
    broken.blobs.count = "many";
    broken.encryption = "aes";

    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;

    expect(failure).toBeInstanceOf(ManifestError);
    for (const path of ["tables", "runId", "status", "blobs.count", "encryption"]) {
      expect(failure.message, path).toContain(path);
    }
    expect(failure.issues.map((i) => i.path).sort()).toEqual(["blobs.count", "encryption", "runId", "status", "tables"]);
  });

  it("names the exact part that is wrong inside a table", () => {
    const broken = makeManifest();
    broken.tables.teamMembers.parts[0].sha256 = "not-a-hash";
    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;
    expect(failure.message).toContain("tables.teamMembers.parts.0.sha256");
  });

  it("refuses a manifest from a newer format version", () => {
    const failure = catchError(() => parseManifest(JSON.stringify({ ...makeManifest(), formatVersion: 2 }))) as ManifestError;
    expect(failure).toBeInstanceOf(ManifestError);
    expect(failure.message).toContain("formatVersion");
  });

  it("rejects negative or fractional counts and a bad timestamp", () => {
    const broken = makeManifest({ totalBytes: -1, startedAt: "yesterday-ish" });
    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;
    expect(failure.message).toContain("totalBytes");
    expect(failure.message).toContain("startedAt");
  });

  it("throws ManifestError for text that is not JSON, without echoing the text", () => {
    const failure = catchError(() => parseManifest('{"runId": "SECRET-LOOKING-TEXT" oops')) as ManifestError;
    expect(failure).toBeInstanceOf(ManifestError);
    expect(failure.message).toMatch(/not valid JSON/i);
    expect(failure.message).not.toContain("SECRET-LOOKING-TEXT");
  });

  it("throws ManifestError for empty text and for JSON that is not an object", () => {
    expect(() => parseManifest("")).toThrow(ManifestError);
    expect(() => parseManifest("[]")).toThrow(ManifestError);
    expect(() => parseManifest("null")).toThrow(ManifestError);
  });
});

describe("parseManifest and encryption", () => {
  // Real values made fresh from a random key; no real key is used.
  const encryption: EncryptionInfo = createVaultKey(randomBytes(32)).encryption;
  const crypt: CryptInfo = { nonce: randomBytes(12).toString("base64"), tag: randomBytes(16).toString("base64") };

  it('accepts encryption "none"', () => {
    const manifest = makeManifest({ encryption: "none" });
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
  });

  it("accepts a full encryption block and hands it back unchanged", () => {
    const manifest = makeManifest({ encryption });
    const parsed = parseManifest(JSON.stringify(manifest));
    expect(parsed).toEqual(manifest);
    expect(parsed.encryption).toEqual(encryption);
  });

  it('rejects an unknown encryption string such as "rot13", naming `encryption` and not echoing the text', () => {
    const broken = { ...makeManifest(), encryption: "rot13" };
    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;
    expect(failure).toBeInstanceOf(ManifestError);
    expect(failure.issues.map((i) => i.path)).toEqual(["encryption"]);
    expect(failure.message).toContain("encryption");
    expect(failure.message).not.toContain("rot13");
  });

  it("rejects a missing field and a value that is neither a string nor an object", () => {
    const missing: Partial<Manifest> = makeManifest();
    delete missing.encryption;
    for (const bad of [missing, { ...makeManifest(), encryption: null }, { ...makeManifest(), encryption: 7 }, { ...makeManifest(), encryption: ["none"] }]) {
      const failure = catchError(() => parseManifest(JSON.stringify(bad))) as ManifestError;
      expect(failure).toBeInstanceOf(ManifestError);
      expect(failure.issues.map((i) => i.path)).toEqual(["encryption"]);
    }
  });

  it("names each wrong field inside an encryption block without echoing the values", () => {
    const withoutKeyId: Partial<EncryptionInfo> = { ...encryption };
    delete withoutKeyId.keyId;
    const broken = { ...makeManifest(), encryption: { ...withoutKeyId, alg: "aes-128-cbc", wrapTag: 5 } };
    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;
    expect(failure.issues.map((i) => i.path).sort()).toEqual(["encryption.alg", "encryption.keyId", "encryption.wrapTag"]);
    expect(failure.message).toContain("encryption.keyId");
    expect(failure.message).not.toContain("aes-128-cbc");
  });

  it("accepts crypt on a part and on the blob index, and keeps it", () => {
    const manifest = makeManifest({ encryption });
    manifest.tables.teamMembers.parts[0].crypt = crypt;
    manifest.blobs.index = { file: "blobs-index.json.gz", bytes: 80, sha256: "b".repeat(64), crypt };
    expect(parseManifest(JSON.stringify(manifest))).toEqual(manifest);
  });

  it("still accepts parts and a blob index with no crypt", () => {
    const parsed = parseManifest(JSON.stringify(makeManifest({ encryption })));
    expect(parsed.tables.teamMembers.parts[0].crypt).toBeUndefined();
    expect(parsed.blobs.index?.crypt).toBeUndefined();
  });

  it("names the exact crypt field that is wrong on a part and on the blob index", () => {
    const broken = makeManifest({ encryption });
    broken.tables.teamMembers.parts[0].crypt = { nonce: crypt.nonce } as unknown as CryptInfo;
    broken.blobs.index = { file: "blobs-index.json.gz", bytes: 80, sha256: "b".repeat(64), crypt: { nonce: 1, tag: crypt.tag } as unknown as CryptInfo };
    const failure = catchError(() => parseManifest(JSON.stringify(broken))) as ManifestError;
    expect(failure.issues.map((i) => i.path).sort()).toEqual(["blobs.index.crypt.nonce", "tables.teamMembers.parts.0.crypt.tag"]);
  });
});

function catchError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}
