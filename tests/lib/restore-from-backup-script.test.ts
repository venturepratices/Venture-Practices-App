import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * scripts/restore-from-backup.ts reads the single JSON file from Vercel Blob and hands it to
 * restoreSnapshot. It must NOT pass a reviver to JSON.parse: reviveDates turns every string that
 * looks like a timestamp into a Date, so a text column holding a timestamp (a note, a comment)
 * makes Prisma refuse the value and roll back the whole restore, and a timestamp inside a JSON
 * column is rewritten. Prisma reads ISO strings for DateTime columns itself.
 * (The Drive restore had the same defect: see tests/integration/drive-roundtrip.test.ts.)
 */
const script = readFileSync(join(__dirname, "../../scripts/restore-from-backup.ts"), "utf8");

describe("scripts/restore-from-backup.ts", () => {
  it("parses the backup file without a reviver, so timestamps stay the ISO text they were written as", () => {
    const calls = script.match(/JSON\.parse\([^;]*\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      // JSON.parse(text) takes one argument; a second one would be the reviver.
      expect(call, call).toMatch(/^JSON\.parse\(readFileSync\([^)]*\)\)$/);
    }
  });

  it("does not import or mention reviveDates", () => {
    expect(script.includes("reviveDates"), "the script still mentions reviveDates").toBe(false);
  });

  it("still restores through the shared restoreSnapshot", () => {
    expect(script.includes("restoreSnapshot(prisma, snapshot"), "the script no longer calls restoreSnapshot").toBe(true);
  });
});
