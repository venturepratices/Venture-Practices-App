import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";

import type { BlobTarget } from "@/lib/drive/restore";
import type { BlobItem, BlobSource } from "@/lib/drive/types";

/**
 * Fake Vercel Blob files for the round-trip test, and fake NEW Blob stores for
 * the restore to put them into. Nothing here touches the network.
 */

export type BlobFixture = { item: BlobItem; bytes: Buffer; sha256: string };

/** A file with real bytes and an etag derived from them (like a real Blob etag, it changes when the bytes do). */
export function makeBlobFixture(store: BlobItem["store"], pathname: string, bytes: Buffer): BlobFixture {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return {
    item: { store, pathname, size: bytes.length, etag: `"${sha256.slice(0, 32)}"`, uploadedAt: "2026-12-01T10:00:00.000Z" },
    bytes,
    sha256,
  };
}

/** A BlobSource over a list of fixtures that a test can replace between backups. */
export class BlobFixtureSource implements BlobSource {
  private fixtures: BlobFixture[] = [];

  set(fixtures: BlobFixture[]): void {
    this.fixtures = [...fixtures];
  }

  async list(): Promise<BlobItem[]> {
    return this.fixtures.map((f) => ({ ...f.item }));
  }

  async open(item: BlobItem): Promise<Readable> {
    const found = this.fixtures.find((f) => f.item.store === item.store && f.item.pathname === item.pathname);
    if (!found) throw new Error(`No such blob: ${item.store}/${item.pathname}`);
    return Readable.from([Buffer.from(found.bytes)]);
  }
}

const OLD_ASSETS_HOST = "https://roundtripold.public.blob.vercel-storage.com";

/**
 * The four files of the round trip: three in the private `main` store (0 bytes,
 * 1 byte, 3 MB of random bytes) and one in the public `assets` store, whose
 * pathname has spaces, brackets and an accent so its stored URL is percent-encoded.
 */
export function buildBlobFixtures() {
  const paths = {
    empty: "sales/files/empty.txt",
    one: "sales/files/one-byte.bin",
    big: "sales/files/contract-3mb.bin",
    asset: "assets/acme/Logo Final (v2) é.png",
  } as const;

  const items = [
    makeBlobFixture("main", paths.empty, Buffer.alloc(0)),
    makeBlobFixture("main", paths.one, Buffer.from([0x7f])),
    makeBlobFixture("main", paths.big, randomBytes(3 * 1024 * 1024)),
    makeBlobFixture("assets", paths.asset, randomBytes(64 * 1024)),
  ];
  const source = new BlobFixtureSource();
  source.set(items);

  return {
    source,
    items,
    paths,
    /** What AssetVersion.blobUrl holds for the assets file in the source database. */
    assetUrl: `${OLD_ASSETS_HOST}/${encodeURI(paths.asset)}`,
    byPathname(pathname: string): BlobFixture {
      const found = items.find((f) => f.item.pathname === pathname);
      if (!found) throw new Error(`No fixture for ${pathname}`);
      return found;
    },
  };
}

async function readAll(body: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** A fake NEW Blob store: `put` records the bytes by pathname and answers with a new URL. */
export function recordingTarget(label: string) {
  const received = new Map<string, Buffer>();
  const urlFor = (pathname: string) => `https://restored-${label}.example.test/${encodeURI(pathname)}`;
  const target: BlobTarget = {
    async put(pathname, body) {
      received.set(pathname, Buffer.isBuffer(body) ? Buffer.from(body) : await readAll(body));
      return { url: urlFor(pathname) };
    },
  };
  return { target, received, urlFor };
}
