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
 */
const live = Boolean(process.env.GOOGLE_DRIVE_TEST_FOLDER_ID && process.env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON);

const md5Hex = (b: Buffer): string => createHash("md5").update(b).digest("hex");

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

        // A stream goes through Google's resumable upload.
        const streamed = randomBytes(300_000);
        const viaStream = await store.upload(folderId, "streamed.bin", Readable.from([streamed.subarray(0, 100_000), streamed.subarray(100_000)]));
        expect(viaStream.md5).toBe(md5Hex(streamed));
        expect((await store.download(viaStream.id)).equals(streamed)).toBe(true);

        expect((await store.list(folderId)).map((entry) => entry.name).sort()).toEqual(["probe.bin", "streamed.bin"]);
      } finally {
        if (caps.canTrash) await store.trash(folderId);
      }
    },
    120_000
  );
});
