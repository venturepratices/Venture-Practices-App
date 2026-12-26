import { NextResponse } from "next/server";
import { list } from "@vercel/blob";

import { BACKUP_PREFIX } from "@/lib/backup";
import { reportCronFailure } from "@/lib/cron-failure";
import { notifyChannel } from "@/lib/notify";
import { prisma } from "@/lib/prisma";
import { checkBearer } from "@/lib/secret-compare";

// Prisma + the Neon WebSocket driver require the Node.js runtime, not Edge.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1);
}

// list() returns at most 1,000 files a page, so follow the cursor to the end.
// No token means the main (default) Blob store.
async function listAll(options: { token?: string; prefix?: string } = {}) {
  const blobs: Awaited<ReturnType<typeof list>>["blobs"] = [];
  let cursor: string | undefined;
  do {
    const page = await list({ ...options, cursor });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return blobs;
}

/**
 * Monthly storage/backup health check, triggered by the Vercel Cron job in
 * vercel.json (authenticated by CRON_SECRET like every other cron route).
 * Not a hard limit enforcer — just a standing, automatic reminder posted to
 * Slack every month with real current numbers, so "should we extend backup
 * retention / check storage usage" is a recurring habit baked into the app
 * itself rather than something that depends on anyone remembering to ask.
 * Never blocks anything and never throws past its own try/catch — this is a
 * courtesy notification, not a gate.
 */
export async function GET(request: Request) {
  if (!checkBearer(request, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // Uploaded assets live in their own store when its token is set (see
    // /api/assets/upload-token); otherwise they share the main one.
    const assetsToken = process.env.ASSETS_READ_WRITE_TOKEN;
    const [dbSizeResult, mainBlobs, backups, assetBlobs] = await Promise.all([
      prisma.$queryRaw<{ size: bigint }[]>`SELECT pg_database_size(current_database()) as size`,
      listAll(),
      listAll({ prefix: BACKUP_PREFIX }),
      assetsToken ? listAll({ token: assetsToken }) : null,
    ]);

    const dbBytes = Number(dbSizeResult[0]?.size ?? 0);
    const assetBytes = assetBlobs ? assetBlobs.reduce((sum, b) => sum + b.size, 0) : null;
    const blobBytes = mainBlobs.reduce((sum, b) => sum + b.size, 0) + (assetBytes ?? 0);
    const backupBytes = backups.reduce((sum, b) => sum + b.size, 0);
    const oldestBackup = backups.reduce<Date | null>((oldest, b) => {
      const uploaded = new Date(b.uploadedAt);
      return !oldest || uploaded < oldest ? uploaded : oldest;
    }, null);

    await notifyChannel({
      title: "📦 Monthly storage & backup check",
      lines: [
        `Database size: ${mb(dbBytes)} MB`,
        `Backup storage: ${mb(backupBytes)} MB across ${backups.length} daily snapshots${oldestBackup ? ` (oldest: ${oldestBackup.toISOString().slice(0, 10)})` : ""}`,
        `Uploaded assets store: ${assetBytes === null ? "not configured" : `${mb(assetBytes)} MB`}`,
        `Total Blob storage (backups + uploaded assets): ${mb(blobBytes)} MB`,
        `Sentry error monitoring: ${process.env.NEXT_PUBLIC_SENTRY_DSN ? "configured ✅" : "NOT configured ⚠️ — set NEXT_PUBLIC_SENTRY_DSN"}`,
        "Worth a quick look: is retention still long enough, and are we still comfortably under free-tier limits?",
      ],
    });

    return NextResponse.json({
      ok: true,
      databaseMb: mb(dbBytes),
      backupStorageMb: mb(backupBytes),
      totalBlobMb: mb(blobBytes),
      assetStorageMb: assetBytes === null ? null : mb(assetBytes),
      backupCount: backups.length,
      oldestBackup: oldestBackup?.toISOString() ?? null,
      sentryConfigured: !!process.env.NEXT_PUBLIC_SENTRY_DSN,
    });
  } catch (error) {
    console.error("Storage check failed:", error);
    await reportCronFailure("storage-check", error);
    return NextResponse.json({ ok: false, error: "Storage check failed" }, { status: 500 });
  }
}
