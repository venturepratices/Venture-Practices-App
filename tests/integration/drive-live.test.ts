import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { getDriveConfig } from "@/lib/drive/config";
import { createGoogleDriveStore } from "@/lib/drive/google-store";

/**
 * A live check of the Google Drive store against a real folder.
 *
 * Skipped (and silent) unless BOTH of these are set in the environment:
 *   GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON  the service account key (same variable the app uses)
 *   GOOGLE_DRIVE_TEST_FOLDER_ID        a folder inside a Shared Drive where the service account may add files
 * Point the test folder at a scratch folder, not the real vault: the test adds
 * one uniquely named subfolder, and removes it only when the account is allowed
 * to trash (a Contributor cannot, so its subfolder stays; delete it by hand).
 *
 * It writes about 10 MiB in total. The big stream is the point: about 9 MiB is
 * two resumable chunks, so a real non-final chunk (`Content-Range: bytes a-b/*`)
 * and Google's 308 answer to it are exercised, not just the final chunk.
 */
const live = Boolean(process.env.GOOGLE_DRIVE_TEST_FOLDER_ID && process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);

const md5Hex = (b: Buffer): string => createHash("md5").update(b).digest("hex");
const sha256Hex = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

const MIB = 1024 * 1024;

/** The bytes handed out in odd-sized pieces, as a real stream would. */
function streamOf(bytes: Buffer, pieceSize: number): Readable {
  return Readable.from(
    (function* () {
      for (let i = 0; i < bytes.length; i += pieceSize) yield bytes.subarray(i, i + pieceSize);
    })()
  );
}

describe.skipIf(!live)("Google Drive store, live", () => {
  it(
    "writes, lists, reads back byte for byte, replaces in place, and cleans up",
    async () => {
      const config = getDriveConfig({ ...process.env, GOOGLE_DRIVE_BACKUP_FOLDER_ID: process.env.GOOGLE_DRIVE_TEST_FOLDER_ID });
      if (!config) throw new Error("the live test needs both Drive variables");
      const store = createGoogleDriveStore(config);

      await store.checkWritable();
      const caps = await store.capabilities();
      expect(caps.canAdd).toBe(true);

      const folderId = await store.ensureFolder(store.rootId, `live-test-${Date.now()}-${randomBytes(3).toString("hex")}`);
      try {
        // Not text, so any encoding mistake shows.
        const bytes = Buffer.concat([Buffer.from("hello drive "), Buffer.from([0, 1, 2, 253, 254, 255, 10, 13])]);
        const written = await store.upload(folderId, "probe.bin", bytes, { appProperties: { kind: "live-test" } });
        expect(written.md5).toBe(md5Hex(bytes));

        const listed = (await store.list(folderId)).find((entry) => entry.name === "probe.bin");
        expect(listed).toMatchObject({ id: written.id, size: bytes.length, md5: md5Hex(bytes), appProperties: { kind: "live-test" } });
        expect((await store.download(written.id)).equals(bytes)).toBe(true);

        // The same name again edits the file in place (all a Contributor may do).
        const replacement = Buffer.from("replaced in place");
        const replaced = await store.upload(folderId, "probe.bin", replacement);
        expect(replaced.id).toBe(written.id);
        expect((await store.download(replaced.id)).equals(replacement)).toBe(true);

        // About 9 MiB through a stream: the resumable upload sends one full 8 MiB chunk (non-final, answered 308), then the rest.
        const big = randomBytes(9 * MIB + 12_345);
        const viaStream = await store.upload(folderId, "streamed.bin", streamOf(big, 1_000_003));
        expect(viaStream.size).toBe(big.length);
        expect(viaStream.md5).toBe(md5Hex(big));
        expect(sha256Hex(await store.download(viaStream.id))).toBe(sha256Hex(big));

        // The same name again, with 1 MiB, through the resumable path in place: the same file, new content, no second file.
        const smaller = randomBytes(1 * MIB);
        const edited = await store.upload(folderId, "streamed.bin", streamOf(smaller, 64 * 1024));
        expect(edited.id).toBe(viaStream.id);
        expect(sha256Hex(await store.download(edited.id))).toBe(sha256Hex(smaller));
        const named = (await store.list(folderId)).filter((entry) => entry.name === "streamed.bin");
        expect(named).toHaveLength(1);
        expect(named[0]).toMatchObject({ id: viaStream.id, size: smaller.length, md5: md5Hex(smaller) });

        expect((await store.list(folderId)).map((entry) => entry.name).sort()).toEqual(["probe.bin", "streamed.bin"]);
      } finally {
        if (caps.canTrash) await store.trash(folderId);
      }
    },
    300_000
  );
});
