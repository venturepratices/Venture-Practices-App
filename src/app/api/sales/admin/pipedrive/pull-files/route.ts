import { NextResponse } from "next/server";
import { z } from "zod";

import { requireAdmin, toErrorResponse } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { assertSameOrigin, fail, failResponse, readJson } from "@/lib/sales/http";
import { continueFilePull, loadLatestPullRun, startFilePull } from "@/lib/sales/pipedrive/file-pull";
import { pipedriveClientFromEnv, TOKEN_NOT_SET } from "@/lib/sales/pipedrive/import-check";

// One chunk works for up to 45 seconds; the rest is room to save and answer.
export const maxDuration = 60;

const CHUNK_MS = 45_000;

const bodySchema = z.strictObject({ runId: z.string().min(1).max(100).optional() });

/** Admin: where the latest file pull stands. Reads the database only; never calls Pipedrive. */
export async function GET() {
  try {
    await requireAdmin();
    return NextResponse.json({ run: await loadLatestPullRun() });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * Admin: pull the files that sit on Pipedrive people and organizations into the app.
 * With no `runId` it starts a pull (or picks up the one already running) and works one chunk;
 * with a `runId` it works the next chunk. Answers `{ runId, done, paused, run }`. The screen
 * calls again until `done`, and waits a minute when `paused` (Pipedrive asked us to slow down).
 */
export async function POST(request: Request) {
  try {
    const admin = await requireAdmin();
    const blocked = assertSameOrigin(request);
    if (blocked) return failResponse(blocked);
    const body = await readJson(request, bodySchema);
    if (!body.ok) return failResponse(body);

    // The client and the engine share one deadline, so a slow Pipedrive pauses the run instead of the request timing out.
    const deadline = new Date(Date.now() + CHUNK_MS);
    const client = pipedriveClientFromEnv(process.env, { deadline });
    if (!client) return failResponse(fail(400, TOKEN_NOT_SET));

    let runId = body.data.runId;
    if (!runId) runId = (await startFilePull(admin.userId)).runId;

    const notRunning = async () => {
      const found = await prisma.salesFilePullRun.findUnique({ where: { id: runId as string }, select: { status: true } });
      if (!found) return failResponse(fail(404, "That file pull was not found."));
      if (found.status !== "RUNNING") return failResponse(fail(409, "This file pull is not running any more."));
      return null;
    };
    const before = await notRunning();
    if (before) return before;

    let result: Awaited<ReturnType<typeof continueFilePull>>;
    try {
      result = await continueFilePull({ runId, client, deadline });
    } catch (error) {
      // The run can finish or fail (another window carried it) between the look above and the engine's own read.
      const ended = await notRunning();
      if (ended) return ended;
      throw error;
    }
    return NextResponse.json({ runId, done: result.done, paused: result.paused, run: result.run });
  } catch (error) {
    return toErrorResponse(error);
  }
}
