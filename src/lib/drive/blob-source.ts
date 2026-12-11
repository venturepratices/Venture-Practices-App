import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";

import { get, list } from "@vercel/blob";

import type { BlobItem, BlobSource } from "./types";

/**
 * The app's uploaded files, read from Vercel Blob for the Drive backup.
 *
 * Two stores:
 * - "main": PRIVATE, read with the SDK's default credentials (`BLOB_READ_WRITE_TOKEN`,
 *   or `BLOB_STORE_ID` through OIDC), exactly like src/lib/backup.ts and the sales
 *   file route. No token is passed, so the SDK resolves it itself.
 * - "assets": PUBLIC, read with `ASSETS_READ_WRITE_TOKEN` passed as the `token`
 *   option (the same variable src/app/api/assets/upload-token/route.ts uses).
 *
 * A store without credentials is skipped with one warning that names the store
 * and never prints a value. The daily JSON backups under `backups/` are skipped:
 * they are the database again, already in the Drive vault.
 */

const SKIPPED_PREFIX = "backups/";
const PAGE_SIZE = 1000;

type Env = Record<string, string | undefined>;
type StoreSpec = { store: BlobItem["store"]; access: "private" | "public"; token: string | undefined };

/**
 * list() could not read one or more stores. `items` holds what the other stores
 * returned, so a backup can go on without the failed ones (and record them as skipped).
 */
export class BlobListError extends Error {
  readonly items: BlobItem[];
  readonly failedStores: BlobItem["store"][];

  constructor(items: BlobItem[], failedStores: BlobItem["store"][], cause: unknown) {
    super(`Could not list the ${failedStores.join(" and ")} Blob store: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "BlobListError";
    this.items = items;
    this.failedStores = failedStores;
  }
}

/** The `token` option, present only when this store has its own token. */
function auth(spec: StoreSpec): { token?: string } {
  return spec.token ? { token: spec.token } : {};
}

function configuredStores(env: Env): StoreSpec[] {
  const specs: StoreSpec[] = [];

  if (env.BLOB_READ_WRITE_TOKEN?.trim() || env.BLOB_STORE_ID?.trim()) {
    specs.push({ store: "main", access: "private", token: undefined });
  } else {
    console.warn("Drive backup: the main Blob store has no credentials (BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID), so its files are not backed up.");
  }

  const assetsToken = env.ASSETS_READ_WRITE_TOKEN?.trim();
  if (assetsToken) {
    specs.push({ store: "assets", access: "public", token: assetsToken });
  } else {
    console.warn("Drive backup: the assets Blob store has no credentials (ASSETS_READ_WRITE_TOKEN), so its files are not backed up.");
  }

  return specs;
}

/** Every file of one store, following the listing's cursor to the last page. */
async function listStore(spec: StoreSpec): Promise<BlobItem[]> {
  const items: BlobItem[] = [];
  let cursor: string | undefined;
  do {
    const result = await list({ limit: PAGE_SIZE, cursor, ...auth(spec) });
    for (const found of result.blobs) {
      if (found.pathname.startsWith(SKIPPED_PREFIX)) continue;
      items.push({
        store: spec.store,
        pathname: found.pathname,
        size: found.size,
        etag: found.etag,
        uploadedAt: new Date(found.uploadedAt).toISOString(),
      });
    }
    if (result.hasMore && !result.cursor) throw new Error(`The ${spec.store} Blob listing said there is more but gave no cursor to continue with`);
    cursor = result.hasMore ? result.cursor : undefined;
  } while (cursor);
  return items;
}

export function createBlobSource(env: Env = process.env): BlobSource {
  const specs = configuredStores(env);

  return {
    async list() {
      const all: BlobItem[] = [];
      const failed: BlobItem["store"][] = [];
      let firstError: unknown;
      for (const spec of specs) {
        try {
          all.push(...(await listStore(spec)));
        } catch (error) {
          failed.push(spec.store);
          firstError ??= error;
        }
      }
      if (failed.length > 0) throw new BlobListError(all, failed, firstError);
      return all;
    },

    async open(item) {
      const spec = specs.find((s) => s.store === item.store);
      if (!spec) throw new Error(`The ${item.store} Blob store is not configured, so "${item.pathname}" cannot be read`);
      // useCache: false reads the origin, so a file overwritten a moment ago is never served stale
      // and stored in the pool under its new etag.
      const result = await get(item.pathname, { access: spec.access, useCache: false, ...auth(spec) });
      if (!result || result.statusCode !== 200 || !result.stream) {
        throw new Error(`"${item.pathname}" could not be read from the ${item.store} Blob store`);
      }
      return Readable.fromWeb(result.stream as unknown as NodeWebStream<Uint8Array>);
    },
  };
}
