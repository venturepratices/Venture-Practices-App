import type { Manifest } from "@/lib/drive/types";

/** A syntactically valid sha256 (64 hex characters) for fixtures that do not hash real bytes. */
export const FAKE_SHA256 = "a".repeat(64);

/** A valid, complete manifest. Override any field to build a variant. */
export function makeManifest(overrides: Partial<Manifest> = {}): Manifest {
  return {
    formatVersion: 1,
    snapshotVersion: 3,
    runId: "2026-12-03",
    startedAt: "2026-12-03T06:00:00.000Z",
    completedAt: "2026-12-03T06:04:30.000Z",
    status: "complete",
    commitSha: "abc1234",
    encryption: "none",
    omittedTables: ["sessions", "verificationTokens"],
    tables: {
      teamMembers: {
        rows: 2,
        parts: [{ file: "teamMembers.part-0001.json.gz", rows: 2, bytes: 120, sha256: FAKE_SHA256 }],
      },
    },
    blobs: {
      index: { file: "blobs-index.json.gz", bytes: 80, sha256: FAKE_SHA256 },
      count: 1,
      totalBytes: 500,
      skipped: [],
    },
    totalBytes: 700,
    ...overrides,
  };
}
