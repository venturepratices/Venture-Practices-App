import { createHash } from "node:crypto";

import type { PoolCtx } from "./pool-copy";
import type { DriveEntry } from "./types";

/** What one backup tick shares with the database half and the progress record. */
export type Ctx = PoolCtx & {
  runId: string;
  runFolder: string;
  /** Uploads a small file, checks Drive kept it intact and counts it. `hint.knownNew`: see UploadOptions. */
  put(folderId: string, name: string, data: Buffer, appProperties?: Record<string, string>, hint?: { knownNew?: boolean }): Promise<DriveEntry>;
};

export function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function md5Hex(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}
